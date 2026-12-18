const { Router } = require("express");
const {
  getAllTiers,
  createTier,
  updateTier,
  getTier,
  updateUserTierInfo,
  getUserTierInfo,
  resetUserCurrentTier,
} = require("../../handlers/admin/manageTierHandler");

const router = Router();

router.route("/").get(getAllTiers).post(createTier);
router
  .route("/user/:userId")
  .get(getUserTierInfo)
  .patch(updateUserTierInfo)
  .post(resetUserCurrentTier);
router.route("/:tierId").get(getTier).patch(updateTier);

module.exports = router;
