const Position = require("../../../models/Position");
const { CustomError } = require("../../../utils/utils");
const positionAccountingService = require("./positionAccountingService");

class PositionShortService {
  async execute(trade, position, session = null, redistributeTradeExtra) {
    const {
      userId,
      asset,
      execution,
      wallet,
      planId,
      fullname,
      assetType,
      extra,
    } = trade;

    if (trade.orderType !== "sell" || trade.positionSide !== "short") {
      throw new CustomError("Invalid short position trade!", 400);
    }

    const accounting = positionAccountingService;

    const toNumber = accounting.toNumber.bind(accounting);
    const getEntryCost = accounting.getEntryCost.bind(accounting);

    const tradeQuantity = toNumber(execution.quantity);
    const tradeAmount = toNumber(execution.amount);
    const tradePrice = toNumber(execution.price);
    const tradeExtra = toNumber(extra, 0);

    const storedCost = toNumber(execution.positionCost, 0);
    const storedExposure = toNumber(execution.positionAmount, 0);

    const tradeEntryCost =
      storedCost > 0
        ? storedCost
        : storedExposure > 0
          ? storedExposure
          : tradeQuantity * tradePrice;

    const tradeMarginDebt = toNumber(
      execution.marginDebt,
      Math.max(0, tradeEntryCost - tradeAmount),
    );

    if (
      !Number.isFinite(tradeQuantity) ||
      tradeQuantity <= 0 ||
      !Number.isFinite(tradeAmount) ||
      tradeAmount <= 0 ||
      !Number.isFinite(tradePrice) ||
      tradePrice <= 0 ||
      !Number.isFinite(tradeEntryCost) ||
      tradeEntryCost <= 0 ||
      !Number.isFinite(tradeMarginDebt) ||
      tradeMarginDebt < 0 ||
      !Number.isFinite(tradeExtra) ||
      tradeExtra < 0
    ) {
      throw new CustomError("Invalid short position values!", 400);
    }

    if (position) {
      if (position.positionSide !== "short") {
        throw new CustomError(
          "Cannot add a short trade to a long position!",
          400,
        );
      }

      const existingAmount = toNumber(position.amountInvested, 0);
      const existingQuantity = toNumber(position.quantity, 0);
      const existingDebt = toNumber(position.marginDebt, 0);
      const existingExtra = toNumber(position.performance?.extra, 0);

      if (
        !Number.isFinite(existingAmount) ||
        !Number.isFinite(existingQuantity) ||
        !Number.isFinite(existingDebt) ||
        !Number.isFinite(existingExtra) ||
        existingAmount < 0 ||
        existingQuantity < 0 ||
        existingDebt < 0 ||
        existingExtra < 0
      ) {
        throw new CustomError(
          "Existing short position has invalid accounting values!",
          400,
        );
      }

      const existingCost = await getEntryCost(position, tradePrice, session);

      if (existingQuantity > 0 && existingCost <= 0) {
        throw new CustomError(
          "Unable to determine existing short position cost basis!",
          400,
        );
      }

      const newTotalAmount = existingAmount + tradeAmount;
      const newTotalQuantity = existingQuantity + tradeQuantity;
      const newPositionCost = existingCost + tradeEntryCost;
      const newMarginDebt = existingDebt + tradeMarginDebt;
      const newExtra = existingExtra + tradeExtra;

      if (
        !Number.isFinite(newTotalAmount) ||
        !Number.isFinite(newTotalQuantity) ||
        !Number.isFinite(newPositionCost) ||
        !Number.isFinite(newMarginDebt) ||
        !Number.isFinite(newExtra)
      ) {
        throw new CustomError("Invalid aggregated short position values!", 400);
      }

      // For a short, this is the current cost to buy back the position.
      const newBaseValue = newTotalQuantity * tradePrice;

      // Short profit increases when the market price falls.
      const unrealizedReturn = newPositionCost - newBaseValue + newExtra;

      position.amountInvested = newTotalAmount;
      position.quantity = newTotalQuantity;
      position.positionCost = newPositionCost;
      position.marginDebt = newMarginDebt;

      position.averageEntryPrice =
        newTotalQuantity > 0 ? newPositionCost / newTotalQuantity : 0;

      if (!position.performance) position.performance = {};

      position.performance.currentBaseValue = newBaseValue;
      position.performance.currentValue = newBaseValue + newExtra;
      position.performance.currentPrice = tradePrice;
      position.performance.extra = newExtra;
      position.performance.totalReturn = unrealizedReturn;

      position.performance.totalReturnPercent =
        newTotalAmount > 0 ? (unrealizedReturn / newTotalAmount) * 100 : 0;

      // Preserve daily performance when adding new exposure.
      const previousTodayStartValue = toNumber(
        position.performance.todayStartValue,
        existingQuantity * tradePrice,
      );

      position.performance.todayStartValue =
        previousTodayStartValue + tradeQuantity * tradePrice;

      position.performance.todayMarketReturn = toNumber(
        position.performance.todayMarketReturn,
        0,
      );

      position.performance.todayExtra = toNumber(
        position.performance.todayExtra,
        0,
      );

      position.performance.todayReturn =
        position.performance.todayMarketReturn +
        position.performance.todayExtra;

      position.performance.todayReturnPercent =
        newTotalAmount > 0
          ? (position.performance.todayReturn / newTotalAmount) * 100
          : 0;

      if (!position.tradeIds) position.tradeIds = [];

      if (
        trade._id &&
        !position.tradeIds.some((id) => id.toString() === trade._id.toString())
      ) {
        position.tradeIds.push(trade._id);
      }

      if (!position.history) position.history = [];

      position.history.push({
        action: "add",
        tradeId: trade._id,
        quantity: tradeQuantity,
        amount: tradeAmount,
        positionAmount: tradeEntryCost,
        marginDebt: tradeMarginDebt,
        price: tradePrice,
        extra: tradeExtra,
        timestamp: new Date(),
      });

      await position.save(session ? { session } : {});
    } else {
      const currentBaseValue = tradeQuantity * tradePrice;
      const currentValue = currentBaseValue + tradeExtra;

      const unrealizedReturn = tradeEntryCost - currentBaseValue + tradeExtra;

      const positionData = {
        userId,
        positionSide: "short",

        asset: {
          assetId: asset.assetId,
          name: asset.name,
          symbol: asset.symbol,
          img: asset.img,
          type: assetType,
        },

        planId: planId || null,
        orderType: "sell",

        wallet: {
          id: wallet.id,
          name: wallet.name,
        },

        amountInvested: tradeAmount,
        positionCost: tradeEntryCost,
        marginDebt: tradeMarginDebt,
        quantity: tradeQuantity,

        averageEntryPrice: tradeEntryCost / tradeQuantity,

        performance: {
          currentBaseValue,
          currentPrice: tradePrice,
          currentValue,
          extra: tradeExtra,

          totalReturn: unrealizedReturn,

          totalReturnPercent:
            tradeAmount > 0 ? (unrealizedReturn / tradeAmount) * 100 : 0,

          todayReturn: 0,
          todayReturnPercent: 0,
          todayMarketReturn: 0,
          todayExtra: 0,
          todayStartValue: currentBaseValue,
          todayStartDate: new Date(),
          previousClose: tradePrice,
        },

        status: "open",
        fullname,
        partialCloses: [],
        tradeIds: trade._id ? [trade._id] : [],

        history: [
          {
            action: "create",
            tradeId: trade._id,
            quantity: tradeQuantity,
            amount: tradeAmount,
            positionAmount: tradeEntryCost,
            marginDebt: tradeMarginDebt,
            price: tradePrice,
            extra: tradeExtra,
            timestamp: new Date(),
          },
        ],
      };

      const [createdPosition] = await Position.create(
        [positionData],
        session ? { session } : {},
      );

      position = createdPosition;
    }

    if (redistributeTradeExtra) {
      await redistributeTradeExtra(position, session);
    }

    return position;
  }
}

module.exports = new PositionShortService();
