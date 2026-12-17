const Position = require("../../models/Position");
const Trade = require("../../models/Trade");
const { CustomError } = require("../../utils/utils");
const mongoose = require("mongoose");

const Asset = require("../../models/Asset");
const Wallet = require("../../models/Wallet");

const {
  calculateMarketValue,
  calculateRealizedProfit,
  calculateReturnPercent,
} = require("../../utils/trading/positionCalculation");

const {
  requireFiniteNumber,
  validateMarketPrice,
} = require("../../utils/trading/tradeValidation");

const positionBuyService = require("../trading/positions/positionBuyService");
const positionShortService = require("../trading/positions/positionShortService");
const positionSellService = require("../trading/positions/positionSellService");
const positionExtraService = require("../trading/positions/positionExtraService");
const positionPerformanceService = require("../trading/positions/positionPerformanceService");

class PositionService {
  async redistributeTradeExtra(position, session = null) {
    return positionExtraService.redistributeTradeExtra(position, session);
  }

  async liquidatePosition({ userId, positionId }) {
    const session = await mongoose.startSession();

    try {
      session.startTransaction();

      if (
        !mongoose.Types.ObjectId.isValid(userId) ||
        !mongoose.Types.ObjectId.isValid(positionId)
      ) {
        throw new CustomError("Invalid user or position ID.", 400);
      }

      const position = await Position.findOne({
        _id: positionId,
        userId,
      }).session(session);

      if (!position) {
        throw new CustomError("Position not found.", 404);
      }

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

      if (!openTrades.length) {
        throw new CustomError("No open trades remain in this position.", 400);
      }

      const quantity = requireFiniteNumber(
        position.quantity,
        "Position quantity",
      );

      const positionCost = requireFiniteNumber(
        position.positionCost ?? position.amountInvested,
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

      const proceeds = currentBaseValue + extra;

      const realizedProfit = calculateRealizedProfit({
        marketValue: currentBaseValue,
        positionCost,
        extra,
      });

      const totalReturnPercent = calculateReturnPercent({
        profit: realizedProfit,
        principal,
      });

      if (!Number.isFinite(proceeds) || proceeds < 0) {
        throw new CustomError("Invalid liquidation value.", 400);
      }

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
            tradePrincipal,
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

        trade.status = "closed";
        trade.closedAt = new Date();

        trade.performance = {
          ...(trade.performance?.toObject?.() ?? trade.performance ?? {}),
          currentPrice,
          currentBaseValue: tradeBaseValue,
          currentValue: tradeBaseValue + tradeExtra,
          totalReturn: tradeProfit,
          totalReturnPercent: calculateReturnPercent({
            profit: tradeProfit,
            principal: tradePrincipal,
          }),
        };

        trade.markModified("performance");

        await trade.save({ session });
      }

      const [sellTrade] = await Trade.create(
        [
          {
            userId,
            asset: position.asset,
            wallet: position.wallet,

            orderType: "sell",
            status: "closed",
            closedAt: new Date(),

            execution: {
              price: currentPrice,
              quantity,
              amount: principal,
              positionAmount: positionCost,
              positionCost,
              marginDebt,
              leverage: 1,
              type: "market",
            },

            extra,

            performance: {
              currentPrice,
              currentBaseValue,
              currentValue: proceeds,
              totalReturn: realizedProfit,
              totalReturnPercent,
            },

            fullname: position.fullname,
            assetType: position.asset.type,
          },
        ],
        { session },
      );

      wallet.balance.available = availableBalance + proceeds;
      wallet.balance.total = totalBalance + realizedProfit;

      await wallet.save({ session });

      position.status = "closed";
      position.closedAt = new Date();

      position.quantity = 0;
      position.amountInvested = 0;
      position.positionCost = 0;
      position.marginDebt = 0;

      position.performance = {
        ...(position.performance?.toObject?.() ?? position.performance ?? {}),
        currentPrice,
        currentBaseValue,
        currentValue: proceeds,
        extra,
        totalReturn: realizedProfit,
        totalReturnPercent,
      };

      position.markModified("performance");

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
          realizedProfit,
          totalReturnPercent,
        },
      };
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }

      console.error("liquidatePosition error:", error);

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

  async updatePosition(trade, session = null) {
    const { userId, asset, orderType, wallet } = trade;

    const positionSide = trade.positionSide || "long";

    if (!["long", "short"].includes(positionSide)) {
      throw new CustomError("Unsupported position side!", 400);
    }

    const query = {
      userId,
      "asset.assetId": asset.assetId,
      "wallet.id": wallet.id,
      status: "open",
      ...(positionSide === "short"
        ? { positionSide: "short" }
        : {
            $or: [
              { positionSide: "long" },
              { positionSide: { $exists: false } },
              { positionSide: null },
            ],
          }),
    };

    let positionQuery = Position.findOne(query);

    if (session) {
      positionQuery = positionQuery.session(session);
    }

    let position = await positionQuery;

    const redistributeTradeExtra = this.redistributeTradeExtra.bind(this);

    if (positionSide === "short" && orderType === "sell") {
      position = await positionShortService.execute(
        trade,
        position,
        session,
        redistributeTradeExtra,
      );
    } else if (positionSide === "long" && orderType === "buy") {
      position = await positionBuyService.execute(
        trade,
        position,
        session,
        redistributeTradeExtra,
      );
    } else if (positionSide === "long" && orderType === "sell") {
      position = await positionSellService.execute(
        trade,
        position,
        session,
        redistributeTradeExtra,
      );
    } else {
      throw new CustomError(
        "Unsupported position order type and side combination!",
        400,
      );
    }

    return position;
  }

  async updatePositionPerformance(position, currentPrice, session = null) {
    return positionPerformanceService.updatePositionPerformance(
      position,
      currentPrice,
      session,
    );
  }

  async getUserPositionSummary(userId) {
    const positions = await Position.find({
      userId,
      status: "open",
    }).populate("asset.assetId");

    const summary = {
      totalInvested: 0,
      totalCurrentValue: 0,
      totalReturn: 0,
      totalReturnPercent: 0,
      totalQuantity: 0,
      totalExtra: 0,
      positions: [],
    };

    for (const position of positions) {
      const currentBaseValue = Number(
        position.performance?.currentBaseValue || 0,
      );
      const currentExtra = Number(position.performance?.extra || 0);

      const currentValue =
        Number(position.performance?.currentValue) ||
        currentBaseValue + currentExtra;

      const amountInvested = Number(position.amountInvested || 0);
      const positionCost = Number(
        position.positionCost ?? position.performance?.currentBaseValue ?? 0,
      );

      const totalReturn = currentBaseValue - positionCost + currentExtra;

      const currentPrice =
        Number(position.performance?.currentPrice) ||
        (position.quantity > 0 ? currentBaseValue / position.quantity : 0);

      // -------------------------------------

      summary.totalInvested += amountInvested;
      summary.totalCurrentValue += currentValue;
      summary.totalReturn += totalReturn;
      summary.totalQuantity += position.quantity || 0;
      summary.totalExtra += currentExtra;

      summary.positions.push({
        asset: position.asset,
        wallet: position.wallet,
        _id: position._id,

        // Add this
        positionSide: position.positionSide || "long",

        orderType: position.orderType,
        status: position.status,
        quantity: position.quantity,
        averageEntryPrice:
          position.averageEntryPrice ||
          amountInvested / (position.quantity || 1),
        amountInvested: amountInvested,
        currentBaseValue: currentBaseValue,
        currentExtra: currentExtra,
        currentValue: currentValue,
        currentPrice: currentPrice,
        return: totalReturn,
        returnPercent:
          amountInvested > 0 ? (totalReturn / amountInvested) * 100 : 0,
        todayReturn: position.performance?.todayReturn || 0,
        todayReturnPercent: position.performance?.todayReturnPercent || 0,
      });
    }

    if (summary.totalInvested > 0) {
      summary.totalReturnPercent =
        (summary.totalReturn / summary.totalInvested) * 100;
    }

    return summary;
  }

  async getUserPositionByAsset(userId, assetId, walletId) {
    const position = await Position.findOne({
      userId,
      "asset.assetId": assetId,
      "wallet.id": walletId,
      status: "open",
    });

    if (!position) return null;

    const currentBaseValue = position.performance.currentValue;
    const currentExtra = position.performance.extra || 0;
    const currentValue = currentBaseValue + currentExtra;

    return {
      ...position.toObject(),
      currentAveragePrice: position.averageEntryPrice,
      currentBaseValue: currentBaseValue,
      currentExtra: currentExtra,
      currentValue: currentValue,
      unrealizedPL: currentValue - position.amountInvested,
      unrealizedPLPercent:
        ((currentValue - position.amountInvested) / position.amountInvested) *
        100,
    };
  }

  async getWalletPositions(walletId, userId) {
    const positions = await Position.find({
      userId,
      "wallet.id": walletId,
      status: "open",
    }).populate("asset.assetId");

    const summary = {
      totalInvested: 0,
      totalCurrentValue: 0,
      totalReturn: 0,
      totalReturnPercent: 0,
      totalExtra: 0,
      positions: [],
    };

    for (const position of positions) {
      const currentBaseValue = position.performance.currentValue;
      const currentExtra = position.performance.extra || 0;
      const currentValue = currentBaseValue + currentExtra;

      summary.totalInvested += position.amountInvested;
      summary.totalCurrentValue += currentValue;
      summary.totalReturn += currentValue - position.amountInvested;
      summary.totalExtra += currentExtra;

      summary.positions.push({
        ...position.toObject(),
        currentBaseValue: currentBaseValue,
        currentExtra: currentExtra,
        currentValue: currentValue,
        currentAveragePrice: position.averageEntryPrice,
        unrealizedPL: currentValue - position.amountInvested,
        unrealizedPLPercent:
          ((currentValue - position.amountInvested) / position.amountInvested) *
          100,
      });
    }

    if (summary.totalInvested > 0) {
      summary.totalReturnPercent =
        (summary.totalReturn / summary.totalInvested) * 100;
    }

    return summary;
  }

  async verifyPositionForSell(userId, assetId, walletId, sellQuantity) {
    const position = await Position.findOne({
      userId,
      "asset.assetId": assetId,
      "wallet.id": walletId,
      status: "open",
    });

    if (!position) {
      throw new CustomError("No open position found for this asset", 400);
    }

    if (sellQuantity > position.quantity) {
      throw new CustomError(
        `Cannot sell more than available. Available: ${position.quantity} units, Requested: ${sellQuantity} units`,
        400,
      );
    }

    return {
      position,
      availableQuantity: position.quantity,
      availableAmount: position.amountInvested,
      averagePrice: position.averageEntryPrice,
      currentExtra: position.performance.extra || 0,
    };
  }

  async getPositionHistory(userId, assetId, walletId) {
    const position = await Position.findOne({
      userId,
      "asset.assetId": assetId,
      "wallet.id": walletId,
    }).populate("tradeIds");

    if (!position) {
      throw new CustomError("Position not found", 404);
    }

    return {
      position: {
        asset: position.asset,
        currentQuantity: position.quantity,
        averageEntryPrice: position.averageEntryPrice,
        totalInvested: position.amountInvested,
        currentBaseValue: position.performance.currentValue,
        currentExtra: position.performance.extra || 0,
        currentValue:
          (position.performance.currentValue || 0) +
          (position.performance.extra || 0),
      },
      history: position.history,
      trades: position.tradeIds,
      partialCloses: position.partialCloses,
    };
  }

  async getPositionValueAtTime(userId, assetId, walletId, timestamp) {
    const position = await Position.findOne({
      userId,
      "asset.assetId": assetId,
      "wallet.id": walletId,
      createdAt: { $lte: timestamp },
      $or: [{ status: "open" }, { closedAt: { $gte: timestamp } }],
    });

    if (!position) return null;

    return {
      asset: position.asset,
      quantity: position.quantity,
      baseValue: position.performance.currentValue,
      extra: position.performance.extra || 0,
      totalValue:
        (position.performance.currentValue || 0) +
        (position.performance.extra || 0),
    };
  }
}

module.exports = new PositionService();
