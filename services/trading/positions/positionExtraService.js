const Trade = require("../../../models/Trade");
const { CustomError } = require("../../../utils/utils");

class PositionExtraService {
  // Shared allocation calculation for normal and admin operations.
  calculateExtraAllocations(
    trades,
    positionExtra,
    decimals = 4,
    normalizeAmounts = false,
  ) {
    if (!Number.isFinite(positionExtra) || positionExtra < 0) {
      throw new CustomError(
        "Position bonus must be a valid non-negative number!",
        400,
      );
    }

    const tradeAmounts = trades.map((trade) => {
      const amount = Number(trade.execution?.amount);

      if (normalizeAmounts) {
        const normalizedAmount = Math.max(0, amount || 0);

        if (!Number.isFinite(normalizedAmount)) {
          throw new CustomError(
            `Invalid execution amount for trade ${trade._id}`,
            400,
          );
        }

        return normalizedAmount;
      }

      if (!Number.isFinite(amount) || amount < 0) {
        throw new CustomError(
          `Invalid execution amount for trade ${trade._id}`,
          400,
        );
      }

      return amount;
    });

    const totalAmount = tradeAmounts.reduce((sum, amount) => sum + amount, 0);

    let distributedExtra = 0;

    const allocations = trades.map((trade, index) => {
      const tradeExtra =
        index === trades.length - 1
          ? Number((positionExtra - distributedExtra).toFixed(decimals))
          : Number(
              (totalAmount > 0
                ? positionExtra * (tradeAmounts[index] / totalAmount)
                : positionExtra / trades.length
              ).toFixed(decimals),
            );

      if (!Number.isFinite(tradeExtra) || tradeExtra < 0) {
        throw new CustomError("Invalid bonus allocation!", 400);
      }

      distributedExtra += tradeExtra;

      return tradeExtra;
    });

    return { tradeAmounts, allocations };
  }

  // Normal trading bonus redistribution.

  async redistributeTradeExtra(position, session = null) {
    if (!position.tradeIds?.length) return;

    const isShort = position.positionSide === "short";
    const orderType = isShort ? "sell" : "buy";

    let query = Trade.find({
      _id: { $in: position.tradeIds },
      orderType,
      status: "open",
    });

    if (session) query = query.session(session);

    const trades = await query;

    if (!trades.length) return;

    const positionExtra = Number(position.performance?.extra ?? 0);

    const { tradeAmounts, allocations } = this.calculateExtraAllocations(
      trades,
      positionExtra,
      4,
    );

    for (let i = 0; i < trades.length; i++) {
      const trade = trades[i];
      const tradeExtra = allocations[i];

      if (!trade.performance) trade.performance = {};

      const currentBaseValue = Number(trade.performance.currentBaseValue);

      const entryCost = Number(
        trade.execution?.positionCost ?? trade.execution?.positionAmount,
      );

      if (
        !Number.isFinite(currentBaseValue) ||
        currentBaseValue < 0 ||
        !Number.isFinite(entryCost) ||
        entryCost < 0
      ) {
        throw new CustomError(
          `Missing or invalid market value or entry cost for trade ${trade._id}`,
          400,
        );
      }

      const oldExtra = Number(trade.extra ?? 0);
      const extraDifference = tradeExtra - oldExtra;

      trade.extra = tradeExtra;

      trade.performance.currentValue = Number(
        (currentBaseValue + tradeExtra).toFixed(4),
      );

      const marketProfit = isShort
        ? entryCost - currentBaseValue
        : currentBaseValue - entryCost;

      const totalReturn = marketProfit + tradeExtra;

      trade.performance.totalReturn = Number(totalReturn.toFixed(4));

      trade.performance.totalReturnPercent =
        tradeAmounts[i] > 0
          ? Number(((totalReturn / tradeAmounts[i]) * 100).toFixed(4))
          : 0;

      // Keep daily bonus performance consistent with redistribution.
      trade.performance.todayExtra =
        (Number(trade.performance.todayExtra) || 0) + extraDifference;

      trade.performance.todayMarketReturn =
        Number(trade.performance.todayMarketReturn) || 0;

      trade.performance.todayReturn =
        trade.performance.todayMarketReturn + trade.performance.todayExtra;

      trade.performance.todayReturnPercent =
        tradeAmounts[i] > 0
          ? Number(
              ((trade.performance.todayReturn / tradeAmounts[i]) * 100).toFixed(
                4,
              ),
            )
          : 0;

      await trade.save(session ? { session } : {});
    }
  }

  // Admin bonus editing.
  async updateTradeExtrasForAdmin(
    position,
    parsedExtra,
    currentPrice,
    session = null,
  ) {
    const isShort = position.positionSide === "short";
    const orderType = isShort ? "sell" : "buy";

    let query = Trade.find({
      _id: { $in: position.tradeIds || [] },
      userId: position.userId,
      "asset.assetId": position.asset.assetId,
      "wallet.id": position.wallet.id,
      orderType,
      status: "open",
    });

    if (session) query = query.session(session);

    const trades = await query;

    if (!trades.length) {
      throw new CustomError(
        "No open buy trades found to allocate the position bonus",
        409,
      );
    }

    const { tradeAmounts, allocations } = this.calculateExtraAllocations(
      trades,
      parsedExtra,
      8,
      true,
    );

    for (let index = 0; index < trades.length; index++) {
      const trade = trades[index];

      trade.performance = trade.performance ?? {};

      const tradeAmount = tradeAmounts[index];
      const newTradeExtra = allocations[index];

      const tradeQuantity = Number(trade.execution?.quantity) || 0;

      const tradePrice =
        Number(trade.performance.currentPrice) ||
        Number(trade.execution?.price) ||
        currentPrice;

      const tradeBaseValue = tradeQuantity * tradePrice;

      const tradePositionCost =
        Number(trade.execution?.positionCost) ||
        tradeAmount * (Number(trade.execution?.leverage) || 1);

      const oldTradeExtra = Number(trade.extra) || 0;

      const tradeExtraDifference = newTradeExtra - oldTradeExtra;

      // Bonus is independent of leverage.
      trade.extra = newTradeExtra;

      trade.performance.currentPrice = tradePrice;
      trade.performance.currentBaseValue = tradeBaseValue;

      trade.performance.currentValue = tradeBaseValue + newTradeExtra;

      const marketProfit = isShort
        ? tradePositionCost - tradeBaseValue
        : tradeBaseValue - tradePositionCost;

      trade.performance.totalReturn = marketProfit + newTradeExtra;

      trade.performance.totalReturnPercent =
        tradeAmount > 0
          ? (trade.performance.totalReturn / tradeAmount) * 100
          : 0;

      trade.performance.todayExtra =
        (Number(trade.performance.todayExtra) || 0) + tradeExtraDifference;

      trade.performance.todayMarketReturn =
        Number(trade.performance.todayMarketReturn) || 0;

      trade.performance.todayReturn =
        trade.performance.todayMarketReturn + trade.performance.todayExtra;

      trade.performance.todayReturnPercent =
        tradeAmount > 0
          ? (trade.performance.todayReturn / tradeAmount) * 100
          : 0;

      await trade.save(session ? { session } : {});
    }

    return trades;
  }
}

module.exports = new PositionExtraService();
