const { CustomError } = require("../../../utils/utils");

const positionAccountingService = require("./positionAccountingService");

class PositionPerformanceService {
  async updatePositionPerformance(position, currentPrice, session = null) {
    const price = Number(currentPrice);

    if (!Number.isFinite(price) || price <= 0) {
      throw new CustomError("Invalid current price!", 400);
    }

    const positionSide = position.positionSide || "long";
    const isShort = positionSide === "short";

    const quantity = Number(position.quantity ?? 0);
    const principal = Number(position.amountInvested ?? 0);
    const currentExtra = Number(position.performance?.extra ?? 0);

    if (
      !Number.isFinite(quantity) ||
      quantity < 0 ||
      !Number.isFinite(principal) ||
      principal < 0 ||
      !Number.isFinite(currentExtra) ||
      currentExtra < 0
    ) {
      throw new CustomError("Position has invalid performance values!", 400);
    }

    let positionCost = await positionAccountingService.getEntryCost(
      position,
      price,
      session,
      {
        includeClosedTrades: true,
        fallbackToPrincipal: true,
      },
    );

    // Preserve the legacy last-resort fallback.
    if ((!Number.isFinite(positionCost) || positionCost <= 0) && quantity > 0) {
      positionCost = quantity * price;
    }

    if (quantity > 0 && (!Number.isFinite(positionCost) || positionCost <= 0)) {
      throw new CustomError("Unable to determine position entry cost!", 400);
    }

    const currentBaseValue = quantity * price;
    const currentValue = currentBaseValue + currentExtra;

    // Long profits when price rises; short profits when price falls.
    const marketProfit = isShort
      ? positionCost - currentBaseValue
      : currentBaseValue - positionCost;

    const totalReturn = marketProfit + currentExtra;

    const totalReturnPercent =
      principal > 0 ? (totalReturn / principal) * 100 : 0;

    const previousValue = Number(
      position.performance?.currentValue ?? currentValue,
    );

    const previousBaseValue = Number(
      position.performance?.currentBaseValue ?? currentBaseValue,
    );

    const previousTotalReturn = Number(
      position.performance?.totalReturn ?? totalReturn,
    );

    // For shorts, daily return follows the change in profit,
    // not the change in the cost of buying back the position.
    const todayReturn = isShort
      ? totalReturn - previousTotalReturn
      : currentValue -
        (Number.isFinite(previousValue) ? previousValue : currentValue);

    const todayReturnPercent = isShort
      ? principal > 0
        ? (todayReturn / principal) * 100
        : 0
      : previousValue > 0
        ? (todayReturn / previousValue) * 100
        : 0;

    if (!position.performance) {
      position.performance = {};
    }

    // Persist recovered cost basis.
    if (quantity > 0) {
      position.positionCost = positionCost;
      position.averageEntryPrice = positionCost / quantity;
    }

    position.performance.currentBaseValue = currentBaseValue;
    position.performance.currentValue = currentValue;
    position.performance.currentPrice = price;
    position.performance.extra = currentExtra;

    position.performance.totalReturn = totalReturn;
    position.performance.totalReturnPercent = totalReturnPercent;

    position.performance.todayReturn = todayReturn;
    position.performance.todayReturnPercent = todayReturnPercent;

    position.performance.todayMarketReturn = isShort
      ? (Number.isFinite(previousBaseValue)
          ? previousBaseValue
          : currentBaseValue) - currentBaseValue
      : currentBaseValue -
        (Number.isFinite(previousBaseValue)
          ? previousBaseValue
          : currentBaseValue);

    await position.save(session ? { session } : {});

    return position;
  }
}

module.exports = new PositionPerformanceService();
