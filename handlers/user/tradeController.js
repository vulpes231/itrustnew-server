const queueService = require("../../services/queueService");
const {
  buyAsset,
  sellAsset,
  fetchUserTrades,
  getTradedata,
  searchUserTrades,
  closeTrade,
  openShortAsset,
  closeShortPosition,
} = require("../../services/user/tradeService");

const openPosition = async (req, res, next) => {
  const userId = req.user.userId;
  try {
    const assetData = req.body;
    const result = await buyAsset(userId, assetData);

    if (result.success && result.user.mailing.orderNotification) {
      queueService
        .sendToQueue("email_queue", {
          type: "BUY_ORDER_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            trade: result.trade,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send trade email:", err));
    }
    res.status(201).json({
      message: `${result.trade.asset.name} position opened`,
      success: true,
      data: null,
    });
  } catch (error) {
    next(error);
  }
};

const openShortPosition = async (req, res, next) => {
  const userId = req.user.userId;
  try {
    const assetData = req.body;
    const result = await openShortAsset(userId, assetData);

    if (result.success && result.user.mailing.orderNotification) {
      queueService
        .sendToQueue("email_queue", {
          type: "BUY_ORDER_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            trade: result.trade,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send trade email:", err));
    }
    res.status(201).json({
      message: `${result.trade.asset.name} position opened`,
      success: true,
      data: null,
    });
  } catch (error) {
    next(error);
  }
};

const closePosition = async (req, res, next) => {
  const userId = req.user.userId;
  const { positionId, amount } = req.body;
  try {
    const result = await sellAsset({
      userId,
      positionId,
      amount,
    });

    if (result.success && result.user.mailing.orderNotification) {
      queueService
        .sendToQueue("email_queue", {
          type: "SELL_ORDER_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            trade: result.sellTrade,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send trade email:", err));
    }
    res.status(200).json({
      message: `Trade position closed succesfully`,
      success: true,
      data: null,
    });
  } catch (error) {
    next(error);
  }
};

const closeShortPositionOrder = async (req, res, next) => {
  const userId = req.user.userId;
  const { positionId, amount } = req.body;
  try {
    const result = await closeShortPosition({
      userId,
      positionId,
      amount,
    });

    if (result.success && result.user.mailing.orderNotification) {
      queueService
        .sendToQueue("email_queue", {
          type: "SELL_ORDER_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            trade: result.sellTrade,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send trade email:", err));
    }
    res.status(200).json({
      message: `Trade position closed succesfully`,
      success: true,
      data: null,
    });
  } catch (error) {
    next(error);
  }
};

const closeSingleTrade = async (req, res, next) => {
  const userId = req.user.userId;
  const { tradeId } = req.body;

  console.log(tradeId);
  try {
    const result = await closeTrade({
      userId,
      tradeId,
    });

    if (result.success && result.user.mailing.orderNotification) {
      queueService
        .sendToQueue("email_queue", {
          type: "SELL_ORDER_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            trade: result.trade,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send trade email:", err));
    }
    res.status(200).json({
      message: `Trade closed succesfully`,
      success: true,
      data: null,
    });
  } catch (error) {
    next(error);
  }
};

const searchTrades = async (req, res, next) => {
  const query = req.query.query;
  const queryData = { query };
  try {
    const trades = await searchUserTrades(queryData);
    res.status(200).json({
      message: `Trades fecthed successfully`,
      success: true,
      data: trades,
    });
  } catch (error) {
    next(error);
  }
};

const getUserTrades = async (req, res, next) => {
  const userId = req.user.userId;
  const limit = Math.min(50, parseInt(req.query.limit) || 15);
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const sortBy = req.query.sortBy;
  const status = req.query.status?.toLowerCase();

  try {
    const { filteredTrades, totalResultCount, totalPageCount, currentPage } =
      await fetchUserTrades(userId, { page, limit, sortBy, status });

    res.status(200).json({
      message: "Trades fetched successfully",
      success: true,
      data: filteredTrades,
      pagination: {
        currentPage,
        totalResult: totalResultCount,
        totalPages: totalPageCount,
      },
    });
  } catch (error) {
    next(error);
  }
};

const getTradeInsight = async (req, res, next) => {
  const userId = req.user.userId;
  try {
    const tradeInsight = await getTradedata(userId);

    res.status(200).json({
      message: "Trades insight fetched successfully",
      success: true,
      data: tradeInsight,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  openPosition,
  closePosition,
  getUserTrades,
  getTradeInsight,
  searchTrades,
  closeSingleTrade,
  openShortPosition,
  closeShortPositionOrder,
};
