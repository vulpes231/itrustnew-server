const { Router } = require("express");
const {
  openPosition,
  closePosition,
  getUserTrades,
  getTradeInsight,
  searchTrades,
  closeSingleTrade,
  openShortPosition,
  closeShortPositionOrder,
} = require("../../handlers/user/tradeController");

const router = Router();

router.route("/").get(getUserTrades).post(openPosition).patch(closeSingleTrade);
router.route("/search").get(searchTrades);
router.route("/short").post(openShortPosition);
router.route("/short/close").post(closeShortPositionOrder);
router.route("/sell").post(closePosition);
router.route("/analytics").get(getTradeInsight);

module.exports = router;
