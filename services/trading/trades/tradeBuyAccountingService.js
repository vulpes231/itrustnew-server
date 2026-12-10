const { CustomError } = require("../../../utils/utils");

class TradeBuyAccountingService {
  calculateBuyExecution({
    amount,
    currentPrice,
    extra,
    executionType,
    leverage,
  }) {
    const marginAmount = Number(amount);
    const parsedExtra = Number(extra);

    if (!Number.isFinite(marginAmount) || marginAmount <= 0) {
      throw new CustomError("Invalid trade amount!", 400);
    }

    if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
      throw new CustomError("Invalid asset price!", 400);
    }

    if (!Number.isFinite(parsedExtra) || parsedExtra < 0) {
      throw new CustomError("Invalid bonus amount!", 400);
    }

    const isLeveraged = executionType === "leverage";

    let leverageMultiplier = 1;

    if (isLeveraged) {
      leverageMultiplier = Number(leverage ?? 1);

      if (
        !Number.isFinite(leverageMultiplier) ||
        leverageMultiplier < 1 ||
        leverageMultiplier > 10
      ) {
        throw new CustomError("Invalid leverage amount!", 400);
      }
    }

    const principal = marginAmount;

    const requestedExposure = principal * leverageMultiplier;

    const quantity = Number((requestedExposure / currentPrice).toFixed(6));

    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new CustomError("Invalid trade quantity!", 400);
    }

    const positionCost = Number((quantity * currentPrice).toFixed(8));

    const positionAmount = positionCost;

    const marginDebt = Math.max(0, positionAmount - principal);

    const leveragedExtra = Number(parsedExtra.toFixed(4) * leverageMultiplier);

    return {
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
    };
  }

  debitWallet({ wallet, amount }) {
    wallet.balance.available = Number(wallet.balance.available) - amount;

    wallet.markModified("balance");

    return wallet;
  }
}

module.exports = new TradeBuyAccountingService();
