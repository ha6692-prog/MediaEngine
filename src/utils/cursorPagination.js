import mongoose from "mongoose";
import { ApiError } from "./ApiError.js";

export const encodeCursor = ({ createdAt, _id }) => {
    if (
        !(createdAt instanceof Date)
        || !mongoose.Types.ObjectId.isValid(_id)
    ) {
        throw new TypeError("Cursor values are invalid");
    }
    return Buffer.from(
        JSON.stringify({
            createdAt: createdAt.toISOString(),
            _id: String(_id)
        })
    ).toString("base64url");
};

export const decodeCursor = (value) => {
    if (typeof value !== "string" || value.length < 8 || value.length > 512) {
        throw new ApiError(400, "cursor must be a valid pagination cursor");
    }
    try {
        const parsed = JSON.parse(
            Buffer.from(value, "base64url").toString("utf8")
        );
        const createdAt = new Date(parsed.createdAt);
        if (
            !Number.isFinite(createdAt.getTime())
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
