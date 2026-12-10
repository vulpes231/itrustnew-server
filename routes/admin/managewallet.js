const { Router } = require("express");

const {
  adminGetUserWallets,
  editWalletBalance,
  toggleWalletLock,
  setMaximumLeverage,
} = require("../../handlers/admin/manageWalletHandler");

const router = Router();

router
  .route("/")
  .patch(editWalletBalance)
  .post(toggleWalletLock)
  .put(setMaximumLeverage);

router.route("/:userId").get(adminGetUserWallets);

module.exports = router;
