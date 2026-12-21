import multer from "multer";

import { ApiError } from "../utils/ApiError.js";
import { childLogger } from "../utils/logger.js";

const errorLogger = childLogger({ component: "http" });

const isHttpErrorStatus = (statusCode) =>
    Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599;

const fieldErrors = (fields, message = "Invalid value") =>
    fields.map((field) => ({ field, message }));

export const errorMiddleware = (err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }

    let statusCode = 500;
    let message = "Internal Server Error";
    let errors = [];
    let isUnexpected = true;

    if (
        err instanceof ApiError &&
        isHttpErrorStatus(err.statusCode) &&
        err.statusCode < 500
    ) {
        statusCode = err.statusCode;
        message = err.message || "Request failed";
        errors = Array.isArray(err.errors) ? err.errors : [];
        isUnexpected = false;
    } else if (err?.name === "ValidationError") {
        statusCode = 400;
        message = "Validation failed";
        errors = fieldErrors(Object.keys(err.errors || {}));
        isUnexpected = false;
    } else if (err?.name === "CastError") {
        statusCode = 400;
        message = "Invalid value";
        errors = err.path ? fieldErrors([err.path]) : [];
        isUnexpected = false;
    } else if (err?.code === 11000) {
        statusCode = 409;
        message = "A record with the provided value already exists";
        errors = fieldErrors(Object.keys(err.keyPattern || {}), "Already exists");
        isUnexpected = false;
    } else if (err instanceof multer.MulterError) {
        statusCode = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
        message = err.code === "LIMIT_FILE_SIZE"
            ? "Uploaded file exceeds the maximum allowed size"
            : "Invalid file upload";
        isUnexpected = false;
    } else if (
        err?.type === "entity.parse.failed" ||
        (err instanceof SyntaxError && Object.hasOwn(err, "body"))
    ) {
        statusCode = 400;
        message = "Malformed JSON request";
        isUnexpected = false;
    } else if (
        err?.name === "PayloadTooLargeError"
        || err?.status === 413
        || err?.statusCode === 413
    ) {
        statusCode = 413;
        message = "Request payload exceeds the configured size limit";
        isUnexpected = false;
    }

    if (isUnexpected) {
        errorLogger.error({
            event: "unhandled_application_error",
            name: err?.name || "UnknownError",
            code: err?.code
        }, "Unhandled application error");
    }

    return res.status(statusCode).json({
        statusCode,
        success: false,
        message,
        data: null,
        errors
    });
};

export default errorMiddleware;
