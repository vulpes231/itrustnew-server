const Position = require("../../models/Position");
const User = require("../../models/User");
const Wallet = require("../../models/Wallet");
const WalletSnapshot = require("../../models/WalletSnapshot");

const {
  getPositionValue,
  getPositionUnrealizedPnL,
} = require("../../utils/utils");

const { fetchPortfolioAccounts } = require("./walletService");

class WalletSnapshotService {
  async createWalletSnapshot(
    walletId,
    source = "manual_adjustment",
    metadata = {},
    session = null,
    userId = null,
  ) {
    let wallet;

    if (source === "cashout" || source === "contribution") {
      const user = await User.findById(userId).session(session).lean();

      if (!user) {
        throw new Error(`User not found: ${userId}`);
      }

      wallet = (user.savingsAccounts || []).find(
        (account) => account._id.toString() === walletId.toString(),
      );
    } else {
      wallet = await Wallet.findById(walletId).session(session).lean();
    }

    if (!wallet) {
      throw new Error(`Wallet not found: ${walletId}`);
    }

    const positions = await Position.find({
      "wallet.id": wallet._id,
      status: "open",
    })
      .session(session)
      .lean();

    const cashValue = Number(wallet.balance?.total) || 0;

    const positionValue = positions.reduce(
      (sum, position) => sum + getPositionValue(position),
      0,
    );

    const totalInvested = positions.reduce(
      (sum, position) => sum + (Number(position.amountInvested) || 0),
      0,
    );

    const unrealizedPnL = positions.reduce(
      (sum, position) => sum + getPositionUnrealizedPnL(position),
      0,
    );

    const totalValue = cashValue + positionValue;

    const finalUserId = wallet.userId || userId;

    if (!finalUserId) {
      throw new Error(`Could not determine userId for wallet ${walletId}`);
    }

    const snapshotAt = metadata.timestamp
      ? new Date(metadata.timestamp)
      : new Date();

    if (Number.isNaN(snapshotAt.getTime())) {
      throw new Error("Invalid wallet snapshot timestamp");
    }

    // Prevent duplicate snapshots at the exact same timestamp
    const existing = await WalletSnapshot.findOne({
      walletId: wallet._id,
      snapshotAt,
    }).session(session);

    if (existing) {
      existing.cashValue = cashValue;
      existing.positionValue = positionValue;
      existing.totalValue = totalValue;
      existing.totalInvested = totalInvested;
      existing.unrealizedPnL = unrealizedPnL;
      existing.source = source;
      existing.metadata = { ...existing.metadata, ...metadata };
      await existing.save({ session });
      return existing;
    }

    const [snapshot] = await WalletSnapshot.create(
      [
        {
          userId: finalUserId,
          walletId: wallet._id,
          walletName: wallet.name,
          cashValue,
          positionValue,
          totalValue,
          totalInvested,
          unrealizedPnL,
          source,
          metadata,
          snapshotAt,
        },
      ],
      { session },
    );

    return snapshot;
  }

  // Adjust existing wallet snapshots affected by a backdated transaction.
  async adjustHistoricalSnapshots(
    walletId,
    effectiveAt,
    recordedAt,
    amount,
    type,
    session = null,
  ) {
    const adjustment =
      type === "deposit"
        ? Math.abs(Number(amount))
        : type === "withdraw"
          ? -Math.abs(Number(amount))
          : null;

    if (adjustment === null) {
      throw new Error("Unsupported transaction type");
    }

    if (!Number.isFinite(adjustment) || adjustment === 0) {
      throw new Error("Invalid transaction amount");
    }

    const result = await WalletSnapshot.updateMany(
      {
        walletId,
        snapshotAt: {
          $gte: new Date(effectiveAt),
          $lt: new Date(recordedAt),
        },
      },
      {
        $inc: {
          cashValue: adjustment,
          totalValue: adjustment,
        },
      },
      { session },
    );

    return {
      adjustment,
      modifiedCount: result.modifiedCount,
    };
  }

  getStartDate(timeframe) {
    const now = new Date();

    switch (timeframe) {
      case "1h":
        return new Date(now.getTime() - 60 * 60 * 1000);

      case "1d":
        return new Date(now.getTime() - 24 * 60 * 60 * 1000);

      case "1w":
        return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

      case "1m":
        return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

      case "1y":
        return new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);

      case "all":
        return null;

      default:
        throw new Error("Invalid timeframe");
    }
  }

  async getAccountSnapshot(userId, walletId, timeframe = "all") {
    const startDate = this.getStartDate(timeframe);

    const query = {
      userId,
      walletId,
    };

    if (startDate) {
      query.snapshotAt = { $gte: startDate };
    }

    const snapshots = await WalletSnapshot.find(query)
      .sort({ snapshotAt: 1 })
      .lean();

    return snapshots.map((snapshot) => ({
      x: snapshot.snapshotAt,
      y: Number(snapshot.totalValue) || 0,
      reason: snapshot.source,
    }));
  }

  async getAllSnapshot(userId, timeframe = "all") {
    const startDate = this.getStartDate(timeframe);

    const cashAccount = await Wallet.findOne({
      userId,
      slug: "cash",
    }).lean();

    const query = { userId };

    if (startDate) {
      query.snapshotAt = { $gte: startDate };
    }

    const allSnapshots = await WalletSnapshot.find(query)
      .sort({ snapshotAt: 1 })
      .lean();

    const snapshots = allSnapshots.filter(
      (snap) =>
        !cashAccount || snap.walletId.toString() !== cashAccount._id.toString(),
    );

    return snapshots.map((snapshot) => ({
      x: snapshot.snapshotAt,
      y: Number(snapshot.totalValue) || 0,
      reason: snapshot.source,
    }));
  }

  async getCombinedWalletSnapshots(userId, timeframe = "all") {
    if (!userId) {
      throw new Error("userId is required");
    }

    const allAccounts = await fetchPortfolioAccounts(userId);

    const tradingAccounts = allAccounts.filter(
      (account) => account._id !== "default",
    );

    const walletIdArray = tradingAccounts
      .map((account) => account._id.toString())
      .filter(Boolean);

    if (!walletIdArray.length) return [];

    const startDate = this.getStartDate(timeframe);

    // Fetch earlier snapshots too, so each wallet has a starting balance
    // when the requested timeframe begins.
    const query = {
      userId,
      walletId: { $in: walletIdArray },
    };

    const allSnapshots = await WalletSnapshot.find(query)
      .sort({ snapshotAt: 1 })
      .lean();

    if (!allSnapshots.length) return [];

    const lastValues = new Map();
    const snapshotsByTimestamp = new Map();

    for (const snapshot of allSnapshots) {
      const timestamp = new Date(snapshot.snapshotAt).getTime();

      if (!snapshotsByTimestamp.has(timestamp)) {
        snapshotsByTimestamp.set(timestamp, []);
      }

      snapshotsByTimestamp.get(timestamp).push(snapshot);
    }

    const timestamps = [...snapshotsByTimestamp.keys()].sort((a, b) => a - b);

    const combined = [];

    for (const timestamp of timestamps) {
      const snapshotsAtTime = snapshotsByTimestamp.get(timestamp);

      for (const snapshot of snapshotsAtTime) {
        lastValues.set(
          snapshot.walletId.toString(),
          Number(snapshot.totalValue) || 0,
        );
      }

      if (startDate && timestamp < startDate.getTime()) {
        continue;
      }

      let totalValue = 0;

      for (const walletId of walletIdArray) {
        totalValue += lastValues.get(walletId) || 0;
      }

      combined.push({
        x: new Date(timestamp),
        y: Number(totalValue.toFixed(4)),
        reason: "combined",
      });
    }

    return combined;
  }
}

module.exports = new WalletSnapshotService();
