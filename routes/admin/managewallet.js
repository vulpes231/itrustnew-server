const { Router } = require("express");

const {
  adminGetUserWallets,
  editWalletBalance,
  toggleWalletLock,
} = require("../../handlers/admin/manageWalletHandler");

const router = Router();

router.route("/").patch(editWalletBalance).post(toggleWalletLock);

router.route("/:userId").get(adminGetUserWallets);

module.exports = router;
