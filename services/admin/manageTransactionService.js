const Transaction = require("../../models/Transaction");
const User = require("../../models/User");
const Wallet = require("../../models/Wallet");
const { CustomError } = require("../../utils/utils");
const { fetchTransactionInfo } = require("../user/transactionService");
const { default: mongoose } = require("mongoose");
const walletSnapshotService = require("../user/walletSnapshotService");
const portfolioService = require("../user/portfolioService");
const userTierService = require("../user/tierService");
const Portfolio = require("../../models/Portfolio");

async function fetchAllTransactions(queryData) {
  const {
    sortBy = "createdAt",
    sortOrder = "desc",
    page = 1,
    limit = 10,
    filterBy,
  } = queryData;
  try {
    const filter = {};

    if (filterBy && typeof filterBy === "object") {
      Object.assign(filter, filterBy);
    }

    const sort = {};
    if (sortBy) sort[sortBy] = sortOrder === "asc" ? 1 : -1;

    const currentPage = Math.max(1, Number(page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(limit) || 10));
    const skip = (currentPage - 1) * pageSize;

    const [transactions, total] = await Promise.all([
      Transaction.find(filter)
        .sort(sort)
        .skip(skip)
        .limit(pageSize)
        .lean()
        .exec(),

      Transaction.countDocuments(filter),
    ]);

    return {
      transactions,
      totalTrnxs: total,
      totalPages: Math.ceil(total / limit),
      currentPage: Number(page),
    };
  } catch (error) {
    console.log(error);
    throw new CustomError(error.message, 500);
  }
}

async function editTransaction(transactionId, action) {
  if (!transactionId || !action) {
    throw new CustomError(
      "Bad request! Transaction ID and action are required.",
      400,
    );
  }

  if (!["approve", "reject"].includes(action)) {
    throw new CustomError(
      "Invalid action! Must be 'approve' or 'reject'.",
      400,
    );
  }

  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    const transaction =
      await Transaction.findById(transactionId).session(session);
    if (!transaction) {
      throw new CustomError("Transaction not found!", 404);
    }

    const user = await User.findById(transaction.userId).session(session);
    if (!user) {
      throw new CustomError("User not found!", 404);
    }

    if (transaction.status === "processed") {
      throw new CustomError("Transaction already processed!", 400);
    }

    if (transaction.status === "failed") {
      throw new CustomError("Transaction already failed/rejected!", 400);
    }

    const transactionWallet = await Wallet.findOne({
      userId: transaction.userId,
      slug: "cash",
    }).session(session);

    if (!transactionWallet) {
      throw new CustomError("Associated wallet not found!", 404);
    }

    if (action === "approve") {
      if (transaction.type === "deposit") {
        transactionWallet.balance.available += transaction.amount;
        transactionWallet.balance.total += transaction.amount;
      }

      await transactionWallet.save({ session });

      transaction.status = "processed";
      await transaction.save({ session });

      try {
        if (transaction.type === "deposit") {
          await portfolioService.createPortfolioSnapshot(
            transaction.userId,
            "deposit",
            {
              transactionId: transaction._id,
            },
            session,
          );
          await walletSnapshotService.createWalletSnapshot(
            transactionWallet._id,
            "deposit",
            {
              transactionId: transaction._id,
            },
            session,
          );
          await userTierService.updateTierProgress(user._id);
        } else if (transaction.type === "withdraw") {
          await portfolioService.createPortfolioSnapshot(
            transaction.userId,
            "withdraw",
            {
              transactionId: transaction._id,
            },
            session,
          );
          await walletSnapshotService.createWalletSnapshot(
            transactionWallet._id,
            "withdraw",
            {
              transactionId: transaction._id,
            },
            session,
          );
        }
      } catch (trackerError) {
        console.error("Portfolio service error:", trackerError.message);
      }
    } else if (action === "reject") {
      if (transaction.type === "withdraw") {
        transactionWallet.balance.available += transaction.amount;
        transactionWallet.balance.total += transaction.amount;
      }
      transaction.status = "failed";
      await transaction.save({ session });
    }

    await session.commitTransaction();

    return {
      transaction,
      user,
      success: true,
      userInfo: {
        sendAlert: user.mailing.emailNotification,
      },
    };
  } catch (error) {
    await session.abortTransaction();

    if (error instanceof CustomError) {
      throw error;
    }
    throw new CustomError(
      error.message || "Failed to process transaction action!",
      500,
    );
  } finally {
    await session.endSession();
  }
}

async function getTransactionInfo(transactionId) {
  try {
    const transaction = await fetchTransactionInfo(transactionId);
    return transaction;
  } catch (error) {
    throw new CustomError(error.message, 500);
  }
}

async function updateTransactionStatus({ transactionId, status }) {
  if (!transactionId || !status) throw new CustomError("Bad request!", 400);
  try {
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      throw new CustomError("Transaction not found!", 404);
    }
    transaction.status = status;
    await transaction.save();
    return transaction;
  } catch (error) {
    console.log(error);
    throw new CustomError(error.message, 500);
  }
}

async function createTransaction(transactionData) {
  const {
    method,
    amount,
    accountId,
    memo,
    network,
    userId,
    type,
    customDate,
    toAccountId,
    address,
    bankName,
    accountNumber,
    routing,
    accountName,
  } = transactionData;

  if (!amount || !method || !accountId || !userId || !type) {
    throw new CustomError("Missing required fields!", 400);
  }

  if (!["deposit", "withdraw", "transfer"].includes(type)) {
    throw new CustomError("Invalid transaction type!", 400);
  }

  const value = Number(amount);

  if (!Number.isFinite(value) || value <= 0) {
    throw new CustomError("Invalid amount.", 400);
  }

  const recordedAt = new Date();
  let effectiveAt = recordedAt;

  if (customDate) {
    effectiveAt = new Date(customDate);

    if (Number.isNaN(effectiveAt.getTime())) {
      throw new CustomError("Invalid custom date.", 400);
    }

    if (effectiveAt > recordedAt) {
      throw new CustomError("Transaction date cannot be in the future.", 400);
    }
  }

  const isBackdated = effectiveAt.getTime() < recordedAt.getTime();

  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    const user = await User.findById(userId).session(session);

    if (!user) {
      throw new CustomError("User not found!", 404);
    }

    const wallets = await Wallet.find({ userId }).session(session);

    if (!wallets.length) {
      throw new CustomError("No wallets found for this user!", 404);
    }

    const receiver = wallets.find(
      (wallet) => wallet._id.toString() === accountId.toString(),
    );

    if (!receiver) {
      throw new CustomError("Invalid wallet!", 400);
    }

    let transferToAccount;

    if (type === "transfer") {
      if (!toAccountId) {
        throw new CustomError("Destination wallet is required.", 400);
      }

      transferToAccount = wallets.find(
        (wallet) => wallet._id.toString() === toAccountId.toString(),
      );

      if (!transferToAccount) {
        throw new CustomError("Destination wallet not found.", 404);
      }

      if (receiver._id.equals(transferToAccount._id)) {
        throw new CustomError("Cannot transfer to the same wallet.", 400);
      }
    }

    if (
      ["withdraw", "transfer"].includes(type) &&
      (Number(receiver.balance?.available) || 0) < value
    ) {
      throw new CustomError("Insufficient funds!", 400);
    }

    const customMemo = `${method} ${type} to ${receiver.slug}`;

    const transactionPayload = {
      method: {
        mode: method,
        network: network || null,
      },
      amount: value,
      account: receiver.slug,
      memo: memo || customMemo,
      type,
      userId,
      email: user.contactInfo.email,
      fullname: user.fullName,
      status: "processed",
      ...(type === "transfer" && {
        meta: {
          type: "transfer",
          fromWalletId: receiver._id,
          toWalletId: transferToAccount._id,
          from: receiver.slug,
          to: transferToAccount.slug,
          method: "internal",
          network: "internal",
        },
      }),
    };

    if (type === "withdraw") {
      const bankInfo = `${bankName}-acc:${accountNumber}-rou:${routing}-owner:${accountName}`;

      transactionPayload.meta = {
        type: "withdraw",
        to: receiver.name,
        method,
        network,
        info: method === "bank" ? bankInfo : address,
      };
    }

    if (customDate) {
      transactionPayload.createdAt = effectiveAt;
      transactionPayload.updatedAt = recordedAt;
    }

    const [transaction] = await Transaction.create([transactionPayload], {
      session,
      ...(customDate && { timestamps: false }),
    });

    // Update actual wallet balances.
    if (type === "deposit") {
      receiver.balance.total = (Number(receiver.balance.total) || 0) + value;

      receiver.balance.available =
        (Number(receiver.balance.available) || 0) + value;
    } else if (type === "withdraw") {
      receiver.balance.total = (Number(receiver.balance.total) || 0) - value;

      receiver.balance.available =
        (Number(receiver.balance.available) || 0) - value;
    } else {
      receiver.balance.total = (Number(receiver.balance.total) || 0) - value;

      receiver.balance.available =
        (Number(receiver.balance.available) || 0) - value;

      transferToAccount.balance.total =
        (Number(transferToAccount.balance.total) || 0) + value;

      transferToAccount.balance.available =
        (Number(transferToAccount.balance.available) || 0) + value;
    }

    await receiver.save({ session });

    if (transferToAccount) {
      await transferToAccount.save({ session });
    }

    // inside the deposit/withdraw branch, after the balance updates

    if (["deposit", "withdraw"].includes(type)) {
      if (isBackdated) {
        // 1. Adjust every existing snapshot in the historical window
        await portfolioService.adjustHistoricalSnapshots(
          userId,
          effectiveAt,
          recordedAt,
          value,
          type,
          session,
        );

        await walletSnapshotService.adjustHistoricalSnapshots(
          receiver._id,
          effectiveAt,
          recordedAt,
          value,
          type,
          session,
        );

        // 2. Find the earliest snapshot that now exists on/after the effective date.
        //    After the adjustment above, this value already includes the backdated amount.
        const earliest = await Portfolio.findOne({
          userId,
          timestamp: { $gte: effectiveAt },
        })
          .sort({ timestamp: 1 })
          .session(session)
          .lean();

        let historicalNetWorth;

        if (earliest) {
          // This is the correct value the portfolio should have had
          // right after the backdated transaction.
          historicalNetWorth = earliest.currentNetWorth;
        } else {
          // Extremely rare – no snapshots at all yet
          historicalNetWorth = await calculateNetworth(userId, session);
        }

        // 3. Insert the historical point with the derived (correct) value
        await portfolioService.createPortfolioSnapshot(
          user._id,
          type,
          {
            transactionId: transaction._id,
            effectiveAt,
            snapshotAt: effectiveAt,
            tradeAmount: value,
            backdated: true,
            forcedNetWorth: historicalNetWorth, // ← critical
          },
          session,
        );

        // same idea for the wallet snapshot if you want a point at the past date
        await walletSnapshotService.createWalletSnapshot(
          receiver._id,
          type,
          {
            transactionId: transaction._id,
            timestamp: effectiveAt,
            effectiveAt,
            backdated: true,
            // you can also force the cash/total values here if needed
          },
          session,
          user._id,
        );
      }

      // 4. Always create the “recorded” snapshot at wall-clock time
      //    (this one correctly uses live calculateNetworth)
      await portfolioService.createPortfolioSnapshot(
        user._id,
        type,
        {
          transactionId: transaction._id,
          effectiveAt,
          snapshotAt: recordedAt,
          tradeAmount: value,
          backdated: isBackdated,
        },
        session,
      );

      await walletSnapshotService.createWalletSnapshot(
        receiver._id,
        type,
        {
          transactionId: transaction._id,
          timestamp: recordedAt,
          effectiveAt,
          backdated: isBackdated,
        },
        session,
        user._id,
      );

      if (type === "deposit") {
        await userTierService.updateTierProgress(user._id);
      }
    } else {
      // Transfers do not change combined portfolio net worth.
      await walletSnapshotService.createWalletSnapshot(
        receiver._id,
        "transfer_out",
        {
          transactionId: transaction._id,
          timestamp: recordedAt,
        },
        session,
        user._id,
      );

      await walletSnapshotService.createWalletSnapshot(
        transferToAccount._id,
        "transfer_in",
        {
          transactionId: transaction._id,
          timestamp: recordedAt,
        },
        session,
        user._id,
      );
    }

    await session.commitTransaction();

    return {
      transaction,
      user,
      success: true,
      userInfo: {
        sendAlert: user.mailing.emailNotification,
      },
    };
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    if (error instanceof CustomError) {
      throw error;
    }

    throw new CustomError(error.message || "Transaction failed!", 500);
  } finally {
    await session.endSession();
  }
}

async function editTransactionInfo(transactionData) {
  const { amount, customDate, transactionId } = transactionData;

  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    const transaction =
      await Transaction.findById(transactionId).session(session);

    if (!transaction) {
      throw new CustomError("Transaction not found.", 404);
    }

    const wallet = await Wallet.findOne({
      userId: transaction.userId,
      slug: transaction.account,
    }).session(session);

    if (!wallet) {
      throw new CustomError("Wallet not found.", 404);
    }

    const parsedAmount = Number(amount);

    if (Number.isNaN(parsedAmount) || parsedAmount <= 0) {
      throw new CustomError("Invalid amount.", 400);
    }

    const oldAmount = transaction.amount;
    const difference = parsedAmount - oldAmount;

    if (transaction.type === "deposit") {
      wallet.balance.total += difference;
      wallet.balance.available += difference;
    } else {
      if (wallet.balance.available < difference) {
        throw new CustomError("Insufficient wallet balance.", 400);
      }

      wallet.balance.total -= difference;
      wallet.balance.available -= difference;
    }

    transaction.amount = parsedAmount;

    if (customDate) {
      const date = new Date(customDate);

      if (Number.isNaN(date.getTime())) {
        throw new CustomError("Invalid custom date.", 400);
      }

      transaction.createdAt = date;
      // transaction.updatedAt = date;
    }

    await wallet.save({ session });
    await transaction.save({ session });

    await session.commitTransaction();

    return transaction;
  } catch (error) {
    await session.abortTransaction();
    throw error instanceof CustomError
      ? error
      : new CustomError(error.message, 500);
  } finally {
    session.endSession();
  }
}

async function deleteTransaction(transactionId) {
  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    const transaction =
      await Transaction.findById(transactionId).session(session);

    if (!transaction) {
      throw new CustomError("Transaction not found!", 404);
    }

    const transactionAccount = await Wallet.findOne({
      userId: transaction.userId,
      slug: transaction.account,
    }).session(session);

    if (!transactionAccount) {
      throw new CustomError("Transaction account not found!", 404);
    }

    const parsedAmount = Number(transaction.amount);

    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new CustomError("Invalid transaction amount!", 400);
    }

    const isProcessed = transaction.status === "processed";
    const isPending = ["pending", "in process"].includes(transaction.status);

    if (transaction.type === "deposit" && isProcessed) {
      if (transactionAccount.balance.available < parsedAmount) {
        throw new CustomError(
          "Insufficient funds to reverse this deposit!",
          400,
        );
      }

      transactionAccount.balance.total -= parsedAmount;
      transactionAccount.balance.available -= parsedAmount;

      await transactionAccount.save({ session });
    }

    if (transaction.type === "withdraw" && isPending) {
      transactionAccount.balance.total += parsedAmount;
      transactionAccount.balance.available += parsedAmount;

      await transactionAccount.save({ session });
    }

    await Transaction.deleteOne({ _id: transactionId }, { session });

    await session.commitTransaction();

    return { status: true };
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    throw new CustomError(
      error.message || "Unable to complete operation",
      error.statusCode || 500,
    );
  } finally {
    await session.endSession();
  }
}

module.exports = {
  getTransactionInfo,
  editTransaction,
  fetchAllTransactions,
  createTransaction,
  updateTransactionStatus,
  editTransactionInfo,
  deleteTransaction,
};
