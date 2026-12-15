const Order = require("../../models/Order");
const Wallet = require("../../models/Wallet");
const { CustomError } = require("../../utils/utils");
const mongoose = require("mongoose");
const Trade = require("../../models/Trade");
const Asset = require("../../models/Asset");
const User = require("../../models/User");

const positionService = require("./positionService");
const walletSnapshotService = require("./walletSnapshotService");
const portfolioService = require("./portfolioService");

const tradeBuyAccountingService = require("../trading/trades/tradeBuyAccountingService");
const tradeBuyDataBuilder = require("../trading/trades/tradeBuyDataBuilder");

class LimitOrderService {
  async place({
    userId,
    asset,
    wallet,
    planId,
    amount,
    extra,
    interval,
    entry,
    sl,
    tp,
    orderType = "buy",
    session,
  }) {
    const principal = Number(amount);
    const parsedExtra = Number(extra);

    if (!["buy", "sell"].includes(orderType)) {
      throw new CustomError("Invalid order type!", 400);
    }

    if (!Number.isFinite(principal) || principal <= 0) {
      throw new CustomError("Invalid trade amount!", 400);
    }

    if (!Number.isFinite(parsedExtra) || parsedExtra < 0) {
      throw new CustomError("Invalid bonus amount!", 400);
    }

    const entryPoint = Number(entry);
    const stopLoss = Number(sl);
    const takeProfit = Number(tp);

    if (
      !Number.isFinite(entryPoint) ||
      entryPoint <= 0 ||
      !Number.isFinite(stopLoss) ||
      stopLoss <= 0 ||
      !Number.isFinite(takeProfit) ||
      takeProfit <= 0 ||
      typeof interval !== "string" ||
      !interval.trim()
    ) {
      throw new CustomError("Invalid limit order details!", 400);
    }

    if (orderType === "buy") {
      if (stopLoss >= entryPoint || takeProfit <= entryPoint) {
        throw new CustomError(
          "Buy limit orders require stop-loss below entry and take-profit above entry!",
          400,
        );
      }
    } else {
      if (stopLoss <= entryPoint || takeProfit >= entryPoint) {
        throw new CustomError(
          "Sell limit orders require stop-loss above entry and take-profit below entry!",
          400,
        );
      }
    }

    // Atomically debit available balance.
    const updatedWallet = await Wallet.findOneAndUpdate(
      {
        _id: wallet._id,
        userId,
        isLocked: { $ne: true },
        "balance.available": { $gte: principal },
      },
      {
        $inc: {
          "balance.available": -principal,
        },
      },
      {
        new: true,
        session,
      },
    );

    if (!updatedWallet) {
      const currentWallet = await Wallet.findById(wallet._id).session(session);

      if (!currentWallet) {
        throw new CustomError("Wallet not found!", 404);
      }

      if (currentWallet.isLocked) {
        throw new CustomError(currentWallet.lockedMessage, 403);
      }

      throw new CustomError("Insufficient funds!", 400);
    }

    const orderData = {
      userId,

      asset: {
        assetId: asset._id,
        name: asset.name,
        symbol: asset.symbol,
        img: asset.imageUrl,
      },

      wallet: {
        id: updatedWallet._id,
        name: updatedWallet.name,
        slug: updatedWallet.slug,
      },

      planId: planId || null,
      assetType: asset.type,

      orderType,
      executionType: "limit",

      amount: principal,
      extra: parsedExtra,

      interval: interval.trim(),

      targets: {
        entryPoint,
        stopLoss,
        takeProfit,
      },

      reservedAmount: principal,
    };

    const [order] = await Order.create([orderData], {
      session,
    });

    return {
      order,
      wallet: updatedWallet,
    };
  }

  async claimForExecution({ orderId, assetId, currentPrice, session }) {
    if (!session) {
      throw new CustomError("A transaction session is required!", 500);
    }

    const price = Number(currentPrice);

    if (!Number.isFinite(price) || price <= 0) {
      throw new CustomError("Invalid execution price!", 400);
    }

    return Order.findOneAndUpdate(
      {
        _id: orderId,
        "asset.assetId": assetId,
        executionType: "limit",
        status: "pending",

        $or: [
          {
            orderType: "buy",
            "targets.entryPoint": { $gte: price },
          },
          {
            orderType: "sell",
            "targets.entryPoint": { $lte: price },
          },
        ],
      },
      {
        $set: {
          status: "processing",
        },
      },
      {
        new: true,
        session,
        runValidators: true,
      },
    );
  }

  async findEligibleOrders({ assetId, currentPrice, session = null }) {
    const price = Number(currentPrice);

    if (!assetId || !Number.isFinite(price) || price <= 0) {
      throw new CustomError("Invalid order lookup parameters!", 400);
    }

    let query = Order.find({
      "asset.assetId": assetId,
      executionType: "limit",
      status: "pending",

      $or: [
        {
          orderType: "buy",
          "targets.entryPoint": { $gte: price },
        },
        {
          orderType: "sell",
          "targets.entryPoint": { $lte: price },
        },
      ],
    }).sort({ createdAt: 1 });

    if (session) {
      query = query.session(session);
    }

    return query;
  }

  async processEligibleOrders(updatedAssets) {
    if (!Array.isArray(updatedAssets) || updatedAssets.length === 0) {
      return [];
    }

    // Deduplicate assets and retain their latest successfully updated prices.
    const assetPrices = new Map();

    for (const item of updatedAssets) {
      const assetId = item.assetId?.toString();
      const currentPrice = Number(item.currentPrice);

      if (!assetId || !Number.isFinite(currentPrice) || currentPrice <= 0) {
        continue;
      }

      assetPrices.set(assetId, currentPrice);
    }

    if (assetPrices.size === 0) {
      return [];
    }

    const entries = [...assetPrices.entries()];
    const eligibleOrders = [];

    // Keep each query manageable when many assets are updated.
    const BATCH_SIZE = 100;

    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const batch = entries.slice(i, i + BATCH_SIZE);

      const conditions = batch.map(([assetId, currentPrice]) => ({
        "asset.assetId": assetId,
        executionType: "limit",
        status: "pending",

        $or: [
          {
            orderType: "buy",
            "targets.entryPoint": { $gte: currentPrice },
          },
          {
            orderType: "sell",
            "targets.entryPoint": { $lte: currentPrice },
          },
        ],
      }));

      const orders = await Order.find({
        $or: conditions,
      })
        .sort({ createdAt: 1 })
        .lean();

      for (const order of orders) {
        const assetId = order.asset.assetId.toString();

        eligibleOrders.push({
          order,
          currentPrice: assetPrices.get(assetId),
        });
      }
    }

    return eligibleOrders;
  }

  async executeEligibleOrders(updatedAssets) {
    const eligibleOrders = await this.processEligibleOrders(updatedAssets);

    if (!eligibleOrders.length) {
      return [];
    }

    const results = [];

    for (const { order, currentPrice } of eligibleOrders) {
      try {
        const result = await this.executeOrder({
          orderId: order._id,
          assetId: order.asset.assetId,
          currentPrice,
        });

        results.push({
          orderId: order._id,
          ...result,
        });

        console.log(`[LIMIT ORDER] ${order._id}: ${result.status}`);
      } catch (error) {
        console.error(
          `[LIMIT ORDER] Failed to process ${order._id}:`,
          error.message,
        );

        results.push({
          orderId: order._id,
          status: "failed",
          error: error.message,
        });
      }
    }

    return results;
  }

  async cancelAndRefund({ order, session }) {
    if (!session) {
      throw new CustomError("A transaction session is required!", 500);
    }

    const refundAmount = Number(order.reservedAmount);

    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      throw new CustomError("Invalid order reservation amount!", 400);
    }

    // Only a processing order can be cancelled by this operation.
    const cancelledOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        status: "processing",
      },
      {
        $set: {
          status: "cancelled",
          "orderDates.cancelledAt": new Date(),
        },
      },
      {
        new: true,
        session,
        runValidators: true,
      },
    );

    if (!cancelledOrder) {
      throw new CustomError("Order is no longer processing!", 409);
    }

    // Refund available balance only. Total remains unchanged.
    const updatedWallet = await Wallet.findOneAndUpdate(
      {
        _id: order.wallet.id,
        userId: order.userId,
      },
      {
        $inc: {
          "balance.available": refundAmount,
        },
      },
      {
        new: true,
        session,
      },
    );

    if (!updatedWallet) {
      throw new CustomError("Wallet not found during order refund!", 404);
    }

    return {
      order: cancelledOrder,
      wallet: updatedWallet,
      refundedAmount: refundAmount,
    };
  }

  async executeOrder({ orderId, assetId, currentPrice }) {
    const price = Number(currentPrice);

    if (!Number.isFinite(price) || price <= 0) {
      throw new CustomError("Invalid execution price!", 400);
    }

    const session = await mongoose.startSession();
    session.startTransaction();

    try {
      // Atomically claim the pending order.
      const order = await this.claimForExecution({
        orderId,
        assetId,
        currentPrice: price,
        session,
      });

      if (!order) {
        await session.abortTransaction();

        return {
          status: "skipped",
          reason: "Order is no longer eligible for execution",
        };
      }

      const stopLoss = Number(order.targets.stopLoss);

      const stopLossTriggered =
        order.orderType === "buy" ? price <= stopLoss : price >= stopLoss;

      if (stopLossTriggered) {
        const result = await this.cancelAndRefund({
          order,
          session,
        });

        await session.commitTransaction();

        return {
          status: "cancelled",
          order: result.order,
          refundedAmount: result.refundedAmount,
        };
      }

      // Load the documents required to create the Trade.
      const [user, asset, userWallet] = await Promise.all([
        User.findById(order.userId).session(session),
        Asset.findById(order.asset.assetId).session(session),
        Wallet.findOne({
          _id: order.wallet.id,
          userId: order.userId,
          isLocked: { $ne: true },
        }).session(session),
      ]);

      if (!user) {
        throw new CustomError("User not found!", 404);
      }

      if (!asset) {
        throw new CustomError("Asset not found!", 404);
      }

      if (!userWallet) {
        throw new CustomError("Wallet not found!", 404);
      }

      const buyExecution = tradeBuyAccountingService.calculateBuyExecution({
        amount: order.reservedAmount,
        currentPrice: price,
        extra: order.extra,
        executionType: "limit",
      });

      const {
        currentPrice,
        quantity,
        principal,
        positionAmount,
        positionCost,
        marginDebt,
        leverageMultiplier,
        leveragedExtra,
      } = buyExecution;

      // Do not debit the wallet again here.
      const tradeData = tradeBuyDataBuilder.build({
        userId: order.userId,
        asset,
        planId: order.planId,
        userWallet,
        currentPrice,
        quantity,
        principal,
        positionAmount,
        positionCost,
        marginDebt,
        interval: order.interval,
        executionType: "limit",
        leverageMultiplier,
        leveragedExtra,
        tp: order.targets.takeProfit,
        sl: order.targets.stopLoss,
        entry: order.targets.entryPoint,
        exit: undefined,
        user,
        positionSide: order.orderType === "sell" ? "short" : "long",
      });

      const [createdTrade] = await Trade.create([tradeData], {
        session,
      });

      const createdExecution =
        typeof createdTrade.execution.toObject === "function"
          ? createdTrade.execution.toObject()
          : createdTrade.execution;

      const buyTradeForPosition = {
        _id: createdTrade._id,
        userId: createdTrade.userId,
        asset: createdTrade.asset,
        orderType: "buy",
        positionSide: order.orderType === "sell" ? "short" : "long",

        execution: {
          ...createdExecution,
          price: currentPrice,
        },

        performance: createdTrade.performance,
        wallet: createdTrade.wallet,
        planId: createdTrade.planId,
        fullname: createdTrade.fullname,
        assetType: createdTrade.assetType,
        extra: createdTrade.extra,
      };

      await positionService.updatePosition(buyTradeForPosition, session);

      const snapshotReason =
        order.orderType === "sell" ? "trade_short_open" : "trade_buy";

      await portfolioService.createPortfolioSnapshot(
        createdTrade.userId,
        snapshotReason,
        {
          tradeId: createdTrade._id,
          assetSymbol: createdTrade.asset.symbol,
        },
        session,
      );

      await walletSnapshotService.createWalletSnapshot(
        createdTrade.wallet.id,
        snapshotReason,
        {
          tradeId: createdTrade._id,
          assetSymbol: createdTrade.asset.symbol,
        },
        session,
      );

      // Mark the original Order as executed and link its Trade.
      const executedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          status: "processing",
        },
        {
          $set: {
            status: "executed",
            tradeId: createdTrade._id,
            "orderDates.executedAt": new Date(),
          },
        },
        {
          new: true,
          session,
          runValidators: true,
        },
      );

      if (!executedOrder) {
        throw new CustomError("Failed to finalize limit order execution!", 409);
      }

      await session.commitTransaction();

      return {
        status: "executed",
        order: executedOrder,
        trade: createdTrade,
      };
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }

      throw error;
    } finally {
      await session.endSession();
    }
  }
}

module.exports = new LimitOrderService();
