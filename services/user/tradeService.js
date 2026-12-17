const { default: mongoose } = require("mongoose");
const Trade = require("../../models/Trade");
const Wallet = require("../../models/Wallet");
const { CustomError } = require("../../utils/utils");
const { fetchPlanById } = require("./autoPlanService");
const Asset = require("../../models/Asset");
const User = require("../../models/User");
const positionService = require("./positionService");
const Position = require("../../models/Position");
const walletSnapshotService = require("./walletSnapshotService");
const portfolioService = require("./portfolioService");
const {
  calculateMarketValue,
  calculatePartialClose,
  calculateRealizedProfit,
  calculateReturnPercent,
  calculatePositionTotals,
  hasNoRemainingExposure,
} = require("../../utils/trading/positionCalculation");

const {
  requireFiniteNumber,
  validateMarketPrice,
  validateTradeIdentifiers,
} = require("../../utils/trading/tradeValidation");

const tradeBuyAccountingService = require("../trading/trades/tradeBuyAccountingService");
const tradeBuyDataBuilder = require("../trading/trades/tradeBuyDataBuilder");
const limitOrderService = require("./limitOrderService");

async function buyAsset(userId, assetData) {
  if (!userId) {
    throw new CustomError("Bad credentials!", 400);
  }

  const {
    assetId,
    planId,
    orderType,
    walletId,
    amount,
    leverage,
    interval,
    tp,
    sl,
    entry,
    exit,
    executionType,
    extra: baseExtra = 0,
  } = assetData;

  if (
    !assetId ||
    orderType !== "buy" ||
    !walletId ||
    amount == null ||
    !executionType
  ) {
    throw new CustomError("Bad request!", 400);
  }

  const validExecutionTypes = [
    "market",
    "leverage",
    "stoploss",
    "takeprofit",
    "limit",
  ];

  if (!validExecutionTypes.includes(executionType)) {
    throw new CustomError("Invalid execution type!", 400);
  }

  const validateTarget = (value) =>
    value != null &&
    value !== "" &&
    Number.isFinite(Number(value)) &&
    Number(value) > 0;

  if (executionType === "stoploss" && !validateTarget(sl)) {
    throw new CustomError("A valid stop-loss price is required!", 400);
  }

  if (executionType === "takeprofit" && !validateTarget(tp)) {
    throw new CustomError("A valid take-profit price is required!", 400);
  }

  if (executionType === "limit") {
    if (
      !validateTarget(entry) ||
      !validateTarget(sl) ||
      !validateTarget(tp) ||
      typeof interval !== "string" ||
      !interval.trim()
    ) {
      throw new CustomError(
        "Limit orders require a valid entry, stop-loss, take-profit and interval!",
        400,
      );
    }
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const user = await User.findById(userId).session(session);

    if (!user) {
      throw new CustomError("User not found!", 404);
    }

    const asset = await Asset.findById(assetId).session(session);

    if (!asset) {
      throw new CustomError("Asset not found!", 404);
    }

    const userWallet = await Wallet.findById(walletId).session(session);

    if (!userWallet) {
      throw new CustomError("Wallet not found!", 404);
    }

    if (userWallet.isLocked) {
      throw new CustomError(userWallet.lockedMessage, 403);
    }

    if (executionType === "limit") {
      const result = await limitOrderService.place({
        userId,
        asset,
        wallet: userWallet,
        planId,
        amount,
        extra: baseExtra,
        interval,
        entry,
        sl,
        tp,
        session,
      });

      await session.commitTransaction();

      return {
        success: true,
        trade: result.order,
        user,
      };
    }

    const buyExecution = tradeBuyAccountingService.calculateBuyExecution({
      amount,
      currentPrice: Number(asset.priceData?.current),
      extra: baseExtra,
      executionType,
      leverage,
    });

    const {
      marginAmount,
      currentPrice,
      parsedExtra,
      isLeveraged,
      leverageMultiplier,
      principal,
      requestedExposure,
      quantity,
      positionCost,
      positionAmount,
      marginDebt,
      leveragedExtra,
    } = buyExecution;

    if (Number(userWallet.balance.available) < principal) {
      throw new CustomError("Insufficient funds!", 400);
    }

    tradeBuyAccountingService.debitWallet({
      wallet: userWallet,
      amount: principal,
    });

    await userWallet.save({ session });

    const tradeData = tradeBuyDataBuilder.build({
      userId,
      asset,
      planId,
      userWallet,
      currentPrice,
      quantity,
      principal,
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
    });

    const [createdTrade] = await Trade.create([tradeData], {
      session,
    });

    const createdExecution =
      typeof createdTrade.execution.toObject === "function"
        ? createdTrade.execution.toObject()
        : createdTrade.execution;

    const buyTradeForPosition = {
      _id: createdTrade._id,
      userId: createdTrade.userId,
      asset: createdTrade.asset,
      orderType: "buy",
      positionSide: "long",

      execution: {
        ...createdExecution,
        price: currentPrice,
      },

      performance: createdTrade.performance,
      wallet: createdTrade.wallet,
      planId: createdTrade.planId,
      fullname: createdTrade.fullname,
      assetType: createdTrade.assetType,
      extra: createdTrade.extra,
    };

    await positionService.updatePosition(buyTradeForPosition, session);

    await portfolioService.createPortfolioSnapshot(
      createdTrade.userId,
      "trade_buy",
      {
        tradeId: createdTrade._id,
        assetSymbol: createdTrade.asset.symbol,
      },
      session,
    );

    await walletSnapshotService.createWalletSnapshot(
      createdTrade.wallet.id,
      "trade_buy",
      {
        tradeId: createdTrade._id,
        assetSymbol: createdTrade.asset.symbol,
      },
      session,
    );

    await session.commitTransaction();

    return {
      success: true,
      trade: createdTrade,
      user,
    };
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    console.error(error);

    if (error instanceof CustomError) {
      throw error;
    }

    throw new CustomError(
      error.message || "Failed to process trade",
      error.statusCode || 500,
    );
  } finally {
    await session.endSession();
  }
}

async function openShortAsset(userId, assetData) {
  if (!userId) {
    throw new CustomError("Bad credentials!", 400);
  }

  const {
    assetId,
    planId,
    walletId,
    amount,
    leverage,
    interval,
    tp,
    sl,
    entry,
    exit,
    executionType,
    extra: baseExtra = 0,
  } = assetData;

  if (!assetId || !walletId || amount == null || !executionType) {
    throw new CustomError("Bad request!", 400);
  }

  const validExecutionTypes = [
    "market",
    "leverage",
    "stoploss",
    "takeprofit",
    "limit",
  ];

  if (!validExecutionTypes.includes(executionType)) {
    throw new CustomError("Invalid execution type!", 400);
  }

  const validateTarget = (value) =>
    value != null &&
    value !== "" &&
    Number.isFinite(Number(value)) &&
    Number(value) > 0;

  if (executionType === "stoploss" && !validateTarget(sl)) {
    throw new CustomError("A valid stop-loss price is required!", 400);
  }

  if (executionType === "takeprofit" && !validateTarget(tp)) {
    throw new CustomError("A valid take-profit price is required!", 400);
  }

  if (executionType === "limit") {
    if (
      !validateTarget(entry) ||
      !validateTarget(sl) ||
      !validateTarget(tp) ||
      typeof interval !== "string" ||
      !interval.trim()
    ) {
      throw new CustomError(
        "Limit orders require a valid entry, stop-loss, take-profit and interval!",
        400,
      );
    }
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const user = await User.findById(userId).session(session);

    if (!user) {
      throw new CustomError("User not found!", 404);
    }

    const asset = await Asset.findById(assetId).session(session);

    if (!asset) {
      throw new CustomError("Asset not found!", 404);
    }

    const userWallet = await Wallet.findById(walletId).session(session);

    if (!userWallet) {
      throw new CustomError("Wallet not found!", 404);
    }

    if (String(userWallet.userId) !== String(userId)) {
      throw new CustomError("Wallet does not belong to this user!", 403);
    }

    if (userWallet.isLocked) {
      throw new CustomError(userWallet.lockedMessage, 403);
    }

    if (executionType === "limit") {
      const result = await limitOrderService.place({
        userId,
        asset,
        wallet: userWallet,
        planId,
        amount,
        extra: baseExtra,
        interval,
        entry,
        sl,
        tp,
        orderType: "sell",
        session,
      });

      await session.commitTransaction();

      return {
        success: true,
        trade: result.order,
        user,
      };
    }

    const shortExecution = tradeBuyAccountingService.calculateBuyExecution({
      amount,
      currentPrice: Number(asset.priceData?.current),
      extra: baseExtra,
      executionType,
      leverage,
    });

    const {
      currentPrice,
      principal,
      quantity,
      positionAmount,
      positionCost,
      marginDebt,
      leverageMultiplier,
      leveragedExtra,
    } = shortExecution;

    if (Number(userWallet.balance.available) < principal) {
      throw new CustomError("Insufficient funds!", 400);
    }

    tradeBuyAccountingService.debitWallet({
      wallet: userWallet,
      amount: principal,
    });

    await userWallet.save({ session });

    const tradeData = tradeBuyDataBuilder.build({
      userId,
      asset,
      planId,
      userWallet,
      currentPrice,
      quantity,
      principal,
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

    const [createdTrade] = await Trade.create([tradeData], {
      session,
    });

    const createdExecution =
      typeof createdTrade.execution.toObject === "function"
        ? createdTrade.execution.toObject()
        : createdTrade.execution;

    const shortTradeForPosition = {
      _id: createdTrade._id,
      userId: createdTrade.userId,
      asset: createdTrade.asset,
      orderType: "sell",
      positionSide: "short",

      execution: {
        ...createdExecution,
        price: currentPrice,
      },

      performance: createdTrade.performance,
      wallet: createdTrade.wallet,
      planId: createdTrade.planId,
      fullname: createdTrade.fullname,
      assetType: createdTrade.assetType,
      extra: createdTrade.extra,
    };

    await positionService.updatePosition(shortTradeForPosition, session);

    await portfolioService.createPortfolioSnapshot(
      createdTrade.userId,
      "trade_short_open",
      {
        tradeId: createdTrade._id,
        assetSymbol: createdTrade.asset.symbol,
      },
      session,
    );

    await walletSnapshotService.createWalletSnapshot(
      createdTrade.wallet.id,
      "trade_short_open",
      {
        tradeId: createdTrade._id,
        assetSymbol: createdTrade.asset.symbol,
      },
      session,
    );

    await session.commitTransaction();

    return {
      success: true,
      trade: createdTrade,
      user,
    };
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    console.error("openShortAsset error:", error);

    if (error instanceof CustomError) {
      throw error;
    }

    throw new CustomError(
      error.message || "Failed to open short position",
      error.statusCode || 500,
    );
  } finally {
    await session.endSession();
  }
}

async function sellAsset(formData) {
  const { userId, positionId, amount } = formData;

  if (!userId) {
    throw new CustomError("Bad credentials!", 400);
  }

  if (!positionId || amount == null) {
    throw new CustomError(
      "Bad request! positionId and amount are required",
      400,
    );
  }

  let closeAmount;

  try {
    closeAmount = requireFiniteNumber(amount, "Close amount");
  } catch {
    throw new CustomError("Invalid amount!", 400);
  }

  if (closeAmount <= 0) {
    throw new CustomError("Invalid amount! Must be a positive number", 400);
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const position = await Position.findById(positionId).session(session);

    if (!position) {
      throw new CustomError("Position not found", 404);
    }

    const user = await User.findById(userId).session(session);

    if (!user) {
      throw new CustomError("User not found", 404);
    }

    if (position.userId.toString() !== userId.toString()) {
      throw new CustomError("Unauthorized!", 403);
    }

    if (position.status !== "open") {
      throw new CustomError("Position is already closed!", 400);
    }
    if ((position.positionSide || "long") !== "long") {
      throw new CustomError(
        "This operation is only available for long positions!",
        400,
      );
    }

    const userWallet = await Wallet.findById(position.wallet.id).session(
      session,
    );

    if (!userWallet) {
      throw new CustomError("Wallet not found!", 404);
    }

    if (userWallet.isLocked) {
      throw new CustomError(userWallet.lockedMessage, 403);
    }

    const asset = await Asset.findById(position.asset.assetId).session(session);

    if (!asset) {
      throw new CustomError("Asset not found!", 404);
    }

    let currentPrice;

    try {
      currentPrice = validateMarketPrice(asset.priceData?.current);
    } catch {
      throw new CustomError("Invalid asset price!", 400);
    }

    const positionQuantity = Number(position.quantity);
    const principal = Number(position.amountInvested);
    const positionExtra = Number(position.performance?.extra ?? 0);
    const marginDebt = Number(position.marginDebt ?? 0);

    if (
      !Number.isFinite(positionQuantity) ||
      positionQuantity <= 0 ||
      !Number.isFinite(principal) ||
      principal <= 0 ||
      !Number.isFinite(positionExtra) ||
      positionExtra < 0 ||
      !Number.isFinite(marginDebt) ||
      marginDebt < 0
    ) {
      throw new CustomError("Position has invalid accounting values", 400);
    }

    // Load the original buys to support legacy positions without
    // positionCost or averageEntryPrice.
    const trades = await Trade.find({
      _id: { $in: position.tradeIds || [] },
      orderType: "buy",
      status: "open",
    }).session(session);

    if (!trades.length) {
      throw new CustomError("No buy trades found for this position", 404);
    }

    let tradeCostTotal = 0;
    let tradeQuantityTotal = 0;

    for (const trade of trades) {
      const tradeQuantity = Number(trade.execution?.quantity ?? 0);
      const tradePrice = Number(trade.execution?.price ?? 0);
      const storedTradeCost = Number(trade.execution?.positionCost);
      const storedPositionAmount = Number(trade.execution?.positionAmount);
      const tradePrincipal = Number(trade.execution?.amount ?? 0);

      if (!Number.isFinite(tradeQuantity) || tradeQuantity <= 0) {
        continue;
      }

      let entryCost;

      if (Number.isFinite(storedTradeCost) && storedTradeCost > 0) {
        entryCost = storedTradeCost;
      } else if (
        Number.isFinite(storedPositionAmount) &&
        storedPositionAmount > 0
      ) {
        // Legacy buy trades used positionAmount for gross exposure.
        entryCost = storedPositionAmount;
      } else if (Number.isFinite(tradePrice) && tradePrice > 0) {
        entryCost = tradeQuantity * tradePrice;
      } else if (Number.isFinite(tradePrincipal) && tradePrincipal > 0) {
        entryCost = tradePrincipal;
      } else {
        continue;
      }

      tradeCostTotal += entryCost;
      tradeQuantityTotal += tradeQuantity;
    }

    const storedPositionCost = Number(position.positionCost);
    const averageEntryPrice = Number(position.averageEntryPrice);

    let positionCost;

    if (Number.isFinite(storedPositionCost) && storedPositionCost > 0) {
      positionCost = storedPositionCost;
    } else if (Number.isFinite(averageEntryPrice) && averageEntryPrice > 0) {
      positionCost = positionQuantity * averageEntryPrice;
    } else if (tradeQuantityTotal > 0 && tradeCostTotal > 0) {
      // If the position was partially closed historically, scale the
      // original trade cost to the quantity still held.
      positionCost = (tradeCostTotal / tradeQuantityTotal) * positionQuantity;
    } else {
      // Last-resort legacy fallback: assume no market P/L because
      // the historical entry basis is unavailable.
      positionCost = positionQuantity * currentPrice;
    }

    if (!Number.isFinite(positionCost) || positionCost <= 0) {
      throw new CustomError("Unable to determine position entry cost", 400);
    }

    // Current market value excludes the bonus.
    const positionBaseValue = calculateMarketValue(
      positionQuantity,
      currentPrice,
    );

    const totalPositionValue = positionBaseValue + positionExtra;

    if (!Number.isFinite(totalPositionValue) || totalPositionValue <= 0) {
      throw new CustomError("Invalid position market value", 400);
    }

    // The requested close amount is interpreted as current position
    // value including extra. A request >= full value closes everything.
    const isRequestedFullClose = closeAmount >= totalPositionValue * 0.999999;

    const closeRatio = isRequestedFullClose
      ? 1
      : Math.min(1, closeAmount / totalPositionValue);

    const close = calculatePartialClose({
      quantity: positionQuantity,
      principal,
      positionCost,
      marginDebt,
      baseValue: positionBaseValue,
      extra: positionExtra,
      closeRatio,
    });

    const {
      quantityClosed: quantityToClose,
      principalClosed: principalToClose,
      costClosed: costToClose,
      debtClosed: debtToClose,
      marketValueClosed: baseValueToClose,
      extraClosed: extraToClose,
      totalProceeds,
      realizedProfit,
      remainingQuantity,
      remainingPrincipal,
      remainingCost,
      remainingDebt,
      remainingBaseValue,
      remainingExtra,
      isFullClose,
    } = close;

    // Repay the borrowed portion from the gross close proceeds.
    // Bonus is included in proceeds and profit.
    const netWalletCredit = totalProceeds - debtToClose;

    const currentAvailable = Number(userWallet.balance.available ?? 0);

    const currentTotal = Number(userWallet.balance.total ?? 0);

    if (!Number.isFinite(currentAvailable) || !Number.isFinite(currentTotal)) {
      throw new CustomError("Wallet has invalid balances", 400);
    }

    // If market value falls below outstanding debt, net proceeds may
    // be negative. Do not silently turn that debt into a zero-cost
    // close or allow a negative available balance.
    if (currentAvailable + netWalletCredit < 0) {
      throw new CustomError(
        "Insufficient wallet balance to cover the remaining margin debt",
        400,
      );
    }

    const now = new Date();

    // Update each original buy trade proportionally.
    for (const trade of trades) {
      const tradeQuantity = Number(trade.execution?.quantity ?? 0);
      const tradePrincipal = Number(trade.execution?.amount ?? 0);
      const tradeDebt = Number(trade.execution?.marginDebt ?? 0);
      const tradeExtra = Number(trade.extra ?? 0);

      const storedTradeCost = Number(trade.execution?.positionCost);
      const storedPositionAmount = Number(trade.execution?.positionAmount);
      const tradePrice = Number(trade.execution?.price ?? 0);

      let tradePositionCost;

      if (Number.isFinite(storedTradeCost) && storedTradeCost > 0) {
        tradePositionCost = storedTradeCost;
      } else if (
        Number.isFinite(storedPositionAmount) &&
        storedPositionAmount > 0
      ) {
        tradePositionCost = storedPositionAmount;
      } else if (
        Number.isFinite(tradePrice) &&
        tradePrice > 0 &&
        tradeQuantity > 0
      ) {
        tradePositionCost = tradeQuantity * tradePrice;
      } else {
        tradePositionCost = tradePrincipal;
      }

      if (
        !Number.isFinite(tradeQuantity) ||
        tradeQuantity < 0 ||
        !Number.isFinite(tradePrincipal) ||
        tradePrincipal < 0 ||
        !Number.isFinite(tradePositionCost) ||
        tradePositionCost < 0 ||
        !Number.isFinite(tradeDebt) ||
        tradeDebt < 0 ||
        !Number.isFinite(tradeExtra) ||
        tradeExtra < 0
      ) {
        throw new CustomError(
          `Invalid accounting values for trade ${trade._id}`,
          400,
        );
      }

      if (tradeQuantity === 0) {
        continue;
      }

      const tradeBaseValue = calculateMarketValue(tradeQuantity, currentPrice);

      const tradeClose = calculatePartialClose({
        quantity: tradeQuantity,
        principal: tradePrincipal,
        positionCost: tradePositionCost,
        marginDebt: tradeDebt,
        baseValue: tradeBaseValue,
        extra: tradeExtra,
        closeRatio,
      });

      const {
        quantityClosed,
        principalClosed: tradePrincipalClosed,
        costClosed: tradeCostClosed,
        debtClosed: tradeDebtClosed,
        marketValueClosed: tradeBaseProceeds,
        extraClosed: tradeExtraClosed,
        remainingQuantity: tradeRemainingQuantity,
        remainingPrincipal: tradeRemainingPrincipal,
        remainingCost: tradeRemainingCost,
        remainingDebt: tradeRemainingDebt,
        remainingBaseValue: tradeRemainingBaseValue,
        remainingExtra: tradeRemainingExtra,
      } = tradeClose;

      const tradeRealizedProfit = calculateRealizedProfit({
        marketValue: tradeBaseProceeds,
        positionCost: tradeCostClosed,
        extra: tradeExtraClosed,
      });

      if (!trade.performance) {
        trade.performance = {};
      }

      if (isFullClose) {
        trade.status = "closed";
        trade.closedAt = now;

        trade.performance.currentBaseValue = tradeBaseProceeds;
        trade.performance.currentValue = tradeBaseProceeds + tradeExtraClosed;
        trade.performance.totalReturn = tradeRealizedProfit;

        trade.performance.totalReturnPercent = calculateReturnPercent({
          profit: tradeRealizedProfit,
          principal: tradePrincipal,
        });
      } else {
        trade.execution.amount = tradeRemainingPrincipal;
        trade.execution.quantity = tradeRemainingQuantity;

        // Keep positionAmount as the original gross exposure.
        // Store remaining entry cost separately.
        trade.execution.positionCost = tradeRemainingCost;
        trade.execution.marginDebt = tradeRemainingDebt;

        trade.extra = tradeRemainingExtra;

        trade.performance.currentBaseValue = tradeRemainingBaseValue;
        trade.performance.currentValue =
          tradeRemainingBaseValue + tradeRemainingExtra;

        trade.performance.totalReturn =
          tradeRemainingBaseValue - tradeRemainingCost + tradeRemainingExtra;

        trade.performance.totalReturnPercent = calculateReturnPercent({
          profit: trade.performance.totalReturn,
          principal: tradeRemainingPrincipal,
        });

        if (!trade.partialCloses) {
          trade.partialCloses = [];
        }

        trade.partialCloses.push({
          percentClosed: Number((closeRatio * 100).toFixed(4)),
          quantityClosed,
          principalClosed: tradePrincipalClosed,
          positionCostClosed: tradeCostClosed,
          marginDebtClosed: tradeDebtClosed,
          profitLossClosed: tradeRealizedProfit,
          extraClosed: tradeExtraClosed,
          closedAt: now,
          remainingQuantity: tradeRemainingQuantity,
          remainingPrincipal: tradeRemainingPrincipal,
          remainingProfitLoss:
            tradeRemainingBaseValue - tradeRemainingCost + tradeRemainingExtra,
          priceAtClose: currentPrice,
        });
      }

      await trade.save({ session });
    }

    // Update the position exactly once.
    if (isFullClose) {
      position.status = "closed";
      position.closedAt = now;

      position.quantity = 0;
      position.amountInvested = 0;
      position.positionCost = 0;
      position.marginDebt = 0;
      position.averageEntryPrice = 0;

      if (!position.performance) {
        position.performance = {};
      }

      position.performance.currentBaseValue = 0;
      position.performance.currentValue = 0;
      position.performance.extra = 0;
      position.performance.totalReturn = realizedProfit;

      position.performance.totalReturnPercent =
        principal > 0 ? (realizedProfit / principal) * 100 : 0;
    } else {
      position.quantity = remainingQuantity;
      position.amountInvested = remainingPrincipal;
      position.positionCost = remainingCost;
      position.marginDebt = remainingDebt;

      position.averageEntryPrice =
        remainingQuantity > 0 ? remainingCost / remainingQuantity : 0;

      if (!position.performance) {
        position.performance = {};
      }

      position.performance.currentBaseValue = remainingBaseValue;
      position.performance.currentValue = remainingBaseValue + remainingExtra;
      position.performance.extra = remainingExtra;

      position.performance.totalReturn =
        remainingBaseValue - remainingCost + remainingExtra;

      position.performance.totalReturnPercent =
        remainingPrincipal > 0
          ? (position.performance.totalReturn / remainingPrincipal) * 100
          : 0;
    }

    if (!position.partialCloses) {
      position.partialCloses = [];
    }

    position.partialCloses.push({
      percentClosed: Number((closeRatio * 100).toFixed(4)),
      quantityClosed: quantityToClose,
      principalClosed: principalToClose,
      positionCostClosed: costToClose,
      marginDebtClosed: debtToClose,
      marketValueClosed: baseValueToClose,
      extraClosed: extraToClose,

      // Gross proceeds and wallet credit are different when leveraged.
      proceeds: totalProceeds,
      marginDebtRepaid: debtToClose,
      netWalletCredit,

      marketProfitClosed: baseValueToClose - costToClose,
      profitLossClosed: realizedProfit,

      closedAt: now,
      remainingQuantity,
      remainingPrincipal,
      remainingPositionCost: remainingCost,
      remainingMarginDebt: remainingDebt,
      remainingExtra,

      remainingProfitLoss: isFullClose
        ? 0
        : remainingBaseValue - remainingCost + remainingExtra,

      priceAtClose: currentPrice,
    });

    if (!position.history) {
      position.history = [];
    }

    position.history.push({
      action: isFullClose ? "close" : "remove",
      quantity: quantityToClose,
      amount: principalToClose,
      positionAmount: baseValueToClose,
      marginDebt: debtToClose,
      price: currentPrice,
      extra: extraToClose,
      profitLoss: realizedProfit,
      timestamp: now,
    });

    await position.save({ session });

    // Credit only net proceeds after repaying the closed portion's debt.
    userWallet.balance.available = currentAvailable + netWalletCredit;

    // Retain your existing convention: balance.total tracks realized P/L.
    userWallet.balance.total = currentTotal + realizedProfit;

    await userWallet.save({ session });

    const sellTradeRecord = {
      userId,
      asset: position.asset,
      planId: position.planId,
      assetType: position.asset.type,
      orderType: "sell",
      positionSide: "long",
      wallet: position.wallet,

      execution: {
        price: currentPrice,
        quantity: quantityToClose,
        amount: principalToClose,
        positionAmount: baseValueToClose,
        positionCost: costToClose,
        marginDebt: debtToClose,
        leverage: 1,
        type: "position_close",
      },

      targets: {
        takeProfit: null,
        stopLoss: null,
        entryPoint: averageEntryPrice > 0 ? averageEntryPrice : currentPrice,
        exitPoint: currentPrice,
      },

      performance: {
        currentBaseValue: baseValueToClose,
        currentValue: totalProceeds,
        totalReturn: realizedProfit,

        totalReturnPercent: calculateReturnPercent({
          profit: realizedProfit,
          principal: principalToClose,
        }),

        todayReturn: 0,
        todayReturnPercent: 0,
        currentPrice,
      },

      status: "closed",
      closedAt: now,
      closeReason: "user_sell",
      extra: extraToClose,
      fullname: position.fullname,
    };

    const [sellTrade] = await Trade.create([sellTradeRecord], {
      session,
    });

    await portfolioService.createPortfolioSnapshot(
      position.userId,
      "trade_sell",
      {
        tradeId: sellTrade._id,
        assetSymbol: position.asset.symbol,
      },
      session,
    );

    await walletSnapshotService.createWalletSnapshot(
      position.wallet.id,
      "trade_sell",
      {
        tradeId: sellTrade._id,
        assetSymbol: position.asset.symbol,
      },
      session,
    );

    await session.commitTransaction();

    return {
      success: true,
      sellTrade,
      user,
    };
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    console.error(error);

    if (error instanceof CustomError) {
      throw error;
    }

    throw new CustomError(
      error.message || "Failed to sell position",
      error.statusCode || 500,
    );
  } finally {
    await session.endSession();
  }
}

const closeTrade = async ({ userId, tradeId }) => {
  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    if (
      !mongoose.Types.ObjectId.isValid(userId) ||
      !mongoose.Types.ObjectId.isValid(tradeId)
    ) {
      throw new CustomError("Invalid user or trade ID.", 400);
    }

    validateTradeIdentifiers({ userId, tradeId });

    const user = await User.findById(userId)
      .session(session)
      .select("personalInfo contactInfo");

    const trade = await Trade.findById(tradeId).session(session);

    if (!trade) {
      throw new CustomError("Trade not found.", 404);
    }

    if (trade.orderType !== "buy") {
      throw new CustomError("Only buy trades can be closed.", 400);
    }

    if ((trade.positionSide || "long") !== "long") {
      throw new CustomError(
        "This operation is only available for long trades.",
        400,
      );
    }

    if (trade.status !== "open") {
      throw new CustomError("This trade is already closed.", 400);
    }

    const position = await Position.findOne({
      userId,
      tradeIds: trade._id,
    }).session(session);

    if (!position) {
      throw new CustomError("Parent position not found.", 404);
    }
    if ((position.positionSide || "long") !== "long") {
      throw new CustomError(
        "This operation is only available for long positions.",
        400,
      );
    }

    if (position.status !== "open") {
      throw new CustomError("Parent position is not open.", 400);
    }

    // 4. Find the asset and its current market price.
    const asset = await Asset.findById(trade.asset.assetId).session(session);

    if (!asset) {
      throw new CustomError("Asset not found.", 404);
    }

    let currentPrice;

    try {
      currentPrice = validateMarketPrice(asset.priceData.current);
    } catch {
      throw new CustomError("Invalid market price to close trade.", 400);
    }

    const quantity = requireFiniteNumber(
      trade.execution?.quantity,
      "Trade quantity",
    );

    const principal = requireFiniteNumber(
      trade.execution?.amount,
      "Trade principal",
    );

    const positionCost = requireFiniteNumber(
      trade.execution?.positionAmount ??
        trade.execution?.positionCost ??
        principal,
      "Trade position cost",
    );

    const marginDebt = requireFiniteNumber(
      trade.execution?.marginDebt ?? 0,
      "Trade margin debt",
    );

    const extra = requireFiniteNumber(trade.extra ?? 0, "Trade extra");

    if (
      quantity <= 0 ||
      principal < 0 ||
      positionCost < 0 ||
      marginDebt < 0 ||
      extra < 0
    ) {
      throw new CustomError("Invalid trade accounting values.", 400);
    }

    const baseValue = calculateMarketValue(quantity, currentPrice);

    const closing = calculatePartialClose({
      quantity,
      principal,
      positionCost,
      marginDebt,
      baseValue,
      extra,
      closeRatio: 1,
    });

    const proceeds = requireFiniteNumber(
      closing.totalProceeds,
      "Close proceeds",
    );

    const realizedProfit = requireFiniteNumber(
      closing.realizedProfit,
      "Realized profit",
    );

    if (proceeds < 0) {
      throw new CustomError("Invalid trade proceeds.", 400);
    }

    const wallet = await Wallet.findOne({
      userId,
      name: position.wallet.name,
    }).session(session);

    if (!wallet) {
      throw new CustomError("Wallet not found.", 404);
    }

    if (wallet.isLocked) {
      throw new CustomError(wallet.lockedMessage, 403);
    }

    const availableBalance = requireFiniteNumber(
      wallet.balance.available,
      "Wallet available balance",
    );

    const totalBalance = requireFiniteNumber(
      wallet.balance.total,
      "Wallet total balance",
    );

    trade.status = "closed";
    trade.closedAt = new Date();

    trade.performance = {
      ...(trade.performance?.toObject?.() ?? trade.performance ?? {}),
      currentPrice,
      currentBaseValue: baseValue,
      currentValue: proceeds,
      totalReturn: realizedProfit,
      totalReturnPercent:
        principal > 0 ? (realizedProfit / principal) * 100 : 0,
    };

    trade.markModified("performance");

    await trade.save({ session });

    const [sellTrade] = await Trade.create(
      [
        {
          userId,
          asset: trade.asset,
          wallet: trade.wallet,
          positionId: position._id,
          orderType: "sell",
          positionSide: "long",
          status: "closed",
          closedAt: new Date(),

          execution: {
            price: currentPrice,
            quantity,
            amount: principal,
            positionAmount: positionCost,
            positionCost,
            marginDebt,
            leverage: trade.execution?.leverage ?? 1,
            type: trade.execution?.type,
            closeRatio: 1,
            proceeds,
          },

          extra,
          performance: {
            currentPrice,
            currentBaseValue: baseValue,
            currentValue: proceeds,
            totalReturn: realizedProfit,
            totalReturnPercent:
              principal > 0 ? (realizedProfit / principal) * 100 : 0,
          },
          fullname: trade.fullname,
          assetType: trade.assetType,
          tradeIds: [trade._id],
        },
      ],
      { session },
    );

    const debtRepaid = closing.debtClosed;

    const netWalletCredit = proceeds - debtRepaid;

    if (availableBalance + netWalletCredit < 0) {
      throw new CustomError(
        "Insufficient wallet balance to cover the remaining margin debt",
        400,
      );
    }

    // 10. Credit proceeds exactly once.
    wallet.balance.available = availableBalance + netWalletCredit;
    wallet.balance.total = totalBalance + realizedProfit;

    await wallet.save({ session });

    const remainingTrades = await Trade.find({
      _id: { $in: position.tradeIds },
      userId,
      orderType: "buy",
      status: "open",
      $or: [
        { positionSide: "long" },
        { positionSide: { $exists: false } },
        { positionSide: null },
      ],
    }).session(session);

    const totals = calculatePositionTotals(remainingTrades);

    const noExposure = hasNoRemainingExposure(totals);

    if (noExposure) {
      position.status = "closed";
      position.closedAt = new Date();

      // Preserve the trade history but clear the aggregate exposure.
      position.quantity = 0;
      position.amountInvested = 0;
      position.positionCost = 0;
      position.marginDebt = 0;
      position.extra = 0;
      position.currentValue = 0;
      position.totalReturn = 0;
      position.totalReturnPercent = 0;
    } else {
      position.status = "open";
      position.quantity = totals.quantity;
      position.amountInvested = totals.principal;
      position.positionCost = totals.positionCost;
      position.marginDebt = totals.marginDebt;
      position.extra = totals.extra;
      position.currentValue = totals.currentValue;
      position.totalReturn = totals.totalReturn;
      position.totalReturnPercent = totals.totalReturnPercent;
    }

    await position.save({ session });

    // 12. Commit all database changes.
    await session.commitTransaction();

    return {
      success: true,
      message: "Trade closed successfully.",
      trade: sellTrade,
      user: user,
    };
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    console.error("closeTrade error:", error);

    if (error instanceof CustomError) {
      throw error;
    }

    throw new CustomError(error.message || "Failed to close trade.", 500);
  } finally {
    await session.endSession();
  }
};

async function closeShortPosition({ userId, positionId, amount }) {
  if (!userId) {
    throw new CustomError("Bad credentials!", 400);
  }

  if (!positionId || amount == null) {
    throw new CustomError(
      "Bad request! positionId and amount are required",
      400,
    );
  }

  let closeAmount;

  try {
    closeAmount = requireFiniteNumber(amount, "Close amount");
  } catch {
    throw new CustomError("Invalid amount!", 400);
  }

  if (closeAmount <= 0) {
    throw new CustomError("Invalid amount! Must be a positive number", 400);
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const position = await Position.findById(positionId).session(session);

    if (!position) {
      throw new CustomError("Position not found", 404);
    }

    const user = await User.findById(userId).session(session);

    if (!user) {
      throw new CustomError("User not found", 404);
    }

    if (String(position.userId) !== String(userId)) {
      throw new CustomError("Unauthorized!", 403);
    }

    if (position.status !== "open") {
      throw new CustomError("Position is already closed!", 400);
    }

    if (position.positionSide !== "short") {
      throw new CustomError(
        "This operation is only available for short positions!",
        400,
      );
    }

    const userWallet = await Wallet.findById(position.wallet.id).session(
      session,
    );

    if (!userWallet) {
      throw new CustomError("Wallet not found!", 404);
    }

    if (String(userWallet.userId) !== String(userId)) {
      throw new CustomError("Wallet does not belong to this user!", 403);
    }

    if (userWallet.isLocked) {
      throw new CustomError(userWallet.lockedMessage, 403);
    }

    const asset = await Asset.findById(position.asset.assetId).session(session);

    if (!asset) {
      throw new CustomError("Asset not found!", 404);
    }

    let currentPrice;

    try {
      currentPrice = validateMarketPrice(asset.priceData?.current);
    } catch {
      throw new CustomError("Invalid asset price!", 400);
    }

    const positionQuantity = Number(position.quantity);
    const principal = Number(position.amountInvested);
    const positionExtra = Number(position.performance?.extra ?? 0);
    const marginDebt = Number(position.marginDebt ?? 0);

    if (
      !Number.isFinite(positionQuantity) ||
      positionQuantity <= 0 ||
      !Number.isFinite(principal) ||
      principal <= 0 ||
      !Number.isFinite(positionExtra) ||
      positionExtra < 0 ||
      !Number.isFinite(marginDebt) ||
      marginDebt < 0
    ) {
      throw new CustomError("Position has invalid accounting values", 400);
    }

    // Only load open short sell trades belonging to this position.
    const trades = await Trade.find({
      _id: { $in: position.tradeIds || [] },
      orderType: "sell",
      positionSide: "short",
      status: "open",
    }).session(session);

    if (!trades.length) {
      throw new CustomError(
        "No open short trades found for this position",
        404,
      );
    }

    // Reconstruct position cost when dealing with legacy positions.
    let tradeCostTotal = 0;
    let tradeQuantityTotal = 0;

    for (const trade of trades) {
      const quantity = Number(trade.execution?.quantity ?? 0);
      const storedCost = Number(trade.execution?.positionCost);
      const storedPositionAmount = Number(trade.execution?.positionAmount);
      const tradePrice = Number(trade.execution?.price ?? 0);
      const tradePrincipal = Number(trade.execution?.amount ?? 0);

      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new CustomError(
          `Invalid quantity for short trade ${trade._id}`,
          400,
        );
      }

      let entryCost;

      if (Number.isFinite(storedCost) && storedCost > 0) {
        entryCost = storedCost;
      } else if (
        Number.isFinite(storedPositionAmount) &&
        storedPositionAmount > 0
      ) {
        entryCost = storedPositionAmount;
      } else if (Number.isFinite(tradePrice) && tradePrice > 0) {
        entryCost = quantity * tradePrice;
      } else if (Number.isFinite(tradePrincipal) && tradePrincipal > 0) {
        entryCost = tradePrincipal;
      } else {
        throw new CustomError(
          `Unable to determine entry cost for short trade ${trade._id}`,
          400,
        );
      }

      tradeCostTotal += entryCost;
      tradeQuantityTotal += quantity;
    }

    const storedPositionCost = Number(position.positionCost);
    const averageEntryPrice = Number(position.averageEntryPrice);

    let positionCost;

    if (Number.isFinite(storedPositionCost) && storedPositionCost > 0) {
      positionCost = storedPositionCost;
    } else if (Number.isFinite(averageEntryPrice) && averageEntryPrice > 0) {
      positionCost = positionQuantity * averageEntryPrice;
    } else if (tradeQuantityTotal > 0 && tradeCostTotal > 0) {
      positionCost = (tradeCostTotal / tradeQuantityTotal) * positionQuantity;
    } else {
      throw new CustomError(
        "Unable to determine short position entry cost",
        400,
      );
    }

    if (!Number.isFinite(positionCost) || positionCost <= 0) {
      throw new CustomError("Invalid short position entry cost", 400);
    }

    // Current cost to cover the short position.
    const positionBaseValue = calculateMarketValue(
      positionQuantity,
      currentPrice,
    );

    const totalPositionValue = positionBaseValue + positionExtra;

    if (!Number.isFinite(totalPositionValue) || totalPositionValue <= 0) {
      throw new CustomError("Invalid short position market value", 400);
    }

    // Requested close amount is based on current position value.
    const isRequestedFullClose = closeAmount >= totalPositionValue * 0.999999;

    const closeRatio = isRequestedFullClose
      ? 1
      : Math.min(1, closeAmount / totalPositionValue);

    const isFullClose = closeRatio >= 1 - 1e-8;
    const remainingRatio = isFullClose ? 0 : 1 - closeRatio;

    // Position-level proportional allocation.
    const quantityToClose = isFullClose
      ? positionQuantity
      : positionQuantity * closeRatio;

    const principalToClose = isFullClose ? principal : principal * closeRatio;

    const costToClose = isFullClose ? positionCost : positionCost * closeRatio;

    const debtToClose = isFullClose ? marginDebt : marginDebt * closeRatio;

    const baseValueToClose = isFullClose
      ? positionBaseValue
      : positionBaseValue * closeRatio;

    const extraToClose = isFullClose
      ? positionExtra
      : positionExtra * closeRatio;

    const remainingQuantity = isFullClose
      ? 0
      : positionQuantity * remainingRatio;

    const remainingPrincipal = isFullClose ? 0 : principal * remainingRatio;

    const remainingCost = isFullClose ? 0 : positionCost * remainingRatio;

    const remainingDebt = isFullClose ? 0 : marginDebt * remainingRatio;

    const remainingBaseValue = isFullClose
      ? 0
      : positionBaseValue - baseValueToClose;

    const remainingExtra = isFullClose ? 0 : positionExtra - extraToClose;

    // Short P/L: entry cost minus current cost to cover.
    const realizedMarketProfit = costToClose - baseValueToClose;

    const realizedProfit = realizedMarketProfit + extraToClose;

    // Short settlement convention:
    // Return the released principal plus realized P/L.
    // Do not subtract margin debt again here.
    const cashReturned = principalToClose + realizedProfit;

    const currentAvailable = Number(userWallet.balance.available ?? 0);

    const currentTotal = Number(userWallet.balance.total ?? 0);

    if (!Number.isFinite(currentAvailable) || !Number.isFinite(currentTotal)) {
      throw new CustomError("Wallet has invalid balances", 400);
    }

    if (currentAvailable + cashReturned < 0) {
      throw new CustomError(
        "Insufficient wallet balance to cover the short position loss",
        400,
      );
    }

    const now = new Date();

    // Update every constituent short trade proportionally.
    for (const trade of trades) {
      const tradeQuantity = Number(trade.execution?.quantity ?? 0);

      const tradePrincipal = Number(trade.execution?.amount ?? 0);

      const tradeDebt = Number(trade.execution?.marginDebt ?? 0);

      const tradeExtra = Number(trade.extra ?? 0);

      const storedTradeCost = Number(trade.execution?.positionCost);

      const storedPositionAmount = Number(trade.execution?.positionAmount);

      const tradePrice = Number(trade.execution?.price ?? 0);

      let tradePositionCost;

      if (Number.isFinite(storedTradeCost) && storedTradeCost > 0) {
        tradePositionCost = storedTradeCost;
      } else if (
        Number.isFinite(storedPositionAmount) &&
        storedPositionAmount > 0
      ) {
        tradePositionCost = storedPositionAmount;
      } else if (Number.isFinite(tradePrice) && tradePrice > 0) {
        tradePositionCost = tradeQuantity * tradePrice;
      } else {
        tradePositionCost = tradePrincipal;
      }

      if (
        !Number.isFinite(tradeQuantity) ||
        tradeQuantity <= 0 ||
        !Number.isFinite(tradePrincipal) ||
        tradePrincipal < 0 ||
        !Number.isFinite(tradePositionCost) ||
        tradePositionCost <= 0 ||
        !Number.isFinite(tradeDebt) ||
        tradeDebt < 0 ||
        !Number.isFinite(tradeExtra) ||
        tradeExtra < 0
      ) {
        throw new CustomError(
          `Invalid accounting values for short trade ${trade._id}`,
          400,
        );
      }

      const tradeBaseValue = calculateMarketValue(tradeQuantity, currentPrice);

      const tradeQuantityClosed = isFullClose
        ? tradeQuantity
        : tradeQuantity * closeRatio;

      const tradePrincipalClosed = isFullClose
        ? tradePrincipal
        : tradePrincipal * closeRatio;

      const tradeCostClosed = isFullClose
        ? tradePositionCost
        : tradePositionCost * closeRatio;

      const tradeDebtClosed = isFullClose ? tradeDebt : tradeDebt * closeRatio;

      const tradeBaseValueClosed = isFullClose
        ? tradeBaseValue
        : tradeBaseValue * closeRatio;

      const tradeExtraClosed = isFullClose
        ? tradeExtra
        : tradeExtra * closeRatio;

      const tradeRemainingQuantity = isFullClose
        ? 0
        : tradeQuantity - tradeQuantityClosed;

      const tradeRemainingPrincipal = isFullClose
        ? 0
        : tradePrincipal - tradePrincipalClosed;

      const tradeRemainingCost = isFullClose
        ? 0
        : tradePositionCost - tradeCostClosed;

      const tradeRemainingDebt = isFullClose ? 0 : tradeDebt - tradeDebtClosed;

      const tradeRemainingBaseValue = isFullClose
        ? 0
        : tradeBaseValue - tradeBaseValueClosed;

      const tradeRemainingExtra = isFullClose
        ? 0
        : tradeExtra - tradeExtraClosed;

      const tradeRealizedProfit =
        tradeCostClosed - tradeBaseValueClosed + tradeExtraClosed;

      if (!trade.performance) {
        trade.performance = {};
      }

      if (isFullClose) {
        trade.status = "closed";
        trade.closedAt = now;

        trade.performance.currentBaseValue = tradeBaseValueClosed;

        trade.performance.currentValue =
          tradeBaseValueClosed + tradeExtraClosed;

        trade.performance.totalReturn = tradeRealizedProfit;

        trade.performance.totalReturnPercent = calculateReturnPercent({
          profit: tradeRealizedProfit,
          principal: tradePrincipal,
        });
      } else {
        trade.execution.amount = tradeRemainingPrincipal;
        trade.execution.quantity = tradeRemainingQuantity;

        // Preserve original positionAmount.
        trade.execution.positionCost = tradeRemainingCost;
        trade.execution.marginDebt = tradeRemainingDebt;

        trade.extra = tradeRemainingExtra;

        trade.performance.currentBaseValue = tradeRemainingBaseValue;

        trade.performance.currentValue =
          tradeRemainingBaseValue + tradeRemainingExtra;

        trade.performance.totalReturn =
          tradeRemainingCost - tradeRemainingBaseValue + tradeRemainingExtra;

        trade.performance.totalReturnPercent = calculateReturnPercent({
          profit: trade.performance.totalReturn,
          principal: tradeRemainingPrincipal,
        });

        trade.performance.currentPrice = currentPrice;

        if (!trade.partialCloses) {
          trade.partialCloses = [];
        }

        trade.partialCloses.push({
          percentClosed: Number((closeRatio * 100).toFixed(4)),
          quantityClosed: tradeQuantityClosed,
          principalClosed: tradePrincipalClosed,
          positionCostClosed: tradeCostClosed,
          marginDebtClosed: tradeDebtClosed,
          marketValueClosed: tradeBaseValueClosed,
          extraClosed: tradeExtraClosed,
          profitLossClosed: tradeRealizedProfit,
          closedAt: now,
          remainingQuantity: tradeRemainingQuantity,
          remainingPrincipal: tradeRemainingPrincipal,
          remainingProfitLoss:
            tradeRemainingCost - tradeRemainingBaseValue + tradeRemainingExtra,
          priceAtClose: currentPrice,
        });
      }

      await trade.save({ session });
    }

    // Update the parent position exactly once.
    if (isFullClose) {
      position.status = "closed";
      position.closedAt = now;

      position.quantity = 0;
      position.amountInvested = 0;
      position.positionCost = 0;
      position.marginDebt = 0;
      position.averageEntryPrice = 0;

      if (!position.performance) {
        position.performance = {};
      }

      position.performance.currentBaseValue = 0;
      position.performance.currentValue = 0;
      position.performance.extra = 0;
      position.performance.totalReturn = realizedProfit;

      position.performance.totalReturnPercent = calculateReturnPercent({
        profit: realizedProfit,
        principal,
      });
    } else {
      position.quantity = remainingQuantity;
      position.amountInvested = remainingPrincipal;
      position.positionCost = remainingCost;
      position.marginDebt = remainingDebt;

      position.averageEntryPrice =
        remainingQuantity > 0 ? remainingCost / remainingQuantity : 0;

      if (!position.performance) {
        position.performance = {};
      }

      position.performance.currentBaseValue = remainingBaseValue;

      position.performance.currentValue = remainingBaseValue + remainingExtra;

      position.performance.extra = remainingExtra;

      // Short-side remaining P/L.
      position.performance.totalReturn =
        remainingCost - remainingBaseValue + remainingExtra;

      position.performance.totalReturnPercent = calculateReturnPercent({
        profit: position.performance.totalReturn,
        principal: remainingPrincipal,
      });
    }

    if (!position.partialCloses) {
      position.partialCloses = [];
    }

    position.partialCloses.push({
      percentClosed: Number((closeRatio * 100).toFixed(4)),
      quantityClosed: quantityToClose,
      principalClosed: principalToClose,
      positionCostClosed: costToClose,
      marginDebtClosed: debtToClose,
      marketValueClosed: baseValueToClose,
      extraClosed: extraToClose,

      proceeds: cashReturned,
      marginDebtRepaid: 0,
      netWalletCredit: cashReturned,

      marketProfitClosed: realizedMarketProfit,
      profitLossClosed: realizedProfit,

      closedAt: now,
      remainingQuantity,
      remainingPrincipal,
      remainingPositionCost: remainingCost,
      remainingMarginDebt: remainingDebt,
      remainingExtra,

      remainingProfitLoss: isFullClose
        ? 0
        : remainingCost - remainingBaseValue + remainingExtra,

      priceAtClose: currentPrice,
    });

    if (!position.history) {
      position.history = [];
    }

    position.history.push({
      action: isFullClose ? "close" : "remove",
      quantity: quantityToClose,
      amount: principalToClose,
      positionAmount: baseValueToClose,
      marginDebt: debtToClose,
      price: currentPrice,
      extra: extraToClose,
      timestamp: now,
    });

    await position.save({ session });

    // Wallet settlement.
    userWallet.balance.available = currentAvailable + cashReturned;

    userWallet.balance.total = currentTotal + realizedProfit;

    await userWallet.save({ session });

    // Create one aggregate buy-to-cover trade.
    const closingTradeRecord = {
      userId,
      asset: position.asset,
      planId: position.planId,
      assetType: position.asset.type,

      orderType: "buy",
      positionSide: "short",
      wallet: position.wallet,

      execution: {
        price: currentPrice,
        quantity: quantityToClose,
        amount: principalToClose,
        positionAmount: baseValueToClose,
        positionCost: costToClose,
        marginDebt: debtToClose,
        leverage: 1,
        type: "position_close",
      },

      targets: {
        takeProfit: null,
        stopLoss: null,
        entryPoint: averageEntryPrice > 0 ? averageEntryPrice : currentPrice,
        exitPoint: currentPrice,
      },

      performance: {
        currentBaseValue: baseValueToClose,
        currentValue: baseValueToClose + extraToClose,
        totalReturn: realizedProfit,

        totalReturnPercent: calculateReturnPercent({
          profit: realizedProfit,
          principal: principalToClose,
        }),

        todayReturn: 0,
        todayReturnPercent: 0,
        currentPrice,
      },

      status: "closed",
      closedAt: now,
      closeReason: "user_buy_to_cover",
      extra: extraToClose,
      fullname: position.fullname,
    };

    const [closingTrade] = await Trade.create([closingTradeRecord], {
      session,
    });

    await portfolioService.createPortfolioSnapshot(
      position.userId,
      "trade_short_close",
      {
        tradeId: closingTrade._id,
        assetSymbol: position.asset.symbol,
      },
      session,
    );

    await walletSnapshotService.createWalletSnapshot(
      position.wallet.id,
      "trade_short_close",
      {
        tradeId: closingTrade._id,
        assetSymbol: position.asset.symbol,
      },
      session,
    );

    await session.commitTransaction();

    return {
      success: true,

      // Keep sellTrade for compatibility with your existing controller.
      sellTrade: closingTrade,
      closingTrade,
      user,
    };
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    console.error("closeShortPosition error:", error);

    if (error instanceof CustomError) {
      throw error;
    }

    throw new CustomError(
      error.message || "Failed to close short position",
      error.statusCode || 500,
    );
  } finally {
    await session.endSession();
  }
}

async function fetchUserTrades(userId, queryData) {
  const { page = 1, limit = 15, sortBy, status } = queryData;

  if (!userId) throw new CustomError("User ID is required", 400);
  if (status && !["open", "closed"].includes(status)) {
    throw new CustomError("Invalid status. Use 'open' or 'closed'.", {
      statusCode: 422,
    });
  }

  try {
    const filter = { userId };

    const sort = {};
    if (sortBy === "createdAt") sort.createdAt = -1;
    if (sortBy === "status") sort.status = 1;

    const filteredTrades = await Trade.find(filter).sort(sort);

    const totalResultCount = await Trade.countDocuments(filter);
    const totalPageCount = Math.ceil(totalResultCount / limit);

    return {
      filteredTrades,
      totalResultCount,
      totalPageCount,
      currentPage: page,
    };
  } catch (error) {
    if (error instanceof CustomError) throw error;
    throw new CustomError(error.message, error.statusCode);
  }
}

async function getTradedata(userId) {
  try {
    const trades = await Trade.find({ userId });

    const buyTrades = trades.filter((trade) => trade.orderType === "buy");
    const sellTrades = trades.filter((trade) => trade.orderType === "sell");

    const today = new Date();
    const startOfToday = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate(),
    ).getTime();

    const todayBuys = trades.filter(
      (trade) => trade.createdAt >= startOfToday && trade.orderType === "buy",
    );
    const todaySells = trades.filter(
      (trade) => trade.createdAt >= startOfToday && trade.orderType === "sell",
    );

    const totalBuys = buyTrades.reduce((sum, trade) => {
      return sum + trade.execution.amount;
    }, 0);

    const totalSells = sellTrades.reduce((sum, trade) => {
      return sum + trade.execution.amount;
    }, 0);

    const totalBuysToday = todayBuys.reduce((sum, trade) => {
      return sum + trade.execution.amount;
    }, 0);

    const totalSellsToday = todaySells.reduce((sum, trade) => {
      return sum + trade.execution.amount;
    }, 0);

    const tradeInsight = {
      totalBuys,
      totalSells,
      totalBuysToday,
      totalSellsToday,
    };

    return tradeInsight;
  } catch (error) {
    if (error instanceof CustomError) throw error;
    throw new CustomError(error.message, error.statusCode);
  }
}

async function searchUserTrades(queryData) {
  const { query } = queryData;
  if (!query || query.length < 2) {
    throw new CustomError("Invalid search term!", 400);
  }
  try {
    const trades = await Trade.find({
      $or: [
        { "asset.name": { $regex: query, $options: "i" } },
        { "asset.symbol": { $regex: query, $options: "i" } },
      ],
    }).lean();
    return trades;
  } catch (error) {
    throw new CustomError(error.message, 500);
  }
}

module.exports = {
  buyAsset,
  sellAsset,
  fetchUserTrades,
  getTradedata,
  searchUserTrades,
  closeTrade,
  openShortAsset,
  closeShortPosition,
};
