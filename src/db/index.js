import mongoose from "mongoose";
import { DB_NAME } from "../constants.js";
import { childLogger } from "../utils/logger.js";
import { recordMongoCommand } from "../utils/metrics.js";

const databaseLogger = childLogger({ component: "mongodb" });

const parseBoundedTimeout = (name, defaultValue, minimum, maximum) => {
  const parsed = process.env[name]?.trim()
    ? Number(process.env[name])
    : defaultValue;
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new RangeError(
      `${name} must be an integer from ${minimum} to ${maximum}`
    );
  }
  return parsed;
};

const connectDB = async () => {
  try {
    const dbName = process.env.MONGODB_DB_NAME?.trim() || DB_NAME;
    const monitorCommands =
      process.env.MONGODB_COMMAND_METRICS?.trim().toLowerCase() === "true";
    const connectionInstance = await mongoose.connect(process.env.MONGODB_URI, {
      dbName,
      monitorCommands,
      serverSelectionTimeoutMS: parseBoundedTimeout(
        "MONGODB_SERVER_SELECTION_TIMEOUT_MS",
        5000,
        500,
        60000
      ),
      waitQueueTimeoutMS: parseBoundedTimeout(
        "MONGODB_WAIT_QUEUE_TIMEOUT_MS",
        5000,
        500,
        60000
      ),
      socketTimeoutMS: parseBoundedTimeout(
        "MONGODB_SOCKET_TIMEOUT_MS",
        30000,
        1000,
        300000
      ),
      bufferCommands: false
    });
    if (monitorCommands) {
      connectionInstance.connection.getClient().on(
        "commandStarted",
        ({ commandName }) => recordMongoCommand(commandName)
      );
    }

    databaseLogger.info({
      event: "mongodb_connected",
      database: dbName
    }, "MongoDB connected");
  } catch (error) {
    databaseLogger.error({
      event: "mongodb_connection_failed",
      errorCode: error?.code
    }, "MongoDB connection failed");
    throw error;
  }
};

export default connectDB;
