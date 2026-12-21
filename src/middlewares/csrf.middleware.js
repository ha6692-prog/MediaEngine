import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { ApiError } from "../utils/ApiError.js";

const CSRF_COOKIE = "csrfToken";
const CSRF_HEADER = "x-csrf-token";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const getSecret = () =>
    process.env.CSRF_SECRET
    || process.env.ACCESS_TOKEN_SECRET;

const cookieOptions = () => ({
    httpOnly: false,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 15 * 60 * 1000
});

const sign = (value, secret) =>
    createHmac("sha256", secret).update(value).digest("base64url");

export const issueCsrfToken = (req, res) => {
    const secret = getSecret();
    if (!secret) {
        throw new ApiError(500, "CSRF secret is not configured");
    }
    const nonce = randomBytes(24).toString("base64url");
    const signature = sign(nonce, secret);
    const token = `${nonce}.${signature}`;
    res.cookie(CSRF_COOKIE, token, cookieOptions());
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
        statusCode: 200,
        success: true,
        data: { csrfToken: token },
        message: "CSRF token issued"
    });
};

export const csrfProtection = (req, res, next) => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) return next();

    const authorization = req.headers.authorization;
    if (typeof authorization === "string" && /^Bearer\s+/i.test(authorization)) {
        return next();
    }
    if (!req.headers.cookie?.includes("accessToken=")) {
        return next();
    }

    const secret = getSecret();
    if (!secret) return next(new ApiError(500, "CSRF secret is not configured"));

    const submitted = req.headers[CSRF_HEADER];
    if (typeof submitted !== "string") {
        return next(new ApiError(403, "CSRF token is required"));
    }
    const separator = submitted.lastIndexOf(".");
    if (separator < 1) {
        return next(new ApiError(403, "Invalid CSRF token"));
    }
    const nonce = submitted.slice(0, separator);
    const signature = submitted.slice(separator + 1);
    let validSignature;
    try {
        const expected = Buffer.from(sign(nonce, secret));
        const supplied = Buffer.from(signature);
        validSignature =
            expected.length === supplied.length
            && timingSafeEqual(expected, supplied);
    } catch {
        validSignature = false;
    }
    if (!validSignature) {
        return next(new ApiError(403, "Invalid CSRF token"));
    }

    const cookieToken = req.cookies?.[CSRF_COOKIE];
    if (typeof cookieToken !== "string") {
        return next(new ApiError(403, "CSRF cookie is required"));
    }
    const cookieBytes = Buffer.from(cookieToken);
    const submittedBytes = Buffer.from(submitted);
    if (
        cookieBytes.length !== submittedBytes.length
        || !timingSafeEqual(cookieBytes, submittedBytes)
    ) {
        return next(new ApiError(403, "Invalid CSRF token"));
    }
    return next();
};
