const { default: mongoose } = require("mongoose");
const Position = require("../../models/Position");
const { CustomError } = require("../../utils/utils");
const portfolioService = require("../user/portfolioService");
const Wallet = require("../../models/Wallet");
const Asset = require("../../models/Asset");
const Trade = require("../../models/Trade");

const User = require("../../models/User");
const walletSnapshotService = require("../user/walletSnapshotService");

const {
  calculateMarketValue,
  calculatePartialClose,
  calculateRealizedProfit,
  calculateReturnPercent,
  hasNoRemainingExposure,
} = require("../../utils/trading/positionCalculation");
const {
  validateMarketPrice,
  requireFiniteNumber,
} = require("../../utils/trading/tradeValidation");
const positionExtraService = require("../trading/positions/positionExtraService");
const positionCloseAccountingService = require("../trading/positions/positionCloseAccountingService");

class ManagePositionService {
  async fetchAllPositions(queryData) {
    const { sortBy } = queryData;

    const sort = {};

    if (sortBy) {
      sort.createdAt = -1;
    }

    const positions = await Position.find().sort(sort).lean();
    return positions;
  }

  async fetchPositionInfo(positionId) {
    if (!positionId) throw new CustomError("Position ID required!", 400);

    const position = await Position.findById(positionId);
    if (!position) throw new CustomError("Position not found!", 404);
    return position;
  }

  async exitPosition({ positionId }) {
    const session = await mongoose.startSession();

    try {
      session.startTransaction();

      if (!mongoose.Types.ObjectId.isValid(positionId)) {
        throw new CustomError("Invalid position ID.", 400);
      }

      const position = await Position.findById(positionId).session(session);

      if (!position) {
        throw new CustomError("Position not found.", 404);
      }

      if (position.status !== "open") {
        throw new CustomError("Position is not open.", 400);
      }

      const positionSide = position.positionSide || "long";
      const isShort = positionSide === "short";
      const tradeOrderType = isShort ? "sell" : "buy";

      const asset = await Asset.findById(position.asset.assetId).session(
        session,
      );

      if (!asset) {
        throw new CustomError("Asset not found.", 404);
      }

      const currentPrice = validateMarketPrice(asset.priceData?.current);

      // Include legacy long trades without an explicit positionSide.
      const sideQuery = isShort
        ? { positionSide: "short" }
        : {
            $or: [
              { positionSide: "long" },
              { positionSide: { $exists: false } },
              { positionSide: null },
            ],
          };

      const openTrades = await Trade.find({
        _id: { $in: position.tradeIds || [] },
        userId: position.userId,
        "asset.assetId": position.asset.assetId,
        "wallet.id": position.wallet.id,
        orderType: tradeOrderType,
        status: "open",
        ...sideQuery,
      }).session(session);

      if (!openTrades.length) {
        throw new CustomError(
          "Position has no matching open trades. Reconcile its trade history before liquidation.",
          409,
        );
      }

      const wallet = await Wallet.findById(position.wallet.id).session(session);

      if (!wallet || String(wallet.userId) !== String(position.userId)) {
        throw new CustomError("Position wallet not found for this user.", 404);
      }

      wallet.balance = wallet.balance || {};

      const currentAvailable = requireFiniteNumber(
        wallet.balance.available,
        "Wallet available balance",
      );

      const currentTotal = requireFiniteNumber(
        wallet.balance.total,
        "Wallet total balance",
      );

      const currentWalletDebt = requireFiniteNumber(
        wallet.marginDebt ?? 0,
        "Wallet margin debt",
      );

      let quantityClosed = 0;
      let principalClosed = 0;
      let positionCostClosed = 0;
      let marginDebtRepaid = 0;
      let baseValueClosed = 0;
      let extraClosed = 0;
      let settledCash = 0;
      let realizedProfit = 0;

      const closedAt = new Date();

      // Close each individual trade using its own accounting values.
      for (const trade of openTrades) {
        const quantity = requireFiniteNumber(
          trade.execution?.quantity,
          "Trade quantity",
        );

        const principal = requireFiniteNumber(
          trade.execution?.amount,
          "Trade principal",
        );

        const entryCost = requireFiniteNumber(
          trade.execution?.positionCost ??
            trade.execution?.positionAmount ??
            trade.execution?.amount,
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
          entryCost < 0 ||
          marginDebt < 0 ||
          extra < 0
        ) {
          throw new CustomError(
            `Invalid accounting values for trade ${trade._id}`,
            400,
          );
        }

        const currentBaseValue = calculateMarketValue(quantity, currentPrice);

        const marketProfit = isShort
          ? entryCost - currentBaseValue
          : currentBaseValue - entryCost;

        const tradeProfit = Number((marketProfit + extra).toFixed(4));

        // Short opening debited principal only.
        // Long closing returns market value less margin debt.
        const tradeCashReturned = Number(
          (isShort
            ? principal + tradeProfit
            : currentBaseValue + extra - marginDebt
          ).toFixed(4),
        );

        if (
          !Number.isFinite(tradeProfit) ||
          !Number.isFinite(tradeCashReturned)
        ) {
          throw new CustomError(
            `Invalid closing calculation for trade ${trade._id}`,
            400,
          );
        }

        const totalReturnPercent =
          principal > 0
            ? Number(((tradeProfit / principal) * 100).toFixed(4))
            : 0;

        positionCloseAccountingService.applyFullTradeClose({
          trade,
          currentPrice,
          tradeBaseValue: currentBaseValue,
          tradeExtra: extra,
          tradeProfit,
          totalReturnPercent,
          closedAt,
        });

        await trade.save({ session });

        quantityClosed += quantity;
        principalClosed += principal;
        positionCostClosed += entryCost;
        marginDebtRepaid += marginDebt;
        baseValueClosed += currentBaseValue;
        extraClosed += extra;
        settledCash += tradeCashReturned;
        realizedProfit += tradeProfit;
      }

      settledCash = Number(settledCash.toFixed(4));
      realizedProfit = Number(realizedProfit.toFixed(4));
      marginDebtRepaid = Number(marginDebtRepaid.toFixed(4));

      const settlement =
        positionCloseAccountingService.calculateSettlementBalances({
          currentAvailable,
          currentTotal,
          settledCash,
          settledProfitLoss: realizedProfit,
          currentMarginDebt: currentWalletDebt,
          marginDebtRepaid,
          isShort,
        });

      wallet.balance.available = settlement.available;
      wallet.balance.total = settlement.total;

      if (settlement.marginDebt !== undefined) {
        wallet.marginDebt = settlement.marginDebt;
      }

      wallet.markModified("balance");
      await wallet.save({ session });

      const totalReturnPercent =
        principalClosed > 0
          ? Number(((realizedProfit / principalClosed) * 100).toFixed(4))
          : 0;

      positionCloseAccountingService.applyFullyLiquidatedPositionState({
        position,
        currentPrice,
        currentBaseValue: baseValueClosed,
        extra: extraClosed,
        realizedProfit,
        totalReturnPercent,
        closedAt,
      });

      position.quantity = 0;
      position.amountInvested = 0;
      position.positionCost = 0;
      position.marginDebt = 0;

      await position.save({ session });

      await session.commitTransaction();

      return {
        success: true,
        message: "Position fully liquidated successfully.",
        data: {
          positionId: position._id,
          asset: position.asset,
          positionSide,
          walletId: position.wallet.id,
          status: position.status,
          closedTradeCount: openTrades.length,
          closingPrice: currentPrice,
          quantityClosed,
          principalClosed,
          positionCostClosed,
          baseValueClosed,
          extraClosed,
          marginDebtRepaid,
          settledCash,
          realizedProfit,
          totalReturnPercent,
        },
      };
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }

      console.error("exitPosition error:", error);

      if (error instanceof CustomError) {
        throw error;
      }

      throw new CustomError(
        error.message || "Failed to liquidate position.",
        error.statusCode || 500,
      );
    } finally {
      await session.endSession();
    }
  }

  async closePosition(formData) {
    const { positionId, amount } = formData;

    if (!positionId) {
      throw new CustomError("Position ID is required", 400);
    }

    const requestedAmount = Number(amount);

    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw new CustomError("Amount must be a valid positive number", 400);
    }

    const session = await mongoose.startSession();
    let transactionCommitted = false;

    const EPSILON = 0.000001;
    const round = (value) => Number(Number(value).toFixed(8));

    try {
      session.startTransaction();

      const position = await Position.findById(positionId).session(session);

      if (!position) {
        throw new CustomError("Position not found", 404);
      }

      // Identify the position direction.
      const positionSide = position.positionSide || "long";
      const isShort = positionSide === "short";

      // LONG positions contain buy trades.
      // SHORT positions contain sell trades.
      const tradeOrderType = isShort ? "sell" : "buy";

      if (position.status === "closed") {
        await session.abortTransaction();

        return {
          success: true,
          message: "Position is already closed",
          alreadyClosed: true,
          position,
        };
      }

      if (position.status !== "open") {
        throw new CustomError("Position is not open", 400);
      }

      const wallet = await Wallet.findById(position.wallet?.id).session(
        session,
      );

      if (!wallet) {
        throw new CustomError("Wallet not found", 404);
      }

      const asset = await Asset.findById(position.asset?.assetId).session(
        session,
      );

      if (!asset) {
        throw new CustomError("Asset not found", 404);
      }

      const currentPrice = Number(asset.priceData?.current);

      if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
        throw new CustomError("Invalid current asset price", 400);
      }

      const sideQuery = isShort
        ? { positionSide: "short" }
        : {
            $or: [
              { positionSide: "long" },
              { positionSide: { $exists: false } },
              { positionSide: null },
            ],
          };

      const trades = await Trade.find({
        _id: { $in: position.tradeIds || [] },
        userId: position.userId,
        "asset.assetId": position.asset.assetId,
        "wallet.id": position.wallet.id,
        orderType: tradeOrderType,
        status: "open",
        ...sideQuery,
      }).session(session);

      if (!trades.length) {
        throw new CustomError(
          `Position has no open ${tradeOrderType} trades. Reconcile its trade history before closing.`,
          409,
        );
      }

      const positionQuantity = Number(position.quantity);
      const positionExtra = Number(position.performance?.extra ?? 0);

      const { closeRatio, isFullClose, remainingRatio } =
        positionCloseAccountingService.calculateCloseRatio({
          requestedAmount,
          positionQuantity,
          currentPrice,
          positionExtra,
          epsilon: EPSILON,
        });

      const now = new Date();

      const tradeCloseResults = [];
      const closedTradesIds = [];

      for (const trade of trades) {
        const tradeClose = positionCloseAccountingService.calculateTradeClose({
          trade,
          currentPrice,
          closeRatio,
          remainingRatio,
          isFullClose,
          round,
        });

        const { closedTradeId } =
          positionCloseAccountingService.applyTradeClose({
            trade,
            tradeClose,
            currentPrice,
            closeRatio,
            remainingRatio,
            isFullClose,
            now,
            round,
          });

        if (closedTradeId) {
          closedTradesIds.push(closedTradeId);
        }

        await trade.save({ session });

        tradeCloseResults.push(tradeClose);
      }

      const {
        quantityClosed,
        principalClosed,
        positionCostClosed,
        marginDebtRepaid,
        baseValueClosed,
        extraClosed,
        cashReturned,
        realizedProfitLoss,

        remainingQuantity,
        remainingPrincipal,
        remainingPositionCost,
        remainingMarginDebt,
        remainingBaseValue,
        remainingExtra,

        settledCash,
        settledProfitLoss,
      } = positionCloseAccountingService.aggregateTradeCloses(
        tradeCloseResults,
        round,
      );

      const isAutoPlan = position.wallet?.slug === "auto";

      await positionCloseAccountingService.applySettlement({
        isAutoPlan,
        position,
        wallet,
        settledCash,
        settledProfitLoss,
        marginDebtRepaid,
        session,
      });

      positionCloseAccountingService.applyRemainingPositionState({
        position,
        currentPrice,
        remainingQuantity,
        remainingPrincipal,
        remainingPositionCost,
        remainingMarginDebt,
        remainingBaseValue,
        remainingExtra,
        remainingRatio,
        round,
      });

      const noRemainingExposure =
        positionCloseAccountingService.applyPositionCloseState({
          position,
          isFullClose,
          remainingQuantity,
          remainingPrincipal,
          remainingPositionCost,
          remainingMarginDebt,
          remainingBaseValue,
          remainingExtra,
          now,
        });

      if (!noRemainingExposure) {
        if (!Array.isArray(position.partialCloses)) {
          position.partialCloses = [];
        }

        position.partialCloses.push({
          quantityClosed,
          principalClosed,
          positionCostClosed,
          marginDebtRepaid,
          profitLossClosed: settledProfitLoss,
          closedAt: now,
        });
      }

      await position.save({ session });

      // Build the closing transaction record.
      const sellTradeRecord =
        positionCloseAccountingService.buildSellTradeRecord({
          position,
          currentPrice,
          quantityClosed,
          principalClosed,
          baseValueClosed,
          positionCostClosed,
          marginDebtRepaid,
          extraClosed,
          settledProfitLoss,
          round,
          now,
        });

      const [sellTrade] = await Trade.create([sellTradeRecord], { session });

      await session.commitTransaction();
      transactionCommitted = true;

      const snapshotReason = isShort ? "trade_short_close" : "trade_sell";

      // Snapshot failures must not invalidate the committed close.
      try {
        await portfolioService.createPortfolioSnapshot(
          position.userId,
          snapshotReason,
          {
            tradeId: sellTrade._id,
            positionId: position._id,
            assetSymbol: position.asset.symbol,
            closeRatio,
            grossValueClosed: round(baseValueClosed + extraClosed),
            marginDebtRepaid,
            cashReturned: settledCash,
            realizedProfitLoss: settledProfitLoss,
          },
        );
      } catch (error) {
        console.error("Portfolio snapshot failed after close:", error);
      }

      try {
        await walletSnapshotService.createWalletSnapshot(
          position.wallet.id,
          snapshotReason,
          {
            tradeId: sellTrade._id,
            positionId: position._id,
            assetSymbol: position.asset.symbol,
            closeRatio,
            grossValueClosed: round(baseValueClosed + extraClosed),
            marginDebtRepaid,
            cashReturned: settledCash,
            realizedProfitLoss: settledProfitLoss,
          },
        );
      } catch (error) {
        console.error("Wallet snapshot failed after close:", error);
      }

      const updatedPosition = await Position.findById(positionId);

      return {
        success: true,
        message: noRemainingExposure
          ? "Position closed successfully"
          : "Position partially closed successfully",
        position: updatedPosition,
        sellTrade,
        close: {
          closeRatio,
          closePercentage: closeRatio * 100,
          baseValueClosed,
          extraClosed,
          grossValueClosed: round(baseValueClosed + extraClosed),
          principalClosed,
          positionCostClosed,
          marginDebtRepaid,
          profitLoss: settledProfitLoss,
          cashReturned: settledCash,
        },
      };
    } catch (error) {
      if (!transactionCommitted && session.inTransaction()) {
        try {
          await session.abortTransaction();
        } catch (abortError) {
          console.error("Failed to abort close transaction:", abortError);
        }
      }

      console.error("Failed to close position:", error);

      if (error instanceof CustomError) {
        throw error;
      }

      throw new CustomError(
        error.message || "Failed to close position",
        error.statusCode || 500,
      );
    } finally {
      await session.endSession();
    }
  }

  async editPositionData(positionData) {
    const { positionId, customDate, extra } = positionData;

    if (!positionId) {
      throw new CustomError("Position ID is required", 400);
    }

    const session = await mongoose.startSession();

    let updatedPosition;
    let shouldCreateSnapshots = false;
    let extraDifference = 0;
    let snapshotMetadata = null;
    let userId;
    let walletId;

    const round = (value) => Number(Number(value).toFixed(8));

    try {
      session.startTransaction();

      const position = await Position.findById(positionId).session(session);

      if (!position) {
        throw new CustomError("Position not found", 404);
      }

      position.performance = position.performance ?? {};

      if (customDate !== undefined) {
        position.customDate = customDate;
      }

      if (extra !== undefined && extra !== null && extra !== "") {
        if (position.status !== "open") {
          throw new CustomError(
            "Bonus can only be edited on an open position",
            400,
          );
        }

        const parsedExtra = Number(extra);

        if (!Number.isFinite(parsedExtra) || parsedExtra < 0) {
          throw new CustomError(
            "Extra must be a valid non-negative number",
            400,
          );
        }

        const currentExtra = Number(position.performance.extra) || 0;

        extraDifference = parsedExtra - currentExtra;

        if (extraDifference !== 0) {
          const quantity = Number(position.quantity) || 0;

          let currentPrice = Number(position.performance.currentPrice) || 0;

          if (currentPrice <= 0) {
            currentPrice = Number(position.asset?.priceData?.current) || 0;
          }

          if (currentPrice <= 0) {
            currentPrice = Number(position.averageEntryPrice) || 0;
          }

          if (quantity <= 0 || currentPrice <= 0) {
            throw new CustomError(
              "Cannot update bonus because the position price or quantity is invalid",
              400,
            );
          }

          const currentBaseValue = quantity * currentPrice;
          const amountInvested = Number(position.amountInvested) || 0;
          const positionCost =
            Number(position.positionCost) ||
            quantity * (Number(position.averageEntryPrice) || 0);

          position.performance.extra = parsedExtra;
          position.performance.currentPrice = currentPrice;
          position.performance.currentBaseValue = currentBaseValue;
          position.performance.currentValue = currentBaseValue + parsedExtra;

          position.performance.totalReturn =
            currentBaseValue - positionCost + parsedExtra;

          position.performance.totalReturnPercent =
            amountInvested > 0
              ? (position.performance.totalReturn / amountInvested) * 100
              : 0;

          position.performance.todayExtra =
            (Number(position.performance.todayExtra) || 0) + extraDifference;

          position.performance.todayMarketReturn =
            Number(position.performance.todayMarketReturn) || 0;

          position.performance.todayReturn =
            position.performance.todayMarketReturn +
            position.performance.todayExtra;

          position.performance.todayReturnPercent =
            amountInvested > 0
              ? (position.performance.todayReturn / amountInvested) * 100
              : 0;

          await positionExtraService.updateTradeExtrasForAdmin(
            position,
            parsedExtra,
            currentPrice,
            session,
          );
          shouldCreateSnapshots = true;

          snapshotMetadata = {
            positionId: position._id,
            assetSymbol: position.asset?.symbol,
            extraAmount: extraDifference,
            updatedExtra: position.performance.extra,
          };

          userId = position.userId;
          walletId = position.wallet?.id;
        }
      }

      await position.save({ session });
      updatedPosition = position;

      await session.commitTransaction();
    } catch (error) {
      if (session.inTransaction()) {
        try {
          await session.abortTransaction();
        } catch (abortError) {
          console.error("Failed to abort position edit:", abortError);
        }
      }

      if (error instanceof CustomError) {
        throw error;
      }

      console.error("editPositionData error:", error);

      throw new CustomError(error.message || "Failed to update position", 500);
    } finally {
      await session.endSession();
    }

    // Snapshots are secondary and run after the transaction commits.
    if (shouldCreateSnapshots && snapshotMetadata) {
      const snapshotTasks = [
        {
          name: "portfolio snapshot",
          run: () =>
            portfolioService.createPortfolioSnapshot(
              userId,
              "extra_bonus",
              snapshotMetadata,
            ),
        },
        {
          name: "wallet snapshot",
          run: () =>
            walletSnapshotService.createWalletSnapshot(
              walletId,
              "extra_bonus",
              snapshotMetadata,
            ),
        },
      ];

      const results = await Promise.allSettled(
        snapshotTasks.map((task) => task.run()),
      );

      results.forEach((result, index) => {
        if (result.status === "rejected") {
          console.error(
            `editPositionData ${snapshotTasks[index].name} failed:`,
            result.reason,
          );
        }
      });
    }

    return updatedPosition;
  }

  async deletePosition(positionId) {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
      const position = await Position.findById(positionId).session(session);
      if (!position) throw new CustomError("Position not found!", 404);

      const trades = await Trade.find({
        _id: { $in: position.tradeIds },
      }).session(session);

      if (trades.length === 0) {
        const deletedPosition =
          await Position.findByIdAndDelete(positionId).session(session);
        if (!deletedPosition) throw new CustomError("Position not found!", 404);

        await session.commitTransaction();
        session.endSession();
        return true;
      }

      const [user, wallet] = await Promise.all([
        await User.findById(position.userId).session(session),
        await Wallet.findById(position.wallet.id).session(session),
      ]);
      if (!user) throw new CustomError("User not found!", 404);
      if (!wallet) throw new CustomError("Wallet not found!", 404);

      const userPlans = user.activePlans;

      for (const trade of trades) {
        if (trade.planId) {
          const plan = userPlans.find((pl) => pl.planId === trade.planId);
          plan.balance.available += trade.execution.amount;
        } else {
          wallet.balance.available += trade.execution.amount;
        }
      }

      await user.save({ session });
      await wallet.save({ session });

      const deletedPosition =
        await Position.findByIdAndDelete(positionId).session(session);
      if (!deletedPosition) throw new CustomError("Position not found!", 404);

      await Trade.deleteMany({
        _id: { $in: deletedPosition.tradeIds },
      }).session(session);

      await session.commitTransaction();
      session.endSession();

      return true;
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }
}

module.exports = new ManagePositionService();
