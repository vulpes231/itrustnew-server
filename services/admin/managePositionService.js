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

      const userId = position.userId;

      if (position.status !== "open") {
        throw new CustomError("Position is not open.", 400);
      }

      const asset = await Asset.findById(position.asset.assetId).session(
        session,
      );

      if (!asset) {
        throw new CustomError("Asset not found.", 404);
      }

      let currentPrice;

      try {
        currentPrice = validateMarketPrice(asset.priceData?.current);
      } catch {
        throw new CustomError(
          "Invalid market price. Position cannot be liquidated.",
          400,
        );
      }

      const openTrades = await Trade.find({
        _id: { $in: position.tradeIds },
        userId,
        orderType: "buy",
        status: "open",
      }).session(session);

      // No open trades: close position without wallet credit.
      if (!openTrades.length) {
        position.status = "closed";
        position.closedAt = new Date();

        await position.save({ session });
        await session.commitTransaction();

        return {
          success: true,
          message: "Position closed successfully. No open trades to liquidate.",
          data: {
            positionId: position._id,
            asset: position.asset,
            walletId: position.wallet.id,
            status: position.status,
            closedTradeCount: 0,
            closingPrice: currentPrice,
            quantityClosed: 0,
            proceeds: 0,
            realizedProfit: 0,
            totalReturnPercent: 0,
          },
        };
      }

      const quantity = requireFiniteNumber(
        position.quantity,
        "Position quantity",
      );

      // Fallback for positions without positionCost.
      const positionCost = requireFiniteNumber(
        position.positionCost ??
          position.amountInvested ??
          position.performance?.currentBaseValue,
        "Position cost",
      );

      const principal = requireFiniteNumber(
        position.amountInvested,
        "Amount invested",
      );

      const marginDebt = requireFiniteNumber(
        position.marginDebt ?? 0,
        "Margin debt",
      );

      const extra = requireFiniteNumber(
        position.performance?.extra ?? 0,
        "Position extra",
      );

      if (
        quantity <= 0 ||
        positionCost < 0 ||
        principal < 0 ||
        marginDebt < 0 ||
        extra < 0
      ) {
        throw new CustomError("Invalid position accounting values.", 400);
      }

      const currentBaseValue = calculateMarketValue(quantity, currentPrice);

      // Gross liquidation value includes extra.
      const proceeds = currentBaseValue + extra;

      // Deduct outstanding margin debt before wallet credit.
      const netProceeds = proceeds - marginDebt;

      if (
        !Number.isFinite(proceeds) ||
        proceeds < 0 ||
        !Number.isFinite(netProceeds) ||
        netProceeds < 0
      ) {
        throw new CustomError(
          "Invalid liquidation value after margin debt.",
          400,
        );
      }

      const realizedProfit = calculateRealizedProfit({
        marketValue: currentBaseValue,
        positionCost,
        extra,
      });

      const totalReturnPercent = calculateReturnPercent({
        profit: realizedProfit,
        principal,
      });

      const wallet = await Wallet.findById(position.wallet.id).session(session);

      if (!wallet || String(wallet.userId) !== String(userId)) {
        throw new CustomError("Position wallet not found for this user.", 404);
      }

      const availableBalance = requireFiniteNumber(
        wallet.balance.available,
        "Wallet available balance",
      );

      const totalBalance = requireFiniteNumber(
        wallet.balance.total,
        "Wallet total balance",
      );

      // Close every open buy trade.
      for (const trade of openTrades) {
        const tradeQuantity = requireFiniteNumber(
          trade.execution?.quantity,
          "Trade quantity",
        );

        const tradePrincipal = requireFiniteNumber(
          trade.execution?.amount,
          "Trade principal",
        );

        const tradePositionCost = requireFiniteNumber(
          trade.execution?.positionCost ??
            trade.execution?.positionAmount ??
            trade.execution?.amount,
          "Trade position cost",
        );

        const tradeExtra = requireFiniteNumber(trade.extra ?? 0, "Trade extra");

        const tradeBaseValue = calculateMarketValue(
          tradeQuantity,
          currentPrice,
        );

        const tradeProfit = calculateRealizedProfit({
          marketValue: tradeBaseValue,
          positionCost: tradePositionCost,
          extra: tradeExtra,
        });

        positionCloseAccountingService.applyFullTradeClose({
          trade,
          currentPrice,
          tradeBaseValue,
          tradeExtra,
          tradeProfit,
          totalReturnPercent: calculateReturnPercent({
            profit: tradeProfit,
            principal: tradePrincipal,
          }),
          closedAt: new Date(),
        });

        await trade.save({ session });
      }

      const settlement =
        positionCloseAccountingService.calculateSettlementBalances({
          currentAvailable: availableBalance,
          currentTotal: totalBalance,
          settledCash: netProceeds,
          settledProfitLoss: realizedProfit,
        });

      wallet.balance.available = settlement.available;
      wallet.balance.total = settlement.total;

      wallet.markModified("balance");

      await wallet.save({ session });

      positionCloseAccountingService.applyFullyLiquidatedPositionState({
        position,
        currentPrice,
        currentBaseValue,
        extra,
        realizedProfit,
        totalReturnPercent,
        closedAt: new Date(),
      });

      await position.save({ session });

      await session.commitTransaction();

      return {
        success: true,
        message: "Position fully liquidated successfully.",
        data: {
          positionId: position._id,
          asset: position.asset,
          walletId: position.wallet.id,
          status: position.status,
          closedTradeCount: openTrades.length,
          closingPrice: currentPrice,
          quantityClosed: quantity,
          proceeds,
          marginDebt,
          netProceeds,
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
        500,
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

      const trades = await Trade.find({
        _id: { $in: position.tradeIds || [] },
        userId: position.userId,
        "asset.assetId": position.asset.assetId,
        "wallet.id": position.wallet.id,
        orderType: "buy",
        status: "open",
      }).session(session);

      if (!trades.length) {
        throw new CustomError(
          "Position has no open buy trades. Reconcile its trade history before closing.",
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

      // Snapshot failures must not invalidate the committed close.
      try {
        await portfolioService.createPortfolioSnapshot(
          position.userId,
          "trade_sell",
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
          "trade_sell",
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
