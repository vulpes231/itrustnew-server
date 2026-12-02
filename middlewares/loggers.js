const path = require("path");
const fs = require("fs");
const fsPromises = require("fs").promises;
const { format } = require("date-fns");
const { v4: uuid } = require("uuid");
const { getClientIp } = require("../utils/utils");

const logEvent = async (message, fileName) => {
  const currentDate = format(new Date(), "EEE-MMM-yyyy\thh:mm a");
  const logMsg = `${currentDate}\t${uuid()}\t${message}`;

  console.log(logMsg);
  const logPath = path.join(__dirname, "../logs");
  const logFilePath = path.join(logPath, fileName);
  try {
    if (!fs.existsSync(logPath)) {
      await fsPromises.mkdir(logPath);
    }
    await fsPromises.appendFile(logFilePath, logMsg);
  } catch (error) {
    console.log("object", error.message);
  }
};

function reqLogger(req, res, next) {
  const clientIp = getClientIp(req);
  const startTime = Date.now();

  res.on("finish", () => {
    const duration = Date.now() - startTime;

    void logEvent(
      `${req.method}\t${req.originalUrl}\tstatus:${res.statusCode}\tduration:${duration}ms\tip:${clientIp}\n`,
      "reqs.txt",
    );
  });

  res.on("close", () => {
    if (!res.writableEnded) {
      void logEvent(
        `${req.method}\t${req.originalUrl}\tCONNECTION_CLOSED_BEFORE_RESPONSE\tip:${clientIp}\n`,
        "reqs.txt",
      );
    }
  });

  next();
}

function errorLogger(err, req, res, next) {
  void logEvent(
    `${req.method} ${req.originalUrl}\n${err.message}\n${err.stack}\n`,
    "err.txt",
  );

  next(err);
}

module.exports = { logEvent, reqLogger, errorLogger };
