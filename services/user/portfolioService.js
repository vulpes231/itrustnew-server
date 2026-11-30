const PortfolioSnapshot = require("../../models/Portfolio");
const { calculateNetworth } = require("./walletService");

class PortfolioService {
  async createPortfolioSnapshot(userId, reason, metadata = {}, session = null) {
    const currentNetWorth =
      metadata.forcedNetWorth != null
        ? Number(metadata.forcedNetWorth)
        : await calculateNetworth(userId, session);

    if (!Number.isFinite(Number(currentNetWorth))) {
      throw new Error(`Invalid portfolio value for user ${userId}`);
    }

    const snapshotTimestamp = metadata.snapshotAt
      ? new Date(metadata.snapshotAt)
      : new Date();

    if (Number.isNaN(snapshotTimestamp.getTime())) {
      throw new Error("Invalid portfolio snapshot timestamp");
    }

    const existing = await PortfolioSnapshot.findOne({
      userId,
      timestamp: snapshotTimestamp,
    }).session(session);

    if (existing) {
      existing.currentNetWorth = Number(currentNetWorth);
      existing.reason = reason;
      existing.metadata = { ...existing.metadata, ...metadata };
      await existing.save({ session });
      return existing;
    }

    const [snapshot] = await PortfolioSnapshot.create(
      [
        {
          userId,
          timestamp: snapshotTimestamp,
          currentNetWorth: Number(currentNetWorth),
          reason,
          metadata,
        },
      ],
      { session },
    );

    return snapshot;
  }

  async adjustHistoricalSnapshots(
    userId,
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

    const effectiveDate = new Date(effectiveAt);
    const recordedDate = new Date(recordedAt);

    if (
      Number.isNaN(effectiveDate.getTime()) ||
      Number.isNaN(recordedDate.getTime()) ||
      effectiveDate >= recordedDate
    ) {
      throw new Error("Invalid historical adjustment dates");
    }

    const result = await PortfolioSnapshot.updateMany(
      {
        userId,
        timestamp: {
          $gte: effectiveDate,
          $lt: recordedDate,
        },
      },
      {
        $inc: {
          currentNetWorth: adjustment,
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

  async getDashboardSnapshot(userId, timeframe = "all") {
    const now = new Date();
    const startDate = this.getStartDate(timeframe);

    const query = {
      userId,
      timestamp: {
        $lte: now,
        ...(startDate && { $gte: startDate }),
      },
    };

    const snapshots = await PortfolioSnapshot.find(query)
      .sort({ timestamp: 1 })
      .select("timestamp currentNetWorth reason")
      .lean();

    return snapshots.map((snapshot) => ({
      x: snapshot.timestamp,
      y: Number(snapshot.currentNetWorth) || 0,
      reason: snapshot.reason,
    }));
  }
}

module.exports = new PortfolioService();
