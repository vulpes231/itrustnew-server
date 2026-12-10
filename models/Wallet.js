const mongoose = require("mongoose");

const Schema = mongoose.Schema;

const walletSchema = new Schema(
  {
    name: {
      type: String,
    },
    slug: {
      type: String,
    },
    balance: {
      total: { type: Number, default: 0 },
      available: { type: Number, default: 0 },
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    dailyProfit: {
      type: Number,
      default: 0,
    },
    dailyProfitPercent: {
      type: Number,
      default: 0,
    },
    marginDebt: {
      type: Number,
      default: 0,
    },
    buyPower: {
      type: Number,
      default: 0,
    },
    maxLeverage: {
      type: Number,
      default: 1,
    },
    totalInvested: {
      type: Number,
      default: 0,
    },
    totalProfitLoss: {
      type: Number,
      default: 0,
    },
    isLocked: {
      type: Boolean,
      default: false,
    },
    lockedMessage: {
      type: String,
      default: "Account locked. Contact support for more information.",
    },
  },
  { timestamps: true },
);

const Wallet = mongoose.model("Wallet", walletSchema);
module.exports = Wallet;
