const { default: mongoose } = require("mongoose");
const Wallet = require("../../models/Wallet");
const { CustomError } = require("../../utils/utils");

class ManageWalletService {
  async getUserWallet(userId) {
    if (!userId) throw new CustomError("Wallet ID required!", 400);

    const userWallets = await Wallet.find({ userId });

    return userWallets;
  }

  async editWalletBalance(formData) {
    const { walletId, amount, action, account } = formData;

    if (!walletId || amount == null || !action) {
      throw new CustomError("Incomplete data!", 400);
    }

    if (!["add", "subtract", "set"].includes(action)) {
      throw new CustomError("Invalid action!", 400);
    }

    const amt = Number(amount);

    if (!Number.isFinite(amt)) {
      throw new CustomError("Amount must be a valid positive number!", 400);
    }

    const session = await mongoose.startSession();

    try {
      session.startTransaction();

      const walletToUpdate = await Wallet.findById(walletId).session(session);

      if (!walletToUpdate) {
        throw new CustomError("Wallet not found!", 404);
      }

      if (action === "add") {
        walletToUpdate.balance.total += amt;
        walletToUpdate.balance.available += amt;
      } else if (action === "set") {
        if (!account) throw new CustomError("Specify account!", 400);
        if (account === "total") walletToUpdate.balance.total = amt;
        if (account === "available") walletToUpdate.balance.available = amt;
      } else {
        if (walletToUpdate.balance.available < amt) {
          throw new CustomError("Insufficient available balance!", 400);
        }

        walletToUpdate.balance.total -= amt;
        walletToUpdate.balance.available -= amt;
      }

      await walletToUpdate.save({ session });

      await session.commitTransaction();

      return {
        success: true,
        balance: walletToUpdate.balance,
      };
    } catch (error) {
      await session.abortTransaction();

      throw new CustomError(
        error.message || "Unable to complete transaction!",
        error.statusCode || 500,
      );
    } finally {
      await session.endSession();
    }
  }

  async updateWalletLock(formData) {
    const { isLocked = false, walletId, message } = formData;

    if (!walletId || typeof isLocked !== "boolean") {
      throw new CustomError("Wallet ID and valid lock status required!", 400);
    }

    try {
      const wallet = await Wallet.findById(walletId);

      if (!wallet) {
        throw new CustomError("Wallet not found!", 404);
      }

      wallet.isLocked = isLocked;
      wallet.lockedMessage = isLocked ? message || "" : "";

      await wallet.save();

      return {
        success: true,
        isLocked: wallet.isLocked,
      };
    } catch (error) {
      if (error instanceof CustomError) throw error;

      throw new CustomError(
        error.message || "Unable to perform operation",
        error.statusCode || 500,
      );
    }
  }

  async updateMaxLeverage(formData) {
    const { leverage, walletId } = formData;

    if (!leverage) {
      throw new CustomError("Maximum leverage required!", 400);
    }

    try {
      const wallet = await Wallet.findById(walletId);

      if (!wallet) {
        throw new CustomError("Wallet not found!", 404);
      }

      wallet.maxLeverage = leverage;

      await wallet.save();

      return {
        success: true,
        maxLeverage: wallet.maxLeverage,
      };
    } catch (error) {
      if (error instanceof CustomError) throw error;

      throw new CustomError(
        error.message || "Unable to perform operation",
        error.statusCode || 500,
      );
    }
  }
}

module.exports = new ManageWalletService();
