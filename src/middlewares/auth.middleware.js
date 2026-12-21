import jwt from "jsonwebtoken";
import mongoose from "mongoose";

import { User } from "../models/user.model.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
    JWT_AUDIENCE,
    JWT_ISSUER
} from "../config/security.config.js";

const getCookieValue = (cookieHeader, name) => {
    if (typeof cookieHeader !== "string") {
        return undefined;
    }

    for (const cookie of cookieHeader.split(";")) {
        const separatorIndex = cookie.indexOf("=");
        if (separatorIndex === -1) {
            continue;
        }

        const key = cookie.slice(0, separatorIndex).trim();
        if (key !== name) {
            continue;
        }

        const value = cookie.slice(separatorIndex + 1).trim();
        try {
            return decodeURIComponent(value);
        } catch {
            return value;
        }
    }

    return undefined;
};

export const verifyJWT = asyncHandler(async (req, res, next) => {
    const cookieToken = req.cookies?.accessToken
        ?? getCookieValue(req.headers?.cookie, "accessToken");

    const authorization = req.headers?.authorization;
    const bearerToken = typeof authorization === "string"
        && /^Bearer\s+/i.test(authorization)
        ? authorization.replace(/^Bearer\s+/i, "").trim()
        : undefined;

    let token = cookieToken || bearerToken;

    if (!token) {
        throw new ApiError(401, "Authentication required");
    }

    const secret = process.env.ACCESS_TOKEN_SECRET;
    if (!secret) {
        throw new ApiError(
            500,
            "ACCESS_TOKEN_SECRET environment variable is required"
        );
    }

    let decoded;
    try {
        const verifyOptions = {
            algorithms: ["HS256"],
            ...(JWT_ISSUER ? { issuer: JWT_ISSUER } : {}),
            ...(JWT_AUDIENCE ? { audience: JWT_AUDIENCE } : {})
        };
        try {
            decoded = jwt.verify(token, secret, verifyOptions);
        } catch (error) {
            if (cookieToken && bearerToken && cookieToken !== bearerToken) {
                decoded = jwt.verify(bearerToken, secret, verifyOptions);
            } else {
                throw error;
            }
        }
    } catch (error) {
        if (error?.name === "TokenExpiredError") {
            throw new ApiError(401, "Access token expired");
        }
        throw new ApiError(401, "Invalid access token");
    }

    if (
        typeof decoded !== "object"
        || typeof decoded._id !== "string"
        || !mongoose.Types.ObjectId.isValid(decoded._id)
    ) {
        throw new ApiError(401, "Invalid access token payload");
    }

    const user = await User.findById(decoded._id)
        .select("-password -refreshToken -refreshTokenHash +tokenVersion");

    if (!user) {
        throw new ApiError(401, "Authenticated user no longer exists");
    }
    const tokenVersion = typeof decoded.tokenVersion === "number"
        ? decoded.tokenVersion
        : 0;
    if (tokenVersion !== (user.tokenVersion ?? 0)) {
        throw new ApiError(401, "Access token has been revoked");
    }

    req.user = user;
    next();
});
