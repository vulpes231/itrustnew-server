const mongoose = require("mongoose");

const Schema = mongoose.Schema;

const orderSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    asset: {
      assetId: {
        type: Schema.Types.ObjectId,
        ref: "Asset",
        required: true,
      },
      name: String,
      symbol: String,
      img: String,
    },

    wallet: {
      id: {
        type: Schema.Types.ObjectId,
        ref: "Wallet",
        required: true,
      },
      name: String,
      slug: String,
    },

    planId: {
      type: Schema.Types.ObjectId,
      ref: "Autoplan",
      default: null,
    },

    assetType: {
      type: String,
      enum: ["stock", "crypto", "etf"],
      required: true,
    },

    orderType: {
      type: String,
      enum: ["buy", "sell"],
      default: "buy",
      required: true,
    },

    executionType: {
      type: String,
      enum: ["limit"],
      default: "limit",
      required: true,
    },

    amount: {
      type: Number,
      required: true,
      min: 0,
    },

    extra: {
      type: Number,
      default: 0,
    },

    interval: {
      type: String,
      required: true,
    },

    targets: {
      entryPoint: {
        type: Number,
        required: true,
      },
      stopLoss: {
        type: Number,
        required: true,
      },
      takeProfit: {
        type: Number,
        required: true,
      },
    },

    status: {
      type: String,
      enum: ["pending", "processing", "executed", "cancelled", "expired"],
      default: "pending",
      index: true,
    },

    reservedAmount: {
      type: Number,
      required: true,
    },

    tradeId: {
      type: Schema.Types.ObjectId,
      ref: "Trade",
      default: null,
    },

    orderDates: {
      placedAt: {
        type: Date,
        default: Date.now,
      },
      executedAt: {
        type: Date,
        default: null,
      },
      cancelledAt: {
        type: Date,
        default: null,
      },
      expiresAt: {
        type: Date,
        default: null,
      },
    },
  },
  {
    timestamps: true,
  },
);

orderSchema.index({ status: 1, executionType: 1, createdAt: 1 });
orderSchema.index({ userId: 1, status: 1, createdAt: -1 });
orderSchema.index({ "asset.assetId": 1, status: 1 });

module.exports = mongoose.model("Order", orderSchema);
