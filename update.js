require("dotenv").config();

const mongoose = require("mongoose");
const { updateCurrency } = require("./jobs/customJobs");
const { setServers } = require("node:dns");
setServers(["1.1.1.1"]);

async function run() {
  try {
    console.log("[MANUAL] Connecting to database...");

    await mongoose.connect(process.env.DATABASE_URI);

    console.log("[MANUAL] Database connected.");

    const result = await updateCurrency();

    console.log("[MANUAL] Currency update completed:", result);
  } catch (error) {
    console.error("[MANUAL] Currency update failed:", error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log("[MANUAL] Database connection closed.");
  }
}

run();
