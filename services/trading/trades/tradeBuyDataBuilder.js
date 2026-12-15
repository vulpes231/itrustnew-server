class TradeBuyDataBuilder {
  build({
    userId,
    asset,
    planId,
    userWallet,
    currentPrice,
    quantity,
    principal,
    positionAmount,
    positionCost,
    marginDebt,
    interval,
    executionType,
    leverageMultiplier,
    leveragedExtra,
    tp,
    sl,
    entry,
    exit,
    user,
    positionSide = "long",
  }) {
    const isShort = positionSide === "short";

    if (!["long", "short"].includes(positionSide)) {
      throw new Error("Invalid position side!");
    }

    const initialBaseValue = isShort ? quantity * currentPrice : positionAmount;

    const initialReturn = isShort
      ? positionCost - initialBaseValue + leveragedExtra
      : leveragedExtra;

    return {
      userId,

      asset: {
        assetId: asset._id,
        name: asset.name,
        symbol: asset.symbol,
        img: asset.imageUrl,
      },

      planId: planId || null,
      assetType: asset.type,
      orderType: isShort ? "sell" : "buy",
      positionSide,

      wallet: {
        id: userWallet._id,
        name: userWallet.name,
        slug: userWallet.slug,
      },

      execution: {
        price: currentPrice,
        quantity,
        amount: principal,
        positionAmount,
        positionCost,
        marginDebt,
        interval: interval || null,
        type: executionType,
        leverage: leverageMultiplier,
      },

      performance: {
        currentValue: Number((initialBaseValue + leveragedExtra).toFixed(4)),
        currentBaseValue: initialBaseValue,
        totalReturn: initialReturn,

        totalReturnPercent: Number(
          ((initialReturn / principal) * 100).toFixed(4),
        ),

        todayReturn: 0,
        todayReturnPercent: 0,
      },

      extra: leveragedExtra,

      targets: {
        takeProfit: tp || null,
        stopLoss: sl || null,
        entryPoint: entry || null,
        exitPoint: exit || null,
      },

      fullname: user.fullName,
    };
  }
}

module.exports = new TradeBuyDataBuilder();
