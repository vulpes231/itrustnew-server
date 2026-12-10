const manageWalletService = require("../../services/admin/manageWalletService");
const { fetchUserWallets } = require("../../services/user/walletService");

const adminGetUserWallets = async (req, res, next) => {
  const { userId } = req.params;
  try {
    const wallets = await fetchUserWallets(userId);
    res.status(200).json({
      message: "User wallets retrieved successfully",
      data: wallets,
      success: true,
    });
  } catch (error) {
    next(error);
  }
};

const editWalletBalance = async (req, res, next) => {
  try {
    const result = await manageWalletService.editWalletBalance(req.body);

    res.status(200).json({
      message: "User wallets updated successfully",
      data: result.balance,
      success: true,
    });
  } catch (error) {
    next(error);
  }
};

const setMaximumLeverage = async (req, res, next) => {
  try {
    const result = await manageWalletService.updateMaxLeverage(req.body);

    res.status(200).json({
      message: "Maximum leverage updated successfully",
      data: result.maxLeverage,
      success: true,
    });
  } catch (error) {
    next(error);
  }
};

const toggleWalletLock = async (req, res, next) => {
  const { isLocked, walletId, message } = req.body;
  try {
    const result = await manageWalletService.updateWalletLock({
      walletId,
      isLocked,
      message,
    });

    res.status(200).json({
      message: "User wallet updated successfully",
      data: result.isLocked,
      success: result.success,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  adminGetUserWallets,
  editWalletBalance,
  toggleWalletLock,
  setMaximumLeverage,
};
