// trade.service.js
const { default: mongoose } = require("mongoose");
const Trade = require("../../models/Trade");
const User = require("../../models/User");
const Wallet = require("../../models/Wallet");
const { CustomError } = require("../../utils/utils");
const Asset = require("../../models/Asset");
const Position = require("../../models/Position");
const positionService = require("../user/positionService");
const walletSnapshotService = require("../user/walletSnapshotService");
const portfolioService = require("../user/portfolioService");
const tradeBuyAccountingService = require("../trading/trades/tradeBuyAccountingService");
const tradeBuyDataBuilder = require("../trading/trades/tradeBuyDataBuilder");

class TradeService {
  constructor() {
    if (TradeService.instance) {
      return TradeService.instance;
    }
    TradeService.instance = this;
  }

  async createBuyTrade(tradeData) {
    const {
      userId,
      assetId,
      planId,
      orderType,
      executionType,
      walletId,
      amount,
      leverage,
      sl,
      tp,
      entry,
      exit,
      interval,
      extra,
      customDate,
    } = tradeData;

    if (
      !userId ||
      !assetId ||
      !walletId ||
      amount === undefined ||
      !orderType
    ) {
      throw new CustomError("Fill in the required field!", 400);
    }

    if (orderType !== "buy") {
      throw new CustomError(
        "createBuyTrade only supports long buy trades!",
        400,
      );
    }

    const session = await mongoose.startSession();

    try {
      session.startTransaction();

      const user = await User.findById(userId).session(session);

      if (!user) {
        throw new CustomError("Invalid request!", 404);
      }

      const wallet = await Wallet.findById(walletId).session(session);

      if (!wallet || String(wallet.userId) !== String(userId)) {
        throw new CustomError("Invalid wallet!", 404);
      }

      if (wallet.isLocked) {
        throw new CustomError(wallet.lockedMessage || "Wallet is locked!", 400);
      }

      const asset = await Asset.findById(assetId).session(session);

      if (!asset) {
        throw new CustomError("Asset not found!", 404);
      }

      const currentPrice = Number(asset.priceData?.current);

      if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
        throw new CustomError("Invalid asset price!", 400);
      }

      const execution = tradeBuyAccountingService.calculateBuyExecution({
        amount,
        currentPrice,
        extra: extra ?? 0,
        executionType,
        leverage,
      });

      const {
        marginAmount,
        quantity,
        positionAmount,
        positionCost,
        marginDebt,
        leverageMultiplier,
        leveragedExtra,
      } = execution;

      wallet.balance = wallet.balance || {
        available: 0,
        total: 0,
      };

      const walletAvailable = Number(wallet.balance.available ?? 0);
      const walletDebt = Number(wallet.marginDebt ?? 0);

      if (
        !Number.isFinite(walletAvailable) ||
        !Number.isFinite(walletDebt) ||
        walletDebt < 0
      ) {
        throw new CustomError("Invalid wallet balance or margin debt!", 400);
      }

      let plan = null;

      if (wallet.slug === "auto") {
        if (!planId) {
          throw new CustomError("Auto-plan trades require a planId!", 400);
        }

        plan = user.activePlans?.find(
          (item) =>
            String(item.planId) === String(planId) && item.status === "active",
        );

        if (!plan) {
          throw new CustomError("Active plan not found!", 404);
        }

        const planAvailable = Number(plan.balance?.available ?? 0);

        if (!Number.isFinite(planAvailable) || planAvailable < marginAmount) {
          throw new CustomError("Plan balance not sufficient!", 400);
        }

        plan.balance.available = planAvailable - marginAmount;

        await user.save({ session });
      } else {
        if (walletAvailable < marginAmount) {
          throw new CustomError("Insufficient funds!", 400);
        }

        tradeBuyAccountingService.debitWallet({
          wallet,
          amount: marginAmount,
        });
      }

      // Track aggregate margin debt on the wallet.
      wallet.marginDebt = walletDebt + marginDebt;

      await wallet.save({ session });

      const newTrade = tradeBuyDataBuilder.build({
        userId,
        asset,
        planId,
        userWallet: wallet,
        currentPrice,
        quantity,
        principal: marginAmount,
        positionAmount,
        positionCost,
        marginDebt,
        interval,
        executionType,
        leverageMultiplier,
        leveragedExtra,
        tp,
        sl,
        entry,
        exit,
        user,
        positionSide: "long",
      });

      newTrade.executionType = executionType;
      newTrade.customDate = customDate || undefined;
      newTrade.status = "open";

      const [trade] = await Trade.create([newTrade], { session });

      const buyTradeForPosition = {
        _id: trade._id,
        userId: trade.userId,
        asset: trade.asset,
        orderType: "buy",
        positionSide: "long",
        execution: {
          quantity: trade.execution.quantity,
          amount: trade.execution.amount,
          positionAmount: trade.execution.positionAmount,
          positionCost: trade.execution.positionCost,
          marginDebt: trade.execution.marginDebt,
          price: trade.execution.price,
        },
        wallet: trade.wallet,
        planId: trade.planId,
        fullname: trade.fullname,
        assetType: trade.assetType,
        extra: trade.extra,
      };

      const position = await positionService.updatePosition(
        buyTradeForPosition,
        session,
      );

      await portfolioService.createPortfolioSnapshot(
        trade.userId,
        "trade_buy",
        {
          tradeId: trade._id,
          assetSymbol: trade.asset.symbol,
        },
        session,
      );

      await walletSnapshotService.createWalletSnapshot(
        trade.wallet.id,
        "trade_buy",
        {
          tradeId: trade._id,
          assetSymbol: trade.asset.symbol,
        },
        session,
      );

      await session.commitTransaction();

      return {
        success: true,
        trade,
        position,
        email: user.contactInfo?.email,
      };
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }

      console.error("createBuyTrade error:", error);

      if (error instanceof CustomError) {
        throw error;
      }

      throw new CustomError(
        error.message || "Failed to create trade!",
        error.statusCode || 500,
      );
    } finally {
      await session.endSession();
    }
  }

  async createShortTrade(tradeData) {
    const {
      userId,
      assetId,
      planId,
      executionType,
      walletId,
      amount,
      leverage,
      sl,
      tp,
      entry,
      exit,
      interval,
      extra,
      customDate,
    } = tradeData;

    if (
      !userId ||
      !assetId ||
      !walletId ||
      amount === undefined ||
      amount === null
    ) {
      throw new CustomError("Fill in the required fields!", 400);
    }

    const session = await mongoose.startSession();

    try {
      session.startTransaction();

      const user = await User.findById(userId).session(session);

      if (!user) {
        throw new CustomError("Invalid request!", 404);
      }

      const wallet = await Wallet.findById(walletId).session(session);

      if (!wallet || String(wallet.userId) !== String(userId)) {
        throw new CustomError("Invalid wallet!", 404);
      }

      if (wallet.isLocked) {
        throw new CustomError(wallet.lockedMessage || "Wallet is locked!", 400);
      }

      const asset = await Asset.findById(assetId).session(session);

      if (!asset) {
        throw new CustomError("Asset not found!", 404);
      }

      const currentPrice = Number(asset.priceData?.current);

      const execution = tradeBuyAccountingService.calculateBuyExecution({
        amount,
        currentPrice,
        extra: extra ?? 0,
        executionType,
        leverage,
      });

      const {
        marginAmount,
        quantity,
        positionAmount,
        positionCost,
        marginDebt,
        leverageMultiplier,
        leveragedExtra,
      } = execution;

      wallet.balance = wallet.balance || {
        available: 0,
        total: 0,
      };

      const walletAvailable = Number(wallet.balance.available ?? 0);
      const walletDebt = Number(wallet.marginDebt ?? 0);

      if (
        !Number.isFinite(walletAvailable) ||
        !Number.isFinite(walletDebt) ||
        walletDebt < 0
      ) {
        throw new CustomError("Invalid wallet balance or debt!", 400);
      }

      let plan = null;

      if (wallet.slug === "auto") {
        if (!planId) {
          throw new CustomError("Auto-plan trades require a planId!", 400);
        }

        plan = user.activePlans?.find(
          (item) =>
            String(item.planId) === String(planId) && item.status === "active",
        );

        if (!plan) {
          throw new CustomError("Active plan not found!", 404);
        }

        const planAvailable = Number(plan.balance?.available ?? 0);

        if (!Number.isFinite(planAvailable) || planAvailable < marginAmount) {
          throw new CustomError("Plan balance not sufficient!", 400);
        }

        plan.balance.available = planAvailable - marginAmount;

        await user.save({ session });
      } else {
        if (walletAvailable < marginAmount) {
          throw new CustomError("Insufficient funds!", 400);
        }

        tradeBuyAccountingService.debitWallet({
          wallet,
          amount: marginAmount,
        });
      }

      // Track the short's outstanding margin debt.
      wallet.marginDebt = walletDebt + marginDebt;

      await wallet.save({ session });

      const newTrade = tradeBuyDataBuilder.build({
        userId,
        asset,
        planId,
        userWallet: wallet,
        currentPrice,
        quantity,
        principal: marginAmount,
        positionAmount,
        positionCost,
        marginDebt,
        interval,
        executionType,
        leverageMultiplier,
        leveragedExtra,
        tp,
        sl,
        entry,
        exit,
        user,
        positionSide: "short",
      });

      newTrade.executionType = executionType;
      newTrade.customDate = customDate || undefined;
      newTrade.status = "open";

      const [trade] = await Trade.create([newTrade], { session });

      const shortTradeForPosition = {
        _id: trade._id,
        userId: trade.userId,
        asset: trade.asset,
        orderType: "sell",
        positionSide: "short",
        execution: {
          quantity: trade.execution.quantity,
          amount: trade.execution.amount,
          positionAmount: trade.execution.positionAmount,
          positionCost: trade.execution.positionCost,
          marginDebt: trade.execution.marginDebt,
          price: trade.execution.price,
        },
        wallet: trade.wallet,
        planId: trade.planId,
        fullname: trade.fullname,
        assetType: trade.assetType,
        extra: trade.extra,
      };

      // Routes short sells to positionShortService.
      const position = await positionService.updatePosition(
        shortTradeForPosition,
        session,
      );

      await portfolioService.createPortfolioSnapshot(
        trade.userId,
        "trade_short_open",
        {
          tradeId: trade._id,
          assetSymbol: trade.asset.symbol,
        },
        session,
      );

      await walletSnapshotService.createWalletSnapshot(
        trade.wallet.id,
        "trade_short_open",
        {
          tradeId: trade._id,
          assetSymbol: trade.asset.symbol,
        },
        session,
      );

      await session.commitTransaction();

      return {
        success: true,
        trade,
        position,
        email: user.contactInfo?.email,
      };
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }

      console.error("createShortTrade error:", error);

      if (error instanceof CustomError) {
        throw error;
      }

      throw new CustomError(
        error.message || "Failed to create short trade!",
        error.statusCode || 500,
      );
    } finally {
      await session.endSession();
    }
  }

  async closeShortTradeOrder(formData) {
    const { tradeId, closeAmount } = formData;

    if (!tradeId) {
      throw new CustomError("Trade ID is required!", 400);
    }

    const session = await mongoose.startSession();
    let transactionCommitted = false;

    try {
      session.startTransaction();

      const trade = await Trade.findById(tradeId).session(session);

      if (!trade) {
        throw new CustomError("Trade not found!", 404);
      }

      if (trade.status !== "open") {
        throw new CustomError("Trade is not open!", 400);
      }

      if (trade.orderType !== "sell" || trade.positionSide !== "short") {
        throw new CustomError(
          "Only open short trades can be closed using this method!",
          400,
        );
      }

      const position = await Position.findOne({
        tradeIds: trade._id,
        userId: trade.userId,
        "asset.assetId": trade.asset.assetId,
        "wallet.id": trade.wallet.id,
        status: "open",
        positionSide: "short",
      }).session(session);

      if (!position) {
        throw new CustomError(
          "Open short position not found for this trade!",
          404,
        );
      }

      const asset = await Asset.findById(trade.asset.assetId).session(session);

      if (!asset) {
        throw new CustomError("Asset not found!", 404);
      }

      const wallet = await Wallet.findById(trade.wallet.id).session(session);

      if (!wallet || String(wallet.userId) !== String(trade.userId)) {
        throw new CustomError("Wallet not found!", 404);
      }

      const round = (value) => Number(value.toFixed(8));

      const currentPrice = Number(asset.priceData?.current);
      const quantity = Number(trade.execution?.quantity);
      const capital = Number(trade.execution?.amount);

      const positionCost = Number(
        trade.execution?.positionCost ??
          trade.execution?.positionAmount ??
          capital,
      );

      const marginDebt = Number(trade.execution?.marginDebt ?? 0);

      const extra = Number(trade.extra ?? 0);

      if (
        !Number.isFinite(currentPrice) ||
        currentPrice <= 0 ||
        !Number.isFinite(quantity) ||
        quantity <= 0 ||
        !Number.isFinite(capital) ||
        capital <= 0 ||
        !Number.isFinite(positionCost) ||
        positionCost <= 0 ||
        !Number.isFinite(marginDebt) ||
        marginDebt < 0 ||
        !Number.isFinite(extra) ||
        extra < 0
      ) {
        throw new CustomError("Invalid short trade values!", 400);
      }

      const currentBaseValue = quantity * currentPrice;
      const currentTradeValue = currentBaseValue + extra;

      if (!Number.isFinite(currentTradeValue) || currentTradeValue <= 0) {
        throw new CustomError("Invalid current short trade value!", 400);
      }

      let closeRatio = 1;

      if (
        closeAmount !== undefined &&
        closeAmount !== null &&
        closeAmount !== ""
      ) {
        const requestedCloseAmount = Number(closeAmount);

        if (
          !Number.isFinite(requestedCloseAmount) ||
          requestedCloseAmount <= 0
        ) {
          throw new CustomError("Invalid close amount!", 400);
        }

        closeRatio = Math.min(requestedCloseAmount / currentTradeValue, 1);
      }

      if (closeRatio >= 0.999999) {
        closeRatio = 1;
      }

      const isFullClose = closeRatio === 1;

      const quantityToClose = isFullClose
        ? quantity
        : round(quantity * closeRatio);

      const capitalToClose = isFullClose
        ? capital
        : round(capital * closeRatio);

      const positionCostToClose = isFullClose
        ? positionCost
        : round(positionCost * closeRatio);

      const marginDebtToClose = isFullClose
        ? marginDebt
        : round(marginDebt * closeRatio);

      const extraToClose = isFullClose ? extra : round(extra * closeRatio);

      if (
        quantityToClose <= 0 ||
        quantityToClose > quantity ||
        capitalToClose <= 0 ||
        capitalToClose > capital ||
        positionCostToClose <= 0 ||
        positionCostToClose > positionCost ||
        marginDebtToClose < 0 ||
        marginDebtToClose > marginDebt ||
        extraToClose < 0 ||
        extraToClose > extra
      ) {
        throw new CustomError(
          "Invalid amounts calculated for short closure!",
          400,
        );
      }

      const marketValueToClose = quantityToClose * currentPrice;

      if (!Number.isFinite(marketValueToClose) || marketValueToClose <= 0) {
        throw new CustomError("Invalid short market value!", 400);
      }

      // Short P/L is entry cost minus current buyback value.
      const tradeProfitLoss = round(
        positionCostToClose - marketValueToClose + extraToClose,
      );

      // Return principal plus realized short P/L.
      // This can be negative on a loss.
      const walletCredit = round(capitalToClose + tradeProfitLoss);

      if (!Number.isFinite(tradeProfitLoss) || !Number.isFinite(walletCredit)) {
        throw new CustomError("Invalid short trade settlement!", 400);
      }

      const walletDebt = Number(wallet.marginDebt ?? 0);

      if (
        !Number.isFinite(walletDebt) ||
        walletDebt < 0 ||
        walletDebt + 0.00000001 < marginDebtToClose
      ) {
        throw new CustomError(
          "Wallet margin debt is insufficient to repay this trade!",
          400,
        );
      }

      const closedAt = new Date();

      // Settle normal wallet or auto-plan balances.
      if (wallet.slug === "auto") {
        if (!trade.planId) {
          throw new CustomError("Auto-plan trade is missing its planId!", 400);
        }

        const user = await User.findById(trade.userId).session(session);

        if (!user) {
          throw new CustomError("User not found!", 404);
        }

        const activePlan = user.activePlans?.find(
          (plan) =>
            String(plan.planId) === String(trade.planId) &&
            plan.status === "active",
        );

        if (!activePlan) {
          throw new CustomError("Active plan not found!", 404);
        }

        const available = Number(activePlan.balance?.available ?? 0);

        if (!Number.isFinite(available)) {
          throw new CustomError("Invalid active plan balance!", 400);
        }

        activePlan.balance.available = round(available + walletCredit);

        if (activePlan.balance.total !== undefined) {
          const total = Number(activePlan.balance.total);

          if (!Number.isFinite(total)) {
            throw new CustomError("Invalid active plan total balance!", 400);
          }

          activePlan.balance.total = round(total + tradeProfitLoss);
        }

        await user.save({ session });
      } else {
        wallet.balance = wallet.balance || {
          available: 0,
          total: 0,
        };

        const available = Number(wallet.balance.available ?? 0);
        const total = Number(wallet.balance.total ?? 0);

        if (!Number.isFinite(available) || !Number.isFinite(total)) {
          throw new CustomError("Invalid wallet balance!", 400);
        }

        wallet.balance.available = round(available + walletCredit);

        wallet.balance.total = round(total + tradeProfitLoss);
      }

      // Reduce aggregate wallet debt.
      wallet.marginDebt = Math.max(0, walletDebt - marginDebtToClose);

      await wallet.save({ session });

      // Calculate remaining original Trade values.
      const remainingQuantity = isFullClose
        ? 0
        : round(quantity - quantityToClose);

      const remainingCapital = isFullClose
        ? 0
        : round(capital - capitalToClose);

      const remainingPositionCost = isFullClose
        ? 0
        : round(positionCost - positionCostToClose);

      const remainingMarginDebt = isFullClose
        ? 0
        : round(marginDebt - marginDebtToClose);

      const remainingExtra = isFullClose ? 0 : round(extra - extraToClose);

      const remainingBaseValue = remainingQuantity * currentPrice;

      const remainingCurrentValue = remainingBaseValue + remainingExtra;

      // Short remaining P/L uses inverse market movement.
      const remainingTotalReturn =
        remainingPositionCost - remainingBaseValue + remainingExtra;

      if (!trade.performance) {
        trade.performance = {};
      }

      if (!Array.isArray(trade.partialCloses)) {
        trade.partialCloses = [];
      }

      if (isFullClose) {
        trade.status = "closed";
        trade.closedAt = closedAt;

        trade.performance.currentBaseValue = round(marketValueToClose);

        trade.performance.currentValue = round(
          marketValueToClose + extraToClose,
        );

        trade.performance.currentPrice = currentPrice;
        trade.performance.extra = extraToClose;
        trade.performance.totalReturn = tradeProfitLoss;

        trade.performance.totalReturnPercent =
          capitalToClose > 0
            ? round((tradeProfitLoss / capitalToClose) * 100)
            : 0;

        trade.performance.todayMarketReturn = 0;
        trade.performance.todayExtra = 0;
        trade.performance.todayReturn = 0;
        trade.performance.todayReturnPercent = 0;
      } else {
        trade.execution.amount = remainingCapital;
        trade.execution.quantity = remainingQuantity;
        trade.execution.positionAmount = remainingPositionCost;
        trade.execution.positionCost = remainingPositionCost;
        trade.execution.marginDebt = remainingMarginDebt;

        trade.extra = remainingExtra;

        trade.performance.currentBaseValue = round(remainingBaseValue);

        trade.performance.currentValue = round(remainingCurrentValue);

        trade.performance.currentPrice = currentPrice;
        trade.performance.extra = remainingExtra;
        trade.performance.totalReturn = round(remainingTotalReturn);

        trade.performance.totalReturnPercent =
          remainingCapital > 0
            ? round((remainingTotalReturn / remainingCapital) * 100)
            : 0;

        trade.partialCloses.push({
          percentClosed: closeRatio * 100,
          quantityClosed: quantityToClose,
          principalClosed: capitalToClose,
          positionCostClosed: positionCostToClose,
          marginDebtClosed: marginDebtToClose,
          marketValueClosed: round(marketValueToClose),
          extraClosed: extraToClose,
          profitLossClosed: tradeProfitLoss,
          closedAt,
          remainingPrincipal: remainingCapital,
          remainingProfitLoss: round(remainingTotalReturn),
        });
      }

      await trade.save({ session });

      if (isFullClose) {
        position.tradeIds = (position.tradeIds || []).filter(
          (id) => id.toString() !== trade._id.toString(),
        );
      }

      // Reconcile the parent Position.
      const positionQuantity = Number(position.quantity ?? 0);
      const positionPrincipal = Number(position.amountInvested ?? 0);
      const positionCostTotal = Number(position.positionCost ?? 0);
      const positionDebt = Number(position.marginDebt ?? 0);
      const positionExtra = Number(position.performance?.extra ?? 0);

      if (
        !Number.isFinite(positionQuantity) ||
        !Number.isFinite(positionPrincipal) ||
        !Number.isFinite(positionCostTotal) ||
        !Number.isFinite(positionDebt) ||
        !Number.isFinite(positionExtra) ||
        positionQuantity + 0.00000001 < quantityToClose ||
        positionPrincipal + 0.00000001 < capitalToClose ||
        positionCostTotal + 0.00000001 < positionCostToClose ||
        positionDebt + 0.00000001 < marginDebtToClose ||
        positionExtra + 0.00000001 < extraToClose
      ) {
        throw new CustomError(
          "Position accounting does not match the short trade!",
          400,
        );
      }

      const nextPositionQuantity = Math.max(
        0,
        round(positionQuantity - quantityToClose),
      );

      const nextPositionPrincipal = Math.max(
        0,
        round(positionPrincipal - capitalToClose),
      );

      const nextPositionCost = Math.max(
        0,
        round(positionCostTotal - positionCostToClose),
      );

      const nextPositionDebt = Math.max(
        0,
        round(positionDebt - marginDebtToClose),
      );

      const nextPositionExtra = Math.max(
        0,
        round(positionExtra - extraToClose),
      );

      position.history.push({
        action: "remove",
        tradeId: trade._id,
        quantity: quantityToClose,
        amount: capitalToClose,
        price: currentPrice,
        timestamp: closedAt,
        positionAmount: positionCostToClose,
        marginDebt: marginDebtToClose,
        extra: extraToClose,
      });

      if (!Array.isArray(position.partialCloses)) {
        position.partialCloses = [];
      }

      position.partialCloses.push({
        percentClosed: closeRatio * 100,

        quantityClosed: quantityToClose,
        principalClosed: capitalToClose,
        positionCostClosed: positionCostToClose,
        marginDebtClosed: marginDebtToClose,

        marketValueClosed: round(marketValueToClose),
        extraClosed: extraToClose,

        // Short sale proceeds are not credited at opening.
        // This records the principal plus realized P/L returned at closing.
        proceeds: walletCredit + marginDebtToClose,
        marginDebtRepaid: marginDebtToClose,
        netWalletCredit: walletCredit,

        marketProfitClosed: round(positionCostToClose - marketValueToClose),
        profitLossClosed: tradeProfitLoss,

        closedAt,

        remainingQuantity: nextPositionQuantity,
        remainingPrincipal: nextPositionPrincipal,
        remainingPositionCost: nextPositionCost,
        remainingMarginDebt: nextPositionDebt,
        remainingExtra: nextPositionExtra,

        remainingProfitLoss: round(
          nextPositionCost -
            nextPositionQuantity * currentPrice +
            nextPositionExtra,
        ),

        priceAtClose: currentPrice,
      });

      const otherOpenTrades = await Trade.countDocuments({
        $and: [
          { _id: { $in: position.tradeIds || [] } },
          { _id: { $ne: trade._id } },
          { status: "open" },
        ],
      }).session(session);

      position.quantity = nextPositionQuantity;
      position.amountInvested = nextPositionPrincipal;
      position.positionCost = nextPositionCost;
      position.marginDebt = nextPositionDebt;

      if (!position.performance) {
        position.performance = {};
      }

      position.performance.currentPrice = currentPrice;
      position.performance.extra = nextPositionExtra;

      if (otherOpenTrades === 0 && isFullClose) {
        // No open trades remain in this short Position.
        position.status = "closed";
        position.quantity = 0;
        position.amountInvested = 0;
        position.positionCost = 0;
        position.marginDebt = 0;

        position.performance.currentBaseValue = 0;
        position.performance.currentValue = 0;
        position.performance.extra = 0;

        // Include the realized P/L of all recorded partial closures.
        const cumulativeProfit = position.partialCloses.reduce(
          (sum, item) => sum + Number(item.profitLossClosed ?? 0),
          0,
        );

        const cumulativePrincipal = position.partialCloses.reduce(
          (sum, item) => sum + Number(item.principalClosed ?? 0),
          0,
        );

        position.performance.totalReturn = round(cumulativeProfit);

        position.performance.totalReturnPercent =
          cumulativePrincipal > 0
            ? round((cumulativeProfit / cumulativePrincipal) * 100)
            : 0;

        position.performance.todayMarketReturn = 0;
        position.performance.todayExtra = 0;
        position.performance.todayReturn = 0;
        position.performance.todayReturnPercent = 0;
      } else {
        position.performance.currentBaseValue = round(
          nextPositionQuantity * currentPrice,
        );

        position.performance.currentValue = round(
          nextPositionQuantity * currentPrice + nextPositionExtra,
        );

        position.performance.totalReturn = round(
          nextPositionCost -
            nextPositionQuantity * currentPrice +
            nextPositionExtra,
        );

        position.performance.totalReturnPercent =
          nextPositionPrincipal > 0
            ? round(
                (position.performance.totalReturn / nextPositionPrincipal) *
                  100,
              )
            : 0;
      }

      await position.save({ session });

      if (position.status === "open" && position.tradeIds?.length) {
        await positionService.redistributeTradeExtra(position, session);
      }

      // Create the buy-to-cover transaction record.
      const buyTradeRecord = {
        userId: trade.userId,
        asset: trade.asset,
        positionSide: "short",
        planId: trade.planId,
        assetType: trade.assetType,
        executionType: trade.executionType,
        orderType: "buy",
        wallet: trade.wallet,
        plan: trade.plan,

        execution: {
          price: currentPrice,
          quantity: quantityToClose,
          amount: capitalToClose,
          positionAmount: round(marketValueToClose),
          positionCost: positionCostToClose,
          marginDebt: marginDebtToClose,
          leverage: trade.execution.leverage || 1,
          type: trade.execution.type,
          interval: trade.execution.interval,
        },

        targets: {
          takeProfit: null,
          stopLoss: null,
          entryPoint: trade.execution.price,
          exitPoint: currentPrice,
        },

        performance: {
          currentBaseValue: round(marketValueToClose),
          currentValue: round(marketValueToClose + extraToClose),
          currentPrice,
          extra: extraToClose,
          totalReturn: tradeProfitLoss,
          totalReturnPercent:
            capitalToClose > 0
              ? round((tradeProfitLoss / capitalToClose) * 100)
              : 0,
          todayMarketReturn: 0,
          todayExtra: 0,
          todayReturn: 0,
          todayReturnPercent: 0,
        },

        status: "closed",
        closedAt,
        closeReason: "short_trade_close",
        extra: extraToClose,
        fullname: trade.fullname,
      };

      const [buyTrade] = await Trade.create([buyTradeRecord], { session });

      await session.commitTransaction();
      transactionCommitted = true;

      const closeResult = {
        success: true,
        originalTrade: trade,
        buyTrade,
        position,
        isFullClose,
        profitLoss: tradeProfitLoss,
        walletCredit,
        marketValueClosed: round(marketValueToClose),
        capitalClosed: capitalToClose,
        positionCostClosed: positionCostToClose,
        marginDebtClosed: marginDebtToClose,
        extraClosed: extraToClose,
      };

      try {
        await portfolioService.createPortfolioSnapshot(
          trade.userId,
          "trade_short_close",
          {
            tradeId: trade._id,
            buyTradeId: buyTrade._id,
            assetSymbol: trade.asset.symbol,
          },
        );
      } catch (snapshotError) {
        console.error("Short close portfolio snapshot failed:", snapshotError);
      }

      try {
        await walletSnapshotService.createWalletSnapshot(
          trade.wallet.id,
          "trade_short_close",
          {
            tradeId: trade._id,
            buyTradeId: buyTrade._id,
            assetSymbol: trade.asset.symbol,
          },
        );
      } catch (snapshotError) {
        console.error("Short close wallet snapshot failed:", snapshotError);
      }

      return closeResult;
    } catch (error) {
      if (!transactionCommitted && session.inTransaction()) {
        try {
          await session.abortTransaction();
        } catch (abortError) {
          console.error("Failed to abort short close:", abortError);
        }
      }

      console.error("closeShortTradeOrder error:", error);

      if (error instanceof CustomError) {
        throw error;
      }

      throw new CustomError(
        error.message || "Failed to close short trade!",
        error.statusCode || 500,
      );
    } finally {
      await session.endSession();
    }
  }

  async closeTradeOrder(formData) {
    const { tradeId, closeAmount } = formData;

    if (!tradeId) {
      throw new CustomError("Trade ID is required!", 400);
    }

    const session = await mongoose.startSession();
    let transactionCommitted = false;

    try {
      session.startTransaction();

      const trade = await Trade.findById(tradeId).session(session);

      if (!trade) {
        throw new CustomError("Trade not found!", 404);
      }

      if (trade.status !== "open") {
        throw new CustomError("Trade is not open!", 400);
      }

      if (
        trade.orderType !== "buy" ||
        (trade.positionSide && trade.positionSide !== "long")
      ) {
        throw new CustomError(
          "Only open long trades can be closed using this method!",
          400,
        );
      }

      const position = await Position.findOne({
        tradeIds: trade._id,
        userId: trade.userId,
        "asset.assetId": trade.asset.assetId,
        "wallet.id": trade.wallet.id,
        status: "open",
        $or: [
          { positionSide: "long" },
          { positionSide: { $exists: false } },
          { positionSide: null },
        ],
      }).session(session);

      if (!position) {
        throw new CustomError(
          "Open long position not found for this trade!",
          404,
        );
      }

      const asset = await Asset.findById(trade.asset.assetId).session(session);

      if (!asset) {
        throw new CustomError("Asset not found!", 404);
      }

      const wallet = await Wallet.findById(trade.wallet.id).session(session);

      if (!wallet || String(wallet.userId) !== String(trade.userId)) {
        throw new CustomError("Wallet not found!", 404);
      }

      const round = (value) => Number(value.toFixed(8));

      const currentPrice = Number(asset.priceData?.current);
      const quantity = Number(trade.execution?.quantity);
      const capital = Number(trade.execution?.amount);

      const positionCost = Number(
        trade.execution?.positionCost ??
          trade.execution?.positionAmount ??
          capital,
      );

      const marginDebt = Number(
        trade.execution?.marginDebt ?? Math.max(0, positionCost - capital),
      );

      const extra = Number(trade.extra ?? 0);

      if (
        !Number.isFinite(currentPrice) ||
        currentPrice <= 0 ||
        !Number.isFinite(quantity) ||
        quantity <= 0 ||
        !Number.isFinite(capital) ||
        capital <= 0 ||
        !Number.isFinite(positionCost) ||
        positionCost <= 0 ||
        !Number.isFinite(marginDebt) ||
        marginDebt < 0 ||
        !Number.isFinite(extra) ||
        extra < 0
      ) {
        throw new CustomError(
          "Invalid trade values. Cannot close this trade!",
          400,
        );
      }

      const currentBaseValue = quantity * currentPrice;
      const currentTradeValue = currentBaseValue + extra;

      if (!Number.isFinite(currentTradeValue) || currentTradeValue <= 0) {
        throw new CustomError("Invalid current trade value!", 400);
      }

      let closeRatio = 1;

      if (
        closeAmount !== undefined &&
        closeAmount !== null &&
        closeAmount !== ""
      ) {
        const requestedCloseAmount = Number(closeAmount);

        if (
          !Number.isFinite(requestedCloseAmount) ||
          requestedCloseAmount <= 0
        ) {
          throw new CustomError("Invalid close amount!", 400);
        }

        closeRatio = Math.min(requestedCloseAmount / currentTradeValue, 1);
      }

      if (closeRatio >= 0.999999) {
        closeRatio = 1;
      }

      const isFullClose = closeRatio === 1;

      const quantityToClose = isFullClose
        ? quantity
        : round(quantity * closeRatio);

      const capitalToClose = isFullClose
        ? capital
        : round(capital * closeRatio);

      const positionCostToClose = isFullClose
        ? positionCost
        : round(positionCost * closeRatio);

      const marginDebtToClose = isFullClose
        ? marginDebt
        : round(marginDebt * closeRatio);

      const extraToClose = isFullClose ? extra : round(extra * closeRatio);

      if (
        quantityToClose <= 0 ||
        quantityToClose > quantity ||
        capitalToClose <= 0 ||
        capitalToClose > capital ||
        positionCostToClose <= 0 ||
        positionCostToClose > positionCost ||
        marginDebtToClose < 0 ||
        marginDebtToClose > marginDebt ||
        extraToClose < 0 ||
        extraToClose > extra
      ) {
        throw new CustomError("Invalid amounts calculated for closure!", 400);
      }

      const marketValueToClose = quantityToClose * currentPrice;

      if (!Number.isFinite(marketValueToClose) || marketValueToClose <= 0) {
        throw new CustomError("Invalid market value to close!", 400);
      }

      const tradeProfitLoss = round(
        marketValueToClose - positionCostToClose + extraToClose,
      );

      const walletCredit = round(
        marketValueToClose + extraToClose - marginDebtToClose,
      );

      if (
        !Number.isFinite(tradeProfitLoss) ||
        !Number.isFinite(walletCredit) ||
        walletCredit < -0.00000001
      ) {
        throw new CustomError("Invalid trade settlement!", 400);
      }

      const walletDebt = Number(wallet.marginDebt ?? 0);

      if (
        !Number.isFinite(walletDebt) ||
        walletDebt < 0 ||
        walletDebt + 0.00000001 < marginDebtToClose
      ) {
        throw new CustomError(
          "Wallet margin debt is insufficient to repay this trade!",
          400,
        );
      }

      const closedAt = new Date();

      wallet.balance = wallet.balance || {
        available: 0,
        total: 0,
      };

      const remainingQuantity = isFullClose
        ? 0
        : round(quantity - quantityToClose);

      const remainingCapital = isFullClose
        ? 0
        : round(capital - capitalToClose);

      const remainingPositionCost = isFullClose
        ? 0
        : round(positionCost - positionCostToClose);

      const remainingMarginDebt = isFullClose
        ? 0
        : round(marginDebt - marginDebtToClose);

      const remainingExtra = isFullClose ? 0 : round(extra - extraToClose);

      const remainingBaseValue = remainingQuantity * currentPrice;
      const remainingCurrentValue = remainingBaseValue + remainingExtra;

      const remainingTotalReturn =
        remainingBaseValue - remainingPositionCost + remainingExtra;

      // Settle the appropriate balance.
      if (wallet.slug === "auto") {
        if (!trade.planId) {
          throw new CustomError("Auto-plan trade is missing its planId!", 400);
        }

        const user = await User.findById(trade.userId).session(session);

        if (!user) {
          throw new CustomError("User not found!", 404);
        }

        const activePlan = user.activePlans?.find(
          (plan) =>
            String(plan.planId) === String(trade.planId) &&
            plan.status === "active",
        );

        if (!activePlan) {
          throw new CustomError("Active plan not found!", 404);
        }

        const available = Number(activePlan.balance?.available ?? 0);

        if (!Number.isFinite(available)) {
          throw new CustomError("Invalid active plan balance!", 400);
        }

        activePlan.balance.available = round(available + walletCredit);

        if (activePlan.balance.total !== undefined) {
          const total = Number(activePlan.balance.total);

          if (!Number.isFinite(total)) {
            throw new CustomError("Invalid active plan total balance!", 400);
          }

          activePlan.balance.total = round(total + tradeProfitLoss);
        }

        // Aggregate debt is tracked on the wallet.
        wallet.marginDebt = Math.max(0, walletDebt - marginDebtToClose);

        await user.save({ session });
        await wallet.save({ session });
      } else {
        const available = Number(wallet.balance.available ?? 0);
        const total = Number(wallet.balance.total ?? 0);

        if (!Number.isFinite(available) || !Number.isFinite(total)) {
          throw new CustomError("Invalid wallet balance!", 400);
        }

        wallet.balance.available = round(available + walletCredit);
        wallet.balance.total = round(total + tradeProfitLoss);

        wallet.marginDebt = Math.max(0, walletDebt - marginDebtToClose);

        await wallet.save({ session });
      }

      if (!trade.performance) {
        trade.performance = {};
      }

      if (!Array.isArray(trade.partialCloses)) {
        trade.partialCloses = [];
      }

      if (isFullClose) {
        trade.status = "closed";
        trade.closedAt = closedAt;

        trade.performance.currentBaseValue = round(marketValueToClose);
        trade.performance.currentValue = round(
          marketValueToClose + extraToClose,
        );
        trade.performance.currentPrice = currentPrice;
        trade.performance.extra = round(extraToClose);
        trade.performance.totalReturn = tradeProfitLoss;
        trade.performance.totalReturnPercent =
          capitalToClose > 0
            ? round((tradeProfitLoss / capitalToClose) * 100)
            : 0;

        trade.performance.todayMarketReturn = 0;
        trade.performance.todayExtra = 0;
        trade.performance.todayReturn = 0;
        trade.performance.todayReturnPercent = 0;
      } else {
        trade.execution.amount = remainingCapital;
        trade.execution.quantity = remainingQuantity;
        trade.execution.positionAmount = remainingPositionCost;
        trade.execution.positionCost = remainingPositionCost;
        trade.execution.marginDebt = remainingMarginDebt;

        trade.extra = remainingExtra;

        trade.performance.currentBaseValue = round(remainingBaseValue);
        trade.performance.currentValue = round(remainingCurrentValue);
        trade.performance.currentPrice = currentPrice;
        trade.performance.extra = remainingExtra;
        trade.performance.totalReturn = round(remainingTotalReturn);
        trade.performance.totalReturnPercent =
          remainingCapital > 0
            ? round((remainingTotalReturn / remainingCapital) * 100)
            : 0;

        trade.partialCloses.push({
          percentClosed: closeRatio * 100,
          quantityClosed: quantityToClose,
          principalClosed: capitalToClose,
          positionCostClosed: positionCostToClose,
          marginDebtClosed: marginDebtToClose,
          marketValueClosed: round(marketValueToClose),
          extraClosed: extraToClose,
          profitLossClosed: tradeProfitLoss,
          closedAt,
          remainingPrincipal: remainingCapital,
          remainingProfitLoss: round(remainingTotalReturn),
        });
      }

      await trade.save({ session });

      // Create the closing transaction record.
      const sellTradeRecord = {
        userId: trade.userId,
        asset: trade.asset,
        positionSide: "long",
        planId: trade.planId,
        assetType: trade.assetType,
        executionType: trade.executionType,
        orderType: "sell",
        wallet: trade.wallet,
        plan: trade.plan,

        execution: {
          price: currentPrice,
          quantity: quantityToClose,
          amount: capitalToClose,
          positionAmount: round(marketValueToClose),
          positionCost: positionCostToClose,
          marginDebt: marginDebtToClose,
          leverage: trade.execution.leverage || 1,
          type: trade.execution.type,
          interval: trade.execution.interval,
        },

        targets: {
          takeProfit: null,
          stopLoss: null,
          entryPoint: trade.execution.price,
          exitPoint: currentPrice,
        },

        performance: {
          currentBaseValue: round(marketValueToClose),
          currentValue: round(marketValueToClose + extraToClose),
          currentPrice,
          extra: extraToClose,
          totalReturn: tradeProfitLoss,
          totalReturnPercent:
            capitalToClose > 0
              ? round((tradeProfitLoss / capitalToClose) * 100)
              : 0,
          todayMarketReturn: 0,
          todayExtra: 0,
          todayReturn: 0,
          todayReturnPercent: 0,
        },

        status: "closed",
        closedAt,
        closeReason: "trade_close",
        extra: extraToClose,
        fullname: trade.fullname,
      };

      const [sellTrade] = await Trade.create([sellTradeRecord], { session });

      // The Position service handles reducing the parent long Position.
      const updatedPosition = await positionService.updatePosition(
        {
          ...sellTradeRecord,
          _id: sellTrade._id,
        },
        session,
      );

      if (isFullClose) {
        updatedPosition.tradeIds = (updatedPosition.tradeIds || []).filter(
          (id) => id.toString() !== trade._id.toString(),
        );

        await updatedPosition.save({ session });
      }

      await session.commitTransaction();
      transactionCommitted = true;

      const closeResult = {
        success: true,
        originalTrade: trade,
        sellTrade,
        position: updatedPosition,
        isFullClose,
        profitLoss: tradeProfitLoss,
        closedAmount: round(marketValueToClose + extraToClose),
        marketValueClosed: round(marketValueToClose),
        capitalClosed: capitalToClose,
        positionCostClosed: positionCostToClose,
        marginDebtClosed: marginDebtToClose,
        extraClosed: extraToClose,
      };

      try {
        await portfolioService.createPortfolioSnapshot(
          trade.userId,
          "trade_sell",
          {
            tradeId: trade._id,
            sellTradeId: sellTrade._id,
            assetSymbol: trade.asset.symbol,
          },
        );
      } catch (snapshotError) {
        console.error(
          "Portfolio snapshot failed after trade close:",
          snapshotError,
        );
      }

      try {
        await walletSnapshotService.createWalletSnapshot(
          trade.wallet.id,
          "trade_sell",
          {
            tradeId: trade._id,
            sellTradeId: sellTrade._id,
            assetSymbol: trade.asset.symbol,
          },
        );
      } catch (snapshotError) {
        console.error(
          "Wallet snapshot failed after trade close:",
          snapshotError,
        );
      }

      return closeResult;
    } catch (error) {
      if (!transactionCommitted && session.inTransaction()) {
        try {
          await session.abortTransaction();
        } catch (abortError) {
          console.error("Failed to abort close transaction:", abortError);
        }
      }

      console.error("Close trade order error:", error);

      if (error instanceof CustomError) {
        throw error;
      }

      throw new CustomError(
        error.message || "Failed to close trade",
        error.statusCode || 500,
      );
    } finally {
      await session.endSession();
    }
  }

  async getTradeById(tradeId) {
    const trade = await Trade.findById(tradeId);
    if (!trade) throw new CustomError("Trade not found!", 404);
    return trade;
  }

  async editTrade(formData) {
    const { tradeId, customDate, leverage } = formData;

    const session = await mongoose.startSession();

    try {
      let updatedTrade;

      await session.withTransaction(async () => {
        const trade = await Trade.findById(tradeId).session(session);

        if (!trade) {
          throw new CustomError("Trade not found!", 404);
        }

        if (trade.orderType !== "buy") {
          throw new CustomError(
            "Only buy trades can have their leverage resized!",
            400,
          );
        }

        const newLeverage = Number(leverage);
        const oldLeverage = Number(trade.execution.leverage) || 1;

        if (
          !Number.isFinite(newLeverage) ||
          newLeverage < 1 ||
          newLeverage > 10
        ) {
          throw new CustomError("Leverage must be between 1x and 10x!", 400);
        }

        const amount = Number(trade.execution.amount);
        const oldQuantity = Number(trade.execution.quantity);

        if (
          !Number.isFinite(amount) ||
          amount <= 0 ||
          !Number.isFinite(oldQuantity) ||
          oldQuantity <= 0
        ) {
          throw new CustomError("Invalid trade values!", 400);
        }

        const asset = await Asset.findById(trade.asset.assetId).session(
          session,
        );

        if (!asset) {
          throw new CustomError("Asset not found!", 404);
        }

        const entryPrice = Number(trade.execution.price);
        const currentPrice = Number(
          asset.priceData?.current ??
            trade.performance?.currentPrice ??
            entryPrice,
        );

        if (
          !Number.isFinite(entryPrice) ||
          entryPrice <= 0 ||
          !Number.isFinite(currentPrice) ||
          currentPrice <= 0
        ) {
          throw new CustomError("Invalid asset price!", 400);
        }

        // Original values for this trade only.
        const oldPositionCost = Number(
          trade.execution.positionCost ??
            trade.execution.positionAmount ??
            amount * oldLeverage,
        );

        const oldMarginDebt = Number(
          trade.execution.marginDebt ?? Math.max(0, oldPositionCost - amount),
        );

        const oldExtra = Number(trade.extra) || 0;

        // Find the aggregate position containing this trade.
        const position = await Position.findOne({
          userId: trade.userId,
          "asset.assetId": trade.asset.assetId,
          "wallet.id": trade.wallet.id,
          status: "open",
          tradeIds: trade._id,
        }).session(session);

        if (!position) {
          throw new CustomError(
            "Open position containing this trade was not found!",
            404,
          );
        }

        const newPositionCost = amount * newLeverage;
        const newMarginDebt = Math.max(0, newPositionCost - amount);
        const newQuantity = newPositionCost / entryPrice;

        // Assumes the existing bonus was already leverage-adjusted.
        const newExtra = (oldExtra / oldLeverage) * newLeverage;

        // Calculate how much this specific trade changes.
        const quantityDelta = newQuantity - oldQuantity;
        const costDelta = newPositionCost - oldPositionCost;
        const debtDelta = newMarginDebt - oldMarginDebt;

        const oldMarketValue = oldQuantity * currentPrice;
        const newMarketValue = newQuantity * currentPrice;
        const marketValueDelta = newMarketValue - oldMarketValue;
        const extraDelta = newExtra - oldExtra;

        // Update the selected trade's execution.
        trade.execution.type = "leverage";
        trade.execution.leverage = newLeverage;
        trade.execution.positionAmount = newPositionCost;
        trade.execution.positionCost = newPositionCost;
        trade.execution.marginDebt = newMarginDebt;
        trade.execution.quantity = newQuantity;

        // Recalculate this trade's current performance.
        trade.performance.currentBaseValue = newMarketValue;
        trade.performance.currentValue = newMarketValue + newExtra;
        trade.performance.currentPrice = currentPrice;
        trade.performance.totalReturn =
          newMarketValue - newPositionCost + newExtra;

        trade.performance.totalReturnPercent =
          amount > 0 ? (trade.performance.totalReturn / amount) * 100 : 0;

        trade.extra = newExtra;

        if (customDate) {
          trade.customDate = customDate;
        }

        // Update only the selected trade's contribution to the Position.
        position.quantity = Math.max(
          0,
          Number(position.quantity) + quantityDelta,
        );

        position.positionCost = Math.max(
          0,
          Number(position.positionCost ?? 0) + costDelta,
        );

        position.marginDebt = Math.max(
          0,
          Number(position.marginDebt ?? 0) + debtDelta,
        );

        position.performance.currentBaseValue = Math.max(
          0,
          Number(position.performance.currentBaseValue ?? 0) + marketValueDelta,
        );

        position.performance.extra = Math.max(
          0,
          Number(position.performance.extra ?? 0) + extraDelta,
        );

        position.performance.currentValue =
          position.performance.currentBaseValue + position.performance.extra;

        position.performance.currentPrice = currentPrice;

        position.averageEntryPrice =
          position.quantity > 0 ? position.positionCost / position.quantity : 0;

        position.performance.totalReturn =
          position.performance.currentBaseValue -
          position.positionCost +
          position.performance.extra;

        position.performance.totalReturnPercent =
          Number(position.amountInvested) > 0
            ? (position.performance.totalReturn /
                Number(position.amountInvested)) *
              100
            : 0;

        await trade.save({ session });
        await position.save({ session });

        updatedTrade = trade;
      });

      return updatedTrade;
    } catch (error) {
      if (error instanceof CustomError) {
        throw error;
      }

      throw new CustomError(error.message, 500);
    } finally {
      await session.endSession();
    }
  }

  async deleteTradeOrder(tradeId) {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
      const trade = await Trade.findById(tradeId).session(session);
      if (!trade) throw new CustomError("Trade not found!", 404);

      const [user, tradeAcct] = await Promise.all([
        await User.findById(trade.userId).session(session),
        await Wallet.findById(trade.wallet.id).session(session),
      ]);

      if (!user) throw new CustomError("User not found!", 404);
      if (!tradeAcct) throw new CustomError("Wallet not found!", 404);

      const userPlans = user.activePlans;

      if (trade.planId) {
        const plan = userPlans.find((pl) => pl.planId === trade.planId);
        plan.balance.available += trade.execution.amount;
      } else {
        tradeAcct.balance.available += trade.execution.amount;
      }

      await user.save({ session });
      await tradeAcct.save({ session });

      const deletedTrade =
        await Trade.findByIdAndDelete(tradeId).session(session);
      if (!deletedTrade) throw new CustomError("Trade not found!", 404);

      await session.commitTransaction();
      session.endSession();

      return true;
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }

  async getAllTrades(filters = {}) {
    const {
      status,
      assetType,
      walletName,
      userId,
      sortBy = "createdAt",
      sortOrder = "desc",
      page = 1,
      limit = 10,
      search = "",
    } = filters;

    const query = {};

    if (status) query.status = status;
    if (assetType) query.assetType = assetType;

    if (userId) query.userId = userId;

    if (walletName) {
      query["wallet.name"] = walletName;
    }

    const allowedSortFields = [
      "createdAt",
      "updatedAt",
      "status",
      "assetType",
      "amount",
      "price",
    ];

    const safeSortBy = allowedSortFields.includes(sortBy)
      ? sortBy
      : "createdAt";

    const sort = {
      [safeSortBy]: sortOrder === "asc" ? 1 : -1,
    };

    const currentPage = Math.max(1, Number(page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(limit) || 10));
    const skip = (currentPage - 1) * pageSize;

    // Add search fields that exist in your Trade schema
    if (search.trim()) {
      const searchRegex = new RegExp(
        search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        "i",
      );

      query.$or = [{ assetType: searchRegex }, { status: searchRegex }];
    }

    const [trades, totalItems] = await Promise.all([
      Trade.find(query)
        .select("-__v")
        .sort(sort)
        .skip(skip)
        .limit(pageSize)
        .lean()
        .exec(),

      Trade.countDocuments(query),
    ]);

    const totalPages = Math.ceil(totalItems / pageSize);

    return {
      trades,
      pagination: {
        currentPage,
        pageSize,
        totalItems,
        totalPages,
        hasNextPage: currentPage < totalPages,
        hasPreviousPage: currentPage > 1,
      },
    };
  }

  async getUserTrades(userId, filters = {}) {
    const { status, assetType, limit = 50, skip = 0 } = filters;
    const query = { userId };

    if (status) query.status = status;
    if (assetType) query.assetType = assetType;

    const trades = await Trade.find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .skip(skip);

    const total = await Trade.countDocuments(query);

    return {
      trades,
      total,
      limit,
      skip,
      hasMore: skip + limit < total,
    };
  }

  async getTradeWithPosition(tradeId) {
    const trade = await this.getTradeById(tradeId);

    const Position = require("../models/Position");
    const position = await Position.findOne({
      userId: trade.userId,
      "asset.assetId": trade.asset.assetId,
      "wallet.id": trade.wallet.id,
    });

    return {
      trade,
      position,
      isPositionActive: position?.status === "open",
    };
  }
}

const tradeService = new TradeService();
module.exports = tradeService;
