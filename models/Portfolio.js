// models/PortfolioSnapshot.js
const mongoose = require("mongoose");

const portfolioSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: "User",
      index: true,
    },
    timestamp: {
      type: Date,
      required: true,
      index: true,
    },
    currentNetWorth: {
      type: Number,
      required: true,
      default: 0,
    },
    wallet: {
      name: { type: String },
      id: { type: mongoose.Schema.Types.ObjectId, ref: "Wallet" },
    },
    reason: {
      type: String,
      enum: [
        "account_creation",
        "deposit",
        "withdraw",
        "trade_buy",
        "trade_sell",
        "profit_loss",
        "extra_bonus",
        "cron_update",
        "manual_adjustment",
        "trade_short_open",
        "trade_short_close",
      ],
      required: true,
    },
    metadata: {
      transactionId: { type: mongoose.Schema.Types.ObjectId },
      assetSymbol: { type: String },
      tradeAmount: { type: Number },
      pnlAmount: { type: Number },
      // Actual effective date of the transaction
      effectiveAt: Date,
    },
  },
  {
    timestamps: true,
  },
);

portfolioSchema.index({ userId: 1, timestamp: -1 });

const Portfolio = mongoose.model("PortFolio", portfolioSchema);
module.exports = Portfolio;
