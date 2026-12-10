const Trade = require("../../../models/Trade");

// Trade

class PositionAccountingService {
  toNumber(value, fallback = NaN) {
    if (value === null || value === undefined || value === "") {
      return fallback;
    }

    const number = Number(value);

    return Number.isFinite(number) ? number : fallback;
  }

  round(value, decimals = 4) {
    return Number(Number(value).toFixed(decimals));
  }

  async getEntryCost(position, fallbackPrice, session = null, options = {}) {
    const { includeClosedTrades = false, fallbackToPrincipal = false } =
      options;

    const quantity = this.toNumber(position.quantity, 0);
    const storedCost = this.toNumber(position.positionCost, 0);
    const averagePrice = this.toNumber(position.averageEntryPrice, 0);

    if (storedCost > 0) return storedCost;

    if (averagePrice > 0 && quantity > 0) {
      return quantity * averagePrice;
    }

    const tradeIds = position.tradeIds || [];

    if (tradeIds.length) {
      const tradeQuery = {
        _id: { $in: tradeIds },
        orderType: "buy",
      };

      // Preserve the existing default behavior for buy/sell services.
      if (!includeClosedTrades) {
        tradeQuery.status = "open";
      }

      let query = Trade.find(tradeQuery);

      if (session) query = query.session(session);

      const originalTrades = await query;

      let costTotal = 0;
      let quantityTotal = 0;

      for (const trade of originalTrades) {
        const tradeQty = this.toNumber(trade.execution?.quantity, 0);

        if (tradeQty <= 0) continue;

        const savedCost = this.toNumber(trade.execution?.positionCost, 0);

        const savedExposure = this.toNumber(trade.execution?.positionAmount, 0);

        const entryPrice = this.toNumber(trade.execution?.price, 0);

        const principal = this.toNumber(trade.execution?.amount, 0);

        const tradeCost =
          savedCost > 0
            ? savedCost
            : savedExposure > 0
              ? savedExposure
              : entryPrice > 0
                ? tradeQty * entryPrice
                : fallbackToPrincipal && principal > 0
                  ? principal
                  : 0;

        if (!Number.isFinite(tradeCost) || tradeCost <= 0) {
          continue;
        }

        costTotal += tradeCost;
        quantityTotal += tradeQty;
      }

      if (costTotal > 0 && quantityTotal > 0 && quantity > 0) {
        return (costTotal / quantityTotal) * quantity;
      }
    }

    if (quantity > 0 && fallbackPrice > 0) {
      return quantity * fallbackPrice;
    }

    return 0;
  }
}

module.exports = new PositionAccountingService();
