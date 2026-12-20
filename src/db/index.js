import mongoose from "mongoose";
import { DB_NAME } from "../constants.js";

const connectDB = async () => {
  try {
    const dbName = process.env.MONGODB_DB_NAME?.trim() || DB_NAME;
    const connectionInstance = await mongoose.connect(process.env.MONGODB_URI, {
      dbName,
    });

    console.log(
      `MongoDB connected: ${connectionInstance.connection.host}/${dbName}`
    );
  } catch (error) {
    console.error("MongoDB connection failed:", error);
    throw error;
  }
};

export default connectDB;
