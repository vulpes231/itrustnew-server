const { CustomError } = require("../../../utils/utils");
const positionAccountingService = require("./positionAccountingService");

class PositionSellService {
  async execute(trade, position, session = null, redistributeTradeExtra) {
    const { execution, extra } = trade;

    const accounting = positionAccountingService;

    const toNumber = accounting.toNumber.bind(accounting);
    const getEntryCost = accounting.getEntryCost.bind(accounting);

    if (!position) {
      throw new CustomError("No open position found for this asset", 400);
    }

    if (!position.performance) position.performance = {};

    const oldQuantity = toNumber(position.quantity, 0);
    const oldPrincipal = toNumber(position.amountInvested, 0);
    const oldDebt = toNumber(position.marginDebt, 0);
    const oldExtra = toNumber(position.performance.extra, 0);

    const sellQuantity = toNumber(execution.quantity);
    const sellPrice = toNumber(execution.price);

    if (
      oldQuantity <= 0 ||
      oldPrincipal < 0 ||
      oldDebt < 0 ||
      oldExtra < 0 ||
      !Number.isFinite(sellQuantity) ||
      sellQuantity <= 0 ||
      sellQuantity > oldQuantity + 0.000001 ||
      !Number.isFinite(sellPrice) ||
      sellPrice <= 0
    ) {
      throw new CustomError("Invalid sell values!", 400);
    }

    const oldCost = await getEntryCost(position, sellPrice, session);

    if (!Number.isFinite(oldCost) || oldCost <= 0) {
      throw new CustomError("Unable to determine position entry cost!", 400);
    }

    const quantityRatio = Math.min(sellQuantity / oldQuantity, 1);

    const isFullClose = quantityRatio >= 1 - 0.000001;

    const actualSellQuantity = isFullClose ? oldQuantity : sellQuantity;

    const sellMarketValue = actualSellQuantity * sellPrice;

    const suppliedMarketValue = toNumber(execution.positionAmount, NaN);

    // positionAmount on a sell record means market value closed.
    if (
      Number.isFinite(suppliedMarketValue) &&
      Math.abs(suppliedMarketValue - sellMarketValue) >
        Math.max(0.01, sellMarketValue * 0.000001)
    ) {
      throw new CustomError(
        "Sell market value does not match quantity and price!",
        400,
      );
    }

    // Prefer exact amounts recorded by closeTradeOrder.
    // Use quantity-based proportions for legacy sell records.
    const principalClosed = toNumber(
      execution.amount,
      oldPrincipal * quantityRatio,
    );

    const costClosed = toNumber(
      execution.positionCost,
      oldCost * quantityRatio,
    );

    const debtClosed = toNumber(execution.marginDebt, oldDebt * quantityRatio);

    const extraClosed = toNumber(extra, oldExtra * quantityRatio);

    const tolerance = 0.0001;

    if (
      principalClosed < 0 ||
      costClosed < 0 ||
      debtClosed < 0 ||
      extraClosed < 0 ||
      principalClosed > oldPrincipal + tolerance ||
      costClosed > oldCost + tolerance ||
      debtClosed > oldDebt + tolerance ||
      extraClosed > oldExtra + tolerance
    ) {
      throw new CustomError(
        "Closed accounting amounts exceed the remaining position!",
        400,
      );
    }

    const remainingQuantity = isFullClose
      ? 0
      : Math.max(0, oldQuantity - actualSellQuantity);

    const remainingPrincipal = isFullClose
      ? 0
      : Math.max(0, oldPrincipal - principalClosed);

    const remainingCost = isFullClose ? 0 : Math.max(0, oldCost - costClosed);

    const remainingDebt = isFullClose ? 0 : Math.max(0, oldDebt - debtClosed);

    const remainingExtra = isFullClose
      ? 0
      : Math.max(0, oldExtra - extraClosed);

    const remainingRatio = isFullClose ? 0 : 1 - quantityRatio;

    const previousTodayMarketReturn = toNumber(
      position.performance.todayMarketReturn,
      0,
    );

    const previousTodayExtra = toNumber(position.performance.todayExtra, 0);

    const remainingTodayMarketReturn =
      previousTodayMarketReturn * remainingRatio;

    const remainingTodayExtra = previousTodayExtra * remainingRatio;

    const remainingBaseValue = remainingQuantity * sellPrice;

    const realizedProfit = sellMarketValue - costClosed + extraClosed;

    const closedAt = new Date();

    position.quantity = remainingQuantity;
    position.amountInvested = remainingPrincipal;
    position.positionCost = remainingCost;
    position.marginDebt = remainingDebt;

    position.averageEntryPrice =
      remainingQuantity > 0 ? remainingCost / remainingQuantity : 0;

    position.performance.currentPrice = sellPrice;
    position.performance.currentBaseValue = remainingBaseValue;
    position.performance.currentValue = remainingBaseValue + remainingExtra;

    position.performance.extra = remainingExtra;
    position.performance.todayMarketReturn = remainingTodayMarketReturn;

    position.performance.todayExtra = remainingTodayExtra;

    position.performance.todayReturn =
      remainingTodayMarketReturn + remainingTodayExtra;

    position.performance.todayReturnPercent =
      remainingPrincipal > 0
        ? (position.performance.todayReturn / remainingPrincipal) * 100
        : 0;

    if (isFullClose) {
      position.status = "closed";
      position.closedAt = closedAt;

      const cumulativeRealizedProfit = previousRealizedProfit + realizedProfit;

      const cumulativeClosedPrincipal =
        previousClosedPrincipal + principalClosed;

      position.performance.totalReturn = cumulativeRealizedProfit;

      position.performance.totalReturnPercent =
        cumulativeClosedPrincipal > 0
          ? (cumulativeRealizedProfit / cumulativeClosedPrincipal) * 100
          : 0;

      position.performance.todayMarketReturn = 0;
      position.performance.todayExtra = 0;
      position.performance.todayReturn = 0;
      position.performance.todayReturnPercent = 0;
    } else {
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

    const previousRealizedProfit =
      position.partialCloses?.reduce(
        (sum, item) => sum + (Number(item.profitLossClosed) || 0),
        0,
      ) || 0;

    const previousClosedPrincipal =
      position.partialCloses?.reduce(
        (sum, item) => sum + (Number(item.principalClosed) || 0),
        0,
      ) || 0;

    position.partialCloses.push({
      percentClosed: Number(
        ((actualSellQuantity / oldQuantity) * 100).toFixed(4),
      ),

      quantityClosed: actualSellQuantity,
      principalClosed,
      positionCostClosed: costClosed,
      marginDebtClosed: debtClosed,
      marketValueClosed: sellMarketValue,
      extraClosed,

      proceeds: sellMarketValue + extraClosed,
      marginDebtRepaid: debtClosed,
      netWalletCredit: sellMarketValue + extraClosed - debtClosed,

      marketProfitClosed: sellMarketValue - costClosed,
      profitLossClosed: realizedProfit,
      closedAt,

      remainingQuantity,
      remainingPrincipal,
      remainingPositionCost: remainingCost,
      remainingMarginDebt: remainingDebt,
      remainingExtra,

      remainingProfitLoss: isFullClose
        ? 0
        : remainingBaseValue - remainingCost + remainingExtra,

      priceAtClose: sellPrice,
    });

    if (!position.history) position.history = [];

    position.history.push({
      action: isFullClose ? "close" : "remove",
      tradeId: trade._id,
      quantity: actualSellQuantity,
      amount: principalClosed,
      positionAmount: sellMarketValue,
      marginDebt: debtClosed,
      price: sellPrice,
      extra: extraClosed,
      profitLoss: realizedProfit,
      timestamp: closedAt,
    });

    await position.save(session ? { session } : {});

    // Redistribute only remaining bonus after partial closure.
    if (!isFullClose && redistributeTradeExtra) {
      await redistributeTradeExtra(position, session);
    }

    return position;
  }
}

module.exports = new PositionSellService();
