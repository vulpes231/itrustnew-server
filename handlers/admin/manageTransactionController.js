const {
  fetchAllTransactions,
  getTransactionInfo,
  editTransaction,
  createTransaction,
  updateTransactionStatus,
  editTransactionInfo,
  deleteTransaction,
} = require("../../services/admin/manageTransactionService");
const queueService = require("../../services/queueService");

const getTransactionData = async (req, res, next) => {
  const { transactionId } = req.params;
  try {
    const transaction = await getTransactionInfo(transactionId);
    res.status(200).json({
      data: transaction,
      success: true,
      message: "transaction data fetched successfully",
    });
  } catch (error) {
    next(error);
  }
};

const setTransactionStatus = async (req, res, next) => {
  const { transactionId } = req.params;
  const { status } = req.body;

  console.log(req.params);
  try {
    // const data = ;
    const transaction = await updateTransactionStatus({
      transactionId,
      status,
    });
    res.status(200).json({
      data: transaction,
      success: true,
      message: "transaction status updated fetched successfully",
    });
  } catch (error) {
    next(error);
  }
};

const getAllTransactions = async (req, res, next) => {
  const {
    sortBy = "createdAt",
    sortOrder = "desc",
    page = 1,
    limit = 10,
    type,
    status,
    account,
    search,
  } = req.query;

  const filterBy = {};

  if (type) filterBy.type = type;
  if (status) filterBy.status = status;
  if (account) filterBy.account = account;

  if (search?.trim()) {
    const escapedSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    filterBy.$or = [
      { fullname: { $regex: escapedSearch, $options: "i" } },
      { email: { $regex: escapedSearch, $options: "i" } },
    ];
  }

  try {
    const { transactions, totalTrnxs, totalPages, currentPage } =
      await fetchAllTransactions({
        sortBy,
        sortOrder,
        limit,
        page,
        filterBy,
      });

    res.status(200).json({
      data: transactions,
      success: true,
      message: "Transactions fetched successfully",
      pagination: {
        totalPage: totalPages,
        totalItem: totalTrnxs,
        currentPage,
      },
    });
  } catch (error) {
    next(error);
  }
};

const updateTransaction = async (req, res, next) => {
  const { transactionId } = req.params;
  const { action } = req.body;

  try {
    const result = await editTransaction(transactionId, action);

    if (
      result.success &&
      result.userInfo.sendAlert &&
      result.transaction.type === "deposit" &&
      result.transaction.status === "processed"
    ) {
      queueService
        .sendToQueue("email_queue", {
          type: "DEPOSIT_APPROVED_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            transaction: result.transaction,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send deposit email:", err));
    }

    if (
      result.success &&
      result.userInfo.sendAlert &&
      result.transaction.type === "deposit" &&
      result.transaction.status === "failed"
    ) {
      queueService
        .sendToQueue("email_queue", {
          type: "DEPOSIT_DECLINED_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            transaction: result.transaction,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send deposit email:", err));
    }

    if (
      result.success &&
      result.userInfo.sendAlert &&
      result.transaction.type === "transfer" &&
      result.transaction.status === "processed"
    ) {
      queueService
        .sendToQueue("email_queue", {
          type: "TRANSFER_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            transaction: result.transaction,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send deposit email:", err));
    }

    if (
      result.success &&
      result.userInfo.sendAlert &&
      result.transaction.type === "withdraw" &&
      result.transaction.status === "processed"
    ) {
      queueService
        .sendToQueue("email_queue", {
          type: "WITHDRAW_APPROVED_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            transaction: result.transaction,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send withdrawal email:", err));
    }

    if (
      result.success &&
      result.userInfo.sendAlert &&
      result.transaction.type === "withdraw" &&
      result.transaction.status === "failed"
    ) {
      queueService
        .sendToQueue("email_queue", {
          type: "WITHDRAW_DECLINED_EMAIL",
          to: result.user.contactInfo.email,
          templateData: {
            transaction: result.transaction,
            user: result.user,
          },
        })
        .catch((err) => console.error("Failed to send withdrawal email:", err));
    }
    res.status(200).json({
      data: null,
      success: true,
      message: "transaction updated successfully",
    });
  } catch (error) {
    next(error);
  }
};

const adminCreateTransaction = async (req, res, next) => {
  try {
    const trnxData = req.body;

    const result = await createTransaction(trnxData);

    if (
      result.success &&
      result.userInfo.sendAlert &&
      result.transaction.type === "deposit"
    ) {
      await queueService.sendToQueue("email_queue", {
        type:
          result.transaction.type === "deposit"
            ? "DEPOSIT_APPROVED_EMAIL"
            : result.transaction.type === "transfer"
              ? "TRANSFER_EMAIL"
              : "WITHDRAW_APPROVED_EMAIL",
        to: result.user.contactInfo.email,
        templateData: {
          transaction: result.transaction,
          user: result.user,
        },
      });
    }

    res.status(200).json({
      message: `${result.transaction.type} created`,
      success: true,
      data: null,
    });
  } catch (error) {
    next(error);
  }
};

const updateTransactionInfo = async (req, res, next) => {
  const { transactionId } = req.params;

  try {
    await editTransactionInfo({ ...req.body, transactionId });

    res.status(200).json({
      data: null,
      success: true,
      message: "transaction updated successfully",
    });
  } catch (error) {
    next(error);
  }
};

const removeTransaction = async (req, res, next) => {
  const { transactionId } = req.params;
  try {
    const { status } = await deleteTransaction(transactionId);
    res.status(200).json({
      message: "Transaction delete success",
      data: null,
      status: status,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  updateTransaction,
  getAllTransactions,
  getTransactionData,
  adminCreateTransaction,
  setTransactionStatus,
  updateTransactionInfo,
  removeTransaction,
};
