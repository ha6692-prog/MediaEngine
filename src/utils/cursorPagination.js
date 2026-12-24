import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { ApiError } from "./ApiError.js";

export const createCursorScope = (filters) =>
    createHash("sha256")
        .update(JSON.stringify(filters))
        .digest("hex");

export const encodeCursor = ({ createdAt, _id }, scope) => {
    if (
        !(createdAt instanceof Date)
        || !/^[a-f\d]{24}$/i.test(String(_id))
        || !mongoose.Types.ObjectId.isValid(_id)
        || (scope !== undefined && typeof scope !== "string")
    ) {
        throw new TypeError("Cursor values are invalid");
    }
    const payload = {
        createdAt: createdAt.toISOString(),
        _id: String(_id)
    };
    if (scope !== undefined) {
        payload.version = 1;
        payload.scope = scope;
    }
    return Buffer.from(JSON.stringify(payload)).toString("base64url");
};

export const decodeCursor = (value, expectedScope) => {
    if (typeof value !== "string" || value.length < 8 || value.length > 512) {
        throw new ApiError(400, "cursor must be a valid pagination cursor");
    }
    try {
        if (
            !/^[A-Za-z0-9_-]+$/.test(value)
            || Buffer.from(value, "base64url").toString("base64url") !== value
        ) {
            throw new Error("Invalid cursor encoding");
        }
        const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
        const expectedKeys = expectedScope === undefined
            ? ["_id", "createdAt"]
            : ["_id", "createdAt", "scope", "version"];
        if (
            !parsed
            || typeof parsed !== "object"
            || Array.isArray(parsed)
            || Object.keys(parsed).sort().join(",") !== expectedKeys.join(",")
            || (expectedScope !== undefined
                && (parsed.version !== 1 || parsed.scope !== expectedScope))
        ) {
            throw new Error("Cursor scope or shape is invalid");
        }
        const createdAt = new Date(parsed.createdAt);
        if (
            typeof parsed.createdAt !== "string"
            || !Number.isFinite(createdAt.getTime())
            || createdAt.toISOString() !== parsed.createdAt
            || typeof parsed._id !== "string"
            || !/^[a-f\d]{24}$/i.test(parsed._id)
            || !mongoose.Types.ObjectId.isValid(parsed._id)
        ) {
            throw new Error("Invalid cursor fields");
        }
        return {
            createdAt,
            _id: new mongoose.Types.ObjectId(parsed._id)
        };
    } catch {
        throw new ApiError(400, "cursor must be a valid pagination cursor");
    }
};

export const compoundBeforeCursor = ({ createdAt, _id }) => ({
    $or: [
        { createdAt: { $lt: createdAt } },
        { createdAt, _id: { $lt: _id } }
    ]
});
