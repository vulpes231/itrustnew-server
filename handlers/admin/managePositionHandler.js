const User = require("../../models/User");
const managePositionService = require("../../services/admin/managePositionService");
const queueService = require("../../services/queueService");
const positionService = require("../../services/user/positionService");

const getAllPositions = async (req, res, next) => {
  const { sortBy } = req.query;
  try {
    const positions = await managePositionService.fetchAllPositions({ sortBy });

    res
      .status(200)
      .json({ message: "Fetched positions", data: positions, success: true });
  } catch (error) {
    next(error);
  }
};

const getPositionInfo = async (req, res, next) => {
  const { positionId } = req.params;
  try {
    const position = await managePositionService.fetchPositionInfo(positionId);

    res.status(200).json({
      message: "Fetched position info",
      data: position,
      success: true,
    });
  } catch (error) {
    next(error);
  }
};

const editPositionInfo = async (req, res, next) => {
  const { positionId } = req.params;

  try {
    const position = await managePositionService.editPositionData({
      ...req.body,
      positionId,
    });

    res.status(200).json({
      message: "Updated position info",
      data: position,
      success: true,
    });
  } catch (error) {
    next(error);
  }
};

const removePositionInfo = async (req, res, next) => {
  const { positionId } = req.params;
  try {
    const isDeleted = await managePositionService.deletePosition(positionId);

    res
      .status(200)
      .json({ message: "Position delete success", data: null, success: true });
  } catch (error) {
    next(error);
  }
};

const exitTrade = async (req, res, next) => {
  const { positionId } = req.params;
  const { amount, notifyUser, userId } = req.body;

  try {
    const result = await managePositionService.closePosition({
      positionId,
      amount,
    });

    const closePercentage = result.close.closePercentage;
    const isPartialClose = closePercentage < 100;

    if (result.success && notifyUser) {
      const user = await User.findById(userId).lean();

      if (!user) {
        throw new Error("User not found!", 400);
      }

      const userEmail = user.contactInfo.email;

      await queueService.sendToQueue("email_queue", {
        type: "TRADE_EMAIL",
        to: userEmail,
        templateData: {
          trade: result.sellTrade,
          closedPortion: {
            percentClosed: closePercentage,
            profitLoss: result.close.profitLoss,
            cashReturned: result.close.cashReturned,
          },
          isPartialClose,
        },
      });
    }

    res.status(200).json({
      message: !isPartialClose
        ? "Position closed successfully."
        : `${closePercentage}% of position closed successfully.`,
      data: result,
      success: true,
    });
  } catch (error) {
    next(error);
  }
};

const closeFullPosition = async (req, res, next) => {
  const { positionId } = req.params;
  try {
    const pos = await managePositionService.exitPosition({
      positionId,
    });
    res
      .status(200)
      .json({ message: "Position closed", data: null, success: true });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getAllPositions,
  exitTrade,
  getPositionInfo,
  editPositionInfo,
  removePositionInfo,
  closeFullPosition,
};
