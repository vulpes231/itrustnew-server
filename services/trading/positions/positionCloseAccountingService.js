const User = require("../../../models/User");
const {
  hasNoRemainingExposure,
} = require("../../../utils/trading/positionCalculation");
const { CustomError } = require("../../../utils/utils");

class PositionCloseAccountingService {
  calculateTradeClose({
    trade,
    currentPrice,
    closeRatio,
    remainingRatio,
    isFullClose,
    round,
  }) {
    const tradeQuantity = Number(trade.execution?.quantity);
    const tradePrincipal = Number(trade.execution?.amount);

    const tradeCost = Number(
      trade.execution?.positionCost ??
        trade.execution?.positionAmount ??
        trade.execution?.amount,
    );

    const tradeDebt = Number(trade.execution?.marginDebt ?? 0);
    const tradeBonus = Number(trade.extra ?? 0);

    const originalPositionAmount = Number(
      trade.execution?.positionAmount ?? tradeCost,
    );

    if (
      !Number.isFinite(tradeQuantity) ||
      tradeQuantity <= 0 ||
      !Number.isFinite(tradePrincipal) ||
      tradePrincipal < 0 ||
      !Number.isFinite(tradeCost) ||
      tradeCost < 0 ||
      !Number.isFinite(tradeDebt) ||
      tradeDebt < 0 ||
      !Number.isFinite(tradeBonus) ||
      tradeBonus < 0
    ) {
      throw new CustomError(
        `Invalid execution values for trade ${trade._id}`,
        400,
      );
    }

    const tradeBaseValue = tradeQuantity * currentPrice;

    // Apply the same close percentage to every accounting component.
    const actualQuantityRemaining = isFullClose
      ? 0
      : round(tradeQuantity * remainingRatio);

    const actualPrincipalRemaining = isFullClose
      ? 0
      : round(tradePrincipal * remainingRatio);

    const actualCostRemaining = isFullClose
      ? 0
      : round(tradeCost * remainingRatio);

    const actualDebtRemaining = isFullClose
      ? 0
      : round(tradeDebt * remainingRatio);

    const actualBaseRemaining = isFullClose
      ? 0
      : round(tradeBaseValue * remainingRatio);

    const actualExtraRemaining = isFullClose
      ? 0
      : round(tradeBonus * remainingRatio);

    const tradeQuantityClosed = round(tradeQuantity - actualQuantityRemaining);

    const tradePrincipalClosed = round(
      tradePrincipal - actualPrincipalRemaining,
    );

    const tradeCostClosed = round(tradeCost - actualCostRemaining);

    const tradeDebtClosed = round(tradeDebt - actualDebtRemaining);

    const tradeBaseClosed = round(tradeBaseValue - actualBaseRemaining);

    const tradeExtraClosed = round(tradeBonus - actualExtraRemaining);

    const positionSide = trade.positionSide || "long";
    const isShort = positionSide === "short";

    // Calculate realized P/L based on position direction.
    const marketProfit = isShort
      ? tradeCostClosed - tradeBaseClosed
      : tradeBaseClosed - tradeCostClosed;

    const tradeRealizedProfit = round(marketProfit + tradeExtraClosed);

    // Calculate the amount returned to the wallet.
    const tradeCashReturned = round(
      isShort
        ? tradePrincipalClosed + tradeRealizedProfit
        : tradeBaseClosed - tradeDebtClosed + tradeExtraClosed,
    );

    if (
      !Number.isFinite(tradeCashReturned) ||
      (!isShort && tradeCashReturned < -0.01) ||
      !Number.isFinite(tradeRealizedProfit)
    ) {
      throw new CustomError(
        `Invalid closing proceeds for trade ${trade._id}`,
        400,
      );
    }

    return {
      tradeQuantity,
      tradePrincipal,
      originalPositionAmount,

      actualQuantityRemaining,
      actualPrincipalRemaining,
      actualCostRemaining,
      actualDebtRemaining,
      actualBaseRemaining,
      actualExtraRemaining,

      tradeQuantityClosed,
      tradePrincipalClosed,
      tradeCostClosed,
      tradeDebtClosed,
      tradeBaseClosed,
      tradeExtraClosed,

      tradeCashReturned,
      tradeRealizedProfit,
    };
  }

  aggregateTradeCloses(tradeCloseResults, round) {
    const totals = tradeCloseResults.reduce(
      (acc, result) => {
        acc.quantityClosed += result.tradeQuantityClosed;
        acc.principalClosed += result.tradePrincipalClosed;
        acc.positionCostClosed += result.tradeCostClosed;
        acc.marginDebtRepaid += result.tradeDebtClosed;
        acc.baseValueClosed += result.tradeBaseClosed;
        acc.extraClosed += result.tradeExtraClosed;
        acc.cashReturned += result.tradeCashReturned;
        acc.realizedProfitLoss += result.tradeRealizedProfit;

        acc.remainingQuantity += result.actualQuantityRemaining;
        acc.remainingPrincipal += result.actualPrincipalRemaining;
        acc.remainingPositionCost += result.actualCostRemaining;
        acc.remainingMarginDebt += result.actualDebtRemaining;
        acc.remainingBaseValue += result.actualBaseRemaining;
        acc.remainingExtra += result.actualExtraRemaining;

        return acc;
      },
      {
        quantityClosed: 0,
        principalClosed: 0,
        positionCostClosed: 0,
        marginDebtRepaid: 0,
        baseValueClosed: 0,
        extraClosed: 0,
        cashReturned: 0,
        realizedProfitLoss: 0,

        remainingQuantity: 0,
        remainingPrincipal: 0,
        remainingPositionCost: 0,
        remainingMarginDebt: 0,
        remainingBaseValue: 0,
        remainingExtra: 0,
      },
    );

    // Preserve the existing 8-decimal rounding behavior.
    for (const key of Object.keys(totals)) {
      totals[key] = round(totals[key]);
    }

    return {
      ...totals,
      settledCash: round(totals.cashReturned),
      settledProfitLoss: totals.realizedProfitLoss,
    };
  }

  calculateRemainingPositionPerformance({
    currentPrice,
    remainingBaseValue,
    remainingPositionCost,
    remainingExtra,
    remainingPrincipal,
    todayMarketReturn,
    todayExtra,
    remainingRatio,
    positionSide = "long",
    round,
  }) {
    const isShort = positionSide === "short";

    const updatedTodayMarketReturn =
      (Number(todayMarketReturn) || 0) * remainingRatio;

    const updatedTodayExtra = (Number(todayExtra) || 0) * remainingRatio;

    const updatedTodayReturn = updatedTodayMarketReturn + updatedTodayExtra;

    const marketProfit = isShort
      ? remainingPositionCost - remainingBaseValue
      : remainingBaseValue - remainingPositionCost;

    const totalReturn = marketProfit + remainingExtra;

    return {
      currentPrice,
      currentBaseValue: remainingBaseValue,
      extra: remainingExtra,
      currentValue: remainingBaseValue + remainingExtra,

      totalReturn,
      totalReturnPercent:
        remainingPrincipal > 0
          ? round((totalReturn / remainingPrincipal) * 100)
          : 0,

      todayMarketReturn: updatedTodayMarketReturn,
      todayExtra: updatedTodayExtra,
      todayReturn: updatedTodayReturn,
      todayReturnPercent:
        remainingPrincipal > 0
          ? round((updatedTodayReturn / remainingPrincipal) * 100)
          : 0,
    };
  }

  applyPositionCloseState({
    position,
    isFullClose,
    remainingQuantity,
    remainingPrincipal,
    remainingPositionCost,
    remainingMarginDebt,
    remainingBaseValue,
    remainingExtra,
    now,
  }) {
    const noRemainingExposure =
      isFullClose ||
      hasNoRemainingExposure({
        quantity: remainingQuantity,
        principal: remainingPrincipal,
        positionCost: remainingPositionCost,
        marginDebt: remainingMarginDebt,
        currentBaseValue: remainingBaseValue,
        extra: remainingExtra,
      });

    if (noRemainingExposure) {
      position.status = "closed";
      position.closedAt = now;
      position.closeReason = "admin_close";

      position.quantity = 0;
      position.amountInvested = 0;
      position.positionCost = 0;
      position.marginDebt = 0;

      position.performance.currentBaseValue = 0;
      position.performance.currentValue = 0;
      position.performance.extra = 0;
    }

    return noRemainingExposure;
  }

  buildSellTradeRecord({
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
  }) {
    const positionSide = position.positionSide || "long";
    const isShort = positionSide === "short";

    return {
      userId: position.userId,
      asset: position.asset,
      positionSide,
      planId: position.planId,
      assetType: position.asset.type,

      // LONG closes with sell; SHORT closes with buy.
      orderType: isShort ? "buy" : "sell",

      wallet: position.wallet,

      execution: {
        price: currentPrice,
        quantity: quantityClosed,
        amount: principalClosed,
        positionAmount: baseValueClosed,
        positionCost: positionCostClosed,
        marginDebt: marginDebtRepaid,
        leverage: Number(position.leverage) || 1,
      },

      targets: {
        takeProfit: null,
        stopLoss: null,
        entryPoint: position.averageEntryPrice,
        exitPoint: currentPrice,
      },

      performance: {
        currentBaseValue: baseValueClosed,
        currentValue: baseValueClosed + extraClosed,
        currentPrice,
        totalReturn: settledProfitLoss,
        totalReturnPercent:
          principalClosed > 0
            ? round((settledProfitLoss / principalClosed) * 100)
            : 0,
        todayReturn: 0,
        todayReturnPercent: 0,
      },

      status: "closed",
      closedAt: now,
      closeReason: "admin_close",
      extra: extraClosed,
      fullname: position.fullname,
    };
  }

  calculateSettlementBalances({
    currentAvailable,
    currentTotal,
    settledCash,
    settledProfitLoss,
    isAutoPlan,
    currentMarginDebt,
    marginDebtRepaid,
    isShort = false,
  }) {
    settledCash = Number(settledCash);
    settledProfitLoss = Number(settledProfitLoss);

    if (!Number.isFinite(settledCash) || !Number.isFinite(settledProfitLoss)) {
      throw new CustomError("Invalid settlement amounts", 400);
    }
    const available = (Number(currentAvailable) || 0) + settledCash;

    const total = (Number(currentTotal) || 0) + settledProfitLoss;

    if (isAutoPlan && !isShort && available < -0.01) {
      throw new CustomError(
        "Auto-plan does not have sufficient funds to settle this close",
        409,
      );
    }

    const result = {
      available,
      total,
    };

    if (currentMarginDebt !== undefined) {
      result.marginDebt = Math.max(
        0,
        (Number(currentMarginDebt) || 0) - marginDebtRepaid,
      );
    }

    return result;
  }

  calculateCloseRatio({
    requestedAmount,
    positionQuantity,
    currentPrice,
    positionExtra,
    epsilon,
  }) {
    if (
      !Number.isFinite(positionQuantity) ||
      positionQuantity <= 0 ||
      !Number.isFinite(positionExtra) ||
      positionExtra < 0
    ) {
      throw new CustomError("Position has invalid accounting values", 400);
    }

    const positionBaseValue = positionQuantity * currentPrice;
    const totalPositionValue = positionBaseValue + positionExtra;

    if (!Number.isFinite(totalPositionValue) || totalPositionValue <= 0) {
      throw new CustomError("Position has no valid close value", 400);
    }

    if (requestedAmount > totalPositionValue + 0.01) {
      throw new CustomError(
        `Amount exceeds the current position value of ${totalPositionValue.toFixed(2)}`,
        400,
      );
    }

    const effectiveAmount = Math.min(requestedAmount, totalPositionValue);

    let closeRatio =
      effectiveAmount >= totalPositionValue - 0.01
        ? 1
        : effectiveAmount / totalPositionValue;

    if (closeRatio >= 1 - epsilon) {
      closeRatio = 1;
    }

    return {
      positionBaseValue,
      totalPositionValue,
      closeRatio,
      isFullClose: closeRatio === 1,
      remainingRatio: 1 - closeRatio,
    };
  }

  applyTradeClose({
    trade,
    tradeClose,
    currentPrice,
    closeRatio,
    remainingRatio,
    isFullClose,
    now,
    round,
  }) {
    const {
      tradePrincipal,
      originalPositionAmount,

      actualQuantityRemaining,
      actualPrincipalRemaining,
      actualCostRemaining,
      actualDebtRemaining,
      actualBaseRemaining,
      actualExtraRemaining,

      tradePrincipalClosed,
      tradeRealizedProfit,
    } = tradeClose;

    trade.performance = trade.performance ?? {};

    if (isFullClose) {
      trade.status = "closed";
      trade.closedAt = now;
      trade.closeReason = "admin_close";

      trade.execution.quantity = 0;
      trade.execution.amount = 0;
      trade.execution.positionCost = 0;
      trade.execution.marginDebt = 0;

      // Keep positionAmount as historical entry exposure.
      trade.execution.positionAmount = originalPositionAmount;

      trade.extra = 0;

      trade.performance.currentPrice = currentPrice;
      trade.performance.currentBaseValue = 0;
      trade.performance.currentValue = 0;
      trade.performance.todayMarketReturn = 0;
      trade.performance.todayExtra = 0;
      trade.performance.todayReturn = 0;
      trade.performance.todayReturnPercent = 0;
      trade.performance.totalReturn = tradeRealizedProfit;
      trade.performance.totalReturnPercent =
        tradePrincipal > 0
          ? round((tradeRealizedProfit / tradePrincipal) * 100)
          : 0;

      return {
        closedTradeId: trade._id,
      };
    }

    trade.execution.quantity = actualQuantityRemaining;
    trade.execution.amount = actualPrincipalRemaining;
    trade.execution.positionCost = actualCostRemaining;
    trade.execution.marginDebt = actualDebtRemaining;

    // Do not replace original entry exposure with remaining cost basis.
    trade.execution.positionAmount = originalPositionAmount;

    trade.extra = actualExtraRemaining;

    const positionSide = trade.positionSide || "long";
    const isShort = positionSide === "short";

    const marketProfit = isShort
      ? actualCostRemaining - actualBaseRemaining
      : actualBaseRemaining - actualCostRemaining;

    const remainingProfit = marketProfit + actualExtraRemaining;

    trade.performance.currentPrice = currentPrice;
    trade.performance.currentBaseValue = actualBaseRemaining;
    trade.performance.currentValue = actualBaseRemaining + actualExtraRemaining;
    trade.performance.totalReturn = round(remainingProfit);
    trade.performance.totalReturnPercent =
      actualPrincipalRemaining > 0
        ? round((remainingProfit / actualPrincipalRemaining) * 100)
        : 0;

    trade.performance.todayMarketReturn =
      (Number(trade.performance.todayMarketReturn) || 0) * remainingRatio;

    trade.performance.todayExtra =
      (Number(trade.performance.todayExtra) || 0) * remainingRatio;

    trade.performance.todayReturn =
      trade.performance.todayMarketReturn + trade.performance.todayExtra;

    trade.performance.todayReturnPercent =
      actualPrincipalRemaining > 0
        ? round(
            (trade.performance.todayReturn / actualPrincipalRemaining) * 100,
          )
        : 0;

    if (!Array.isArray(trade.partialCloses)) {
      trade.partialCloses = [];
    }

    trade.partialCloses.push({
      percentClosed: closeRatio * 100,
      principalClosed: tradePrincipalClosed,
      profitLossClosed: tradeRealizedProfit,
      closedAt: now,
      remainingPrincipal: actualPrincipalRemaining,
      remainingProfitLoss: round(remainingProfit),
    });

    return {
      closedTradeId: null,
    };
  }

  applyRemainingPositionState({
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
  }) {
    // Rebuild aggregate position values from its remaining open trades.
    position.quantity = remainingQuantity;
    position.amountInvested = remainingPrincipal;
    position.positionCost = remainingPositionCost;
    position.marginDebt = remainingMarginDebt;

    position.performance = position.performance ?? {};

    const remainingPerformance = this.calculateRemainingPositionPerformance({
      currentPrice,
      remainingBaseValue,
      remainingPositionCost,
      remainingExtra,
      remainingPrincipal,
      todayMarketReturn: position.performance.todayMarketReturn,
      todayExtra: position.performance.todayExtra,
      remainingRatio,
      positionSide: position.positionSide || "long",
      round,
    });

    Object.assign(position.performance, remainingPerformance);

    return position;
  }

  applyFullTradeClose({
    trade,
    currentPrice,
    tradeBaseValue,
    tradeExtra,
    tradeProfit,
    totalReturnPercent,
    closedAt,
  }) {
    trade.status = "closed";
    trade.closedAt = closedAt;

    trade.performance = {
      ...(trade.performance?.toObject?.() ?? trade.performance ?? {}),
      currentPrice,
      currentBaseValue: tradeBaseValue,
      currentValue: tradeBaseValue + tradeExtra,
      totalReturn: tradeProfit,
      totalReturnPercent,
    };

    trade.markModified("performance");

    return trade;
  }

  async applySettlement({
    isAutoPlan,
    position,
    wallet,
    settledCash,
    settledProfitLoss,
    marginDebtRepaid,
    session,
  }) {
    if (isAutoPlan) {
      const user = await User.findById(position.userId).session(session);

      if (!user) {
        throw new CustomError("User not found for auto-plan settlement", 404);
      }

      const activePlan = user.activePlans?.find(
        (plan) =>
          String(plan.planId) === String(position.planId) &&
          plan.status === "active",
      );

      if (!activePlan) {
        throw new CustomError("Active plan not found for this position", 409);
      }

      activePlan.balance = activePlan.balance ?? {};

      const settlement = this.calculateSettlementBalances({
        currentAvailable: activePlan.balance.available,
        currentTotal: activePlan.balance.total,
        settledCash,
        settledProfitLoss,
        isAutoPlan: true,
        isShort: position.positionSide === "short",
      });

      activePlan.balance.available = settlement.available;
      activePlan.balance.total = settlement.total;

      await user.save({ session });

      return;
    }

    wallet.balance = wallet.balance ?? {};

    const settlement = this.calculateSettlementBalances({
      currentAvailable: wallet.balance.available,
      currentTotal: wallet.balance.total,
      settledCash,
      settledProfitLoss,
      currentMarginDebt: wallet.marginDebt,
      marginDebtRepaid,
      isShort: position.positionSide === "short",
    });

    wallet.balance.available = settlement.available;
    wallet.balance.total = settlement.total;

    if (settlement.marginDebt !== undefined) {
      wallet.marginDebt = settlement.marginDebt;
    }

    await wallet.save({ session });
  }

  applyFullyLiquidatedPositionState({
    position,
    currentPrice,
    currentBaseValue,
    extra,
    realizedProfit,
    totalReturnPercent,
    closedAt,
  }) {
    position.status = "closed";
    position.closedAt = closedAt;

    position.performance = {
      ...(position.performance?.toObject?.() ?? position.performance ?? {}),
      currentPrice,
      currentBaseValue,
      currentValue: currentBaseValue + extra,
      totalReturn: realizedProfit,
      totalReturnPercent,
    };

    position.markModified("performance");

    return position;
  }
}

module.exports = new PositionCloseAccountingService();
