const cron = require("node-cron");
const express = require("express");

require("dotenv").config();

const {
  updateTradePerformance,
  updateWalletPerformance,
  updateAssetsData,
  updatePositionsPerformance,
  captureDailyPositionPerformanceBaseline,
  captureDailyTradePerformanceBaseline,
  closeExpiredPlans,
  runTierJob,
  updateCurrency,
} = require("./customJobs");

const activeJobs = new Set();
const runningJobs = new Set();

const enableCrons =
  process.env.NODE_ENV === "production" || process.env.ENABLE_CRONS === "1";

const MARKET_DATA_LOCK = "marketDataPipeline";

async function runWithLock(jobName, task) {
  if (runningJobs.has(jobName)) {
    console.warn(
      `[CRON] Skipping ${jobName}: previous execution is still running`,
    );

    return {
      skipped: true,
      reason: "Previous execution is still running",
    };
  }

  runningJobs.add(jobName);

  const startedAt = Date.now();

  try {
    console.log(`[CRON] ${jobName} started`);

    const result = await task();

    console.log(`[CRON] ${jobName} completed in ${Date.now() - startedAt}ms`);

    return {
      success: true,
      result,
    };
  } catch (error) {
    console.error(`[CRON] ${jobName} failed:`, error);

    throw error;
  } finally {
    runningJobs.delete(jobName);
  }
}

async function runMarketDataPipeline() {
  console.log("[CRON] Starting market data pipeline");

  const assetResults = await updateAssetsData();

  console.log("[CRON] Asset update results:", assetResults);

  const positionResults = await updatePositionsPerformance();

  console.log("[CRON] Position performance update completed");

  return {
    assetResults,
    positionResults,
  };
}

function initCronJobs() {
  if (!enableCrons) {
    console.log(
      "Cron jobs disabled (NODE_ENV=development and ENABLE_CRONS !== 1)",
    );

    return;
  }

  const schedules = {
    assetUpdate: process.env.CRON_ASSET_UPDATE || "*/5 * * * *",
    currencyUpdate: process.env.CRON_CURRENCY_UPDATE || "*/50 * * * *",

    walletPerformance: process.env.CRON_WALLET_PERFORMANCE || "0 1 * * *",

    tradePerformance: process.env.CRON_TRADE_PERFORMANCE || "*/10 * * * *",

    positionPerformance:
      process.env.CRON_POSITION_PERFORMANCE || "*/10 * * * *",

    positionBaseline: process.env.CRON_POSITION_BASELINE || "0 0 * * *",

    tierPerformance: process.env.CRON_TIER_PERFORMANCE || "*/40 * * * *",

    expiredPlans: process.env.CRON_EXPIRED_PLANS || "*/5 * * * *",
  };

  // --------------------------------------------------
  // DAILY PERFORMANCE BASELINES
  // --------------------------------------------------

  const positionBaselineJob = cron.schedule(
    schedules.positionBaseline,
    () =>
      runWithLock("dailyPerformanceBaseline", async () => {
        console.log(
          `[CRON] Starting daily performance baseline at ${new Date().toISOString()}`,
        );

        await Promise.all([
          captureDailyPositionPerformanceBaseline(),
          captureDailyTradePerformanceBaseline(),
        ]);

        console.log(
          `[CRON] Daily performance baseline completed at ${new Date().toISOString()}`,
        );
      }),
    {
      scheduled: enableCrons,
    },
  );

  activeJobs.add(positionBaselineJob);

  // --------------------------------------------------
  // EXPIRED AUTOPLAN CLOSURE
  // --------------------------------------------------

  const expiredPlansJob = cron.schedule(
    schedules.expiredPlans,
    () =>
      runWithLock("expiredPlans", async () => {
        console.log(
          `[CRON] Starting expired plans check at ${new Date().toISOString()}`,
        );

        const result = await closeExpiredPlans();

        console.log("[CRON] Expired plans check completed:", result);

        return result;
      }),
    {
      scheduled: enableCrons,
    },
  );

  activeJobs.add(expiredPlansJob);

  // --------------------------------------------------
  //CURRENCY UPDATE
  // --------------------------------------------------

  const currencyUpdateJob = cron.schedule(
    schedules.currencyUpdate,
    () =>
      runWithLock("currencyUpdate", async () => {
        console.log(
          `[CRON] Starting currency update at ${new Date().toISOString()}`,
        );

        const result = await updateCurrency();

        console.log("[CRON] Currency update completed:", result);

        return result;
      }),
    {
      scheduled: enableCrons,
    },
  );

  activeJobs.add(currencyUpdateJob);

  // --------------------------------------------------
  // TIER JOB
  // --------------------------------------------------

  const tierUpdateJob = cron.schedule(
    schedules.tierPerformance,
    () =>
      runWithLock("tierPerformance", async () => {
        console.log(`[CRON] Starting tier update ${new Date().toISOString()}`);

        const result = await runTierJob();

        console.log("[CRON] Tier update completed:", result);

        return result;
      }),
    {
      scheduled: enableCrons,
    },
  );

  activeJobs.add(tierUpdateJob);

  // --------------------------------------------------
  // ASSET UPDATE + POSITION PERFORMANCE
  // --------------------------------------------------

  const assetUpdateJob = cron.schedule(
    schedules.assetUpdate,
    () => runWithLock(MARKET_DATA_LOCK, runMarketDataPipeline),
    {
      scheduled: enableCrons,
    },
  );

  activeJobs.add(assetUpdateJob);

  // --------------------------------------------------
  // POSITION PERFORMANCE
  // --------------------------------------------------

  const positionJob = cron.schedule(
    schedules.positionPerformance,
    () => runWithLock(MARKET_DATA_LOCK, updatePositionsPerformance),
    {
      scheduled: enableCrons,
    },
  );

  activeJobs.add(positionJob);

  // --------------------------------------------------
  // WALLET PERFORMANCE
  // --------------------------------------------------

  const walletJob = cron.schedule(
    schedules.walletPerformance,
    () =>
      runWithLock("walletPerformance", async () => {
        console.log(
          `[CRON] Starting wallet performance update at ${new Date().toISOString()}`,
        );

        const result = await updateWalletPerformance();

        console.log(
          `[CRON] Wallet performance update completed at ${new Date().toISOString()}`,
        );

        return result;
      }),
    {
      scheduled: enableCrons,
    },
  );

  activeJobs.add(walletJob);

  // --------------------------------------------------
  // TRADE PERFORMANCE
  // --------------------------------------------------

  const tradeJob = cron.schedule(
    schedules.tradePerformance,
    () => runWithLock("tradePerformance", updateTradePerformance),
    {
      scheduled: enableCrons,
    },
  );

  activeJobs.add(tradeJob);

  console.log(
    `[CRON] Initialized ${activeJobs.size} cron jobs in ${
      process.env.NODE_ENV
    } mode (ENABLE_CRONS=${process.env.ENABLE_CRONS || "unset"})`,
  );

  console.log("[CRON] Job schedules:", schedules);
}

// --------------------------------------------------
// SHUTDOWN
// --------------------------------------------------

function shutdownCronJobs() {
  if (activeJobs.size === 0) {
    console.log("[CRON] No cron jobs to shutdown");
    return;
  }

  console.log(`[CRON] Shutting down ${activeJobs.size} cron jobs...`);

  for (const job of activeJobs) {
    try {
      job.stop();
    } catch (error) {
      console.error("[CRON] Error stopping job:", error);
    }
  }

  activeJobs.clear();

  console.log("[CRON] All cron jobs stopped");
}

// --------------------------------------------------
// DEVELOPMENT ROUTES
// --------------------------------------------------

if (process.env.NODE_ENV === "development") {
  const devRouter = express.Router();

  // Update trade performance
  devRouter.get("/performance", async (req, res) => {
    try {
      const result = await runWithLock(
        "tradePerformance",
        updateTradePerformance,
      );

      if (result.skipped) {
        return res.status(409).json({
          status: "skipped",
          message: result.reason,
        });
      }

      return res.json({
        status: "completed",
        type: "trade",
        result: result.result,
      });
    } catch (error) {
      return res.status(500).json({
        error: error.message,
      });
    }
  });

  // Update position performance
  devRouter.get("/positions", async (req, res) => {
    try {
      const result = await runWithLock(
        MARKET_DATA_LOCK,
        updatePositionsPerformance,
      );

      if (result.skipped) {
        return res.status(409).json({
          status: "skipped",
          message: result.reason,
        });
      }

      return res.json({
        status: "completed",
        type: "position",
        result: result.result,
      });
    } catch (error) {
      return res.status(500).json({
        error: error.message,
      });
    }
  });

  // Update trade and position performance
  devRouter.get("/all", async (req, res) => {
    try {
      const tradeResult = await runWithLock(
        "tradePerformance",
        updateTradePerformance,
      );

      if (tradeResult.skipped) {
        return res.status(409).json({
          status: "skipped",
          message: tradeResult.reason,
        });
      }

      const positionResult = await runWithLock(
        MARKET_DATA_LOCK,
        updatePositionsPerformance,
      );

      if (positionResult.skipped) {
        return res.status(409).json({
          status: "partially_completed",
          message: positionResult.reason,
          tradeResult: tradeResult.result,
        });
      }

      return res.json({
        status: "completed",
        type: "all",
        tradeResult: tradeResult.result,
        positionResult: positionResult.result,
      });
    } catch (error) {
      return res.status(500).json({
        error: error.message,
      });
    }
  });

  // Manually run the complete market data pipeline
  devRouter.get("/market-data", async (req, res) => {
    try {
      const result = await runWithLock(MARKET_DATA_LOCK, runMarketDataPipeline);

      if (result.skipped) {
        return res.status(409).json({
          status: "skipped",
          message: result.reason,
        });
      }

      return res.json({
        status: "completed",
        type: "market-data",
        result: result.result,
      });
    } catch (error) {
      return res.status(500).json({
        error: error.message,
      });
    }
  });

  module.exports = {
    initCronJobs,
    shutdownCronJobs,
    devRouter,
  };
} else {
  module.exports = {
    initCronJobs,
    shutdownCronJobs,
  };
}
