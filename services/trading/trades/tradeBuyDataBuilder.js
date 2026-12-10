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
  }) {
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
      orderType: "buy",

      wallet: {
        id: userWallet._id,
        name: userWallet.name,
        slug: userWallet.slug,
      },

      execution: {
        price: currentPrice,
        quantity,

        // User-funded capital.
        amount: principal,

        // Gross exposure at entry. Keep this as historical entry data.
        positionAmount,

        // Actual entry cost basis.
        positionCost,

        marginDebt,
        interval: interval || null,
        type: executionType,
        leverage: leverageMultiplier,
      },

      performance: {
        currentValue: Number((positionAmount + leveragedExtra).toFixed(4)),
        currentBaseValue: positionAmount,
        totalReturn: leveragedExtra,

        totalReturnPercent: Number(
          ((leveragedExtra / principal) * 100).toFixed(4),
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
