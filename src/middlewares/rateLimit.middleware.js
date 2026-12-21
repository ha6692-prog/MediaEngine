import { createHash } from "node:crypto";
import { isIP } from "node:net";

import { checkRateLimit } from "../services/rateLimit.service.js";
import { ApiError } from "../utils/ApiError.js";
import { recordRateLimitedRequest } from "../utils/metrics.js";

const validPolicyName = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,63}$/;
const validKeyBy = new Set(["ip", "user"]);
const validFailModes = new Set(["open", "closed"]);

const expandIPv6Address = (address) => {
    let normalizedAddress = address.toLowerCase();

    if (normalizedAddress.includes(".")) {
        const lastColon = normalizedAddress.lastIndexOf(":");
        const ipv4Tail = normalizedAddress.slice(lastColon + 1);
        const octets = ipv4Tail.split(".").map(Number);
        if (octets.length !== 4 || octets.some((octet) => octet > 255)) {
            throw new TypeError("Invalid IPv4-mapped IPv6 address");
        }

        const firstGroup = ((octets[0] << 8) | octets[1]).toString(16);
        const secondGroup = ((octets[2] << 8) | octets[3]).toString(16);
        normalizedAddress =
            `${normalizedAddress.slice(0, lastColon + 1)}` +
            `${firstGroup}:${secondGroup}`;
    }

    const halves = normalizedAddress.split("::");
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves.length === 2 && halves[1]
        ? halves[1].split(":")
        : [];
    const missingGroups = 8 - left.length - right.length;

    if (
        halves.length > 2
        || (halves.length === 1 && missingGroups !== 0)
        || (halves.length === 2 && missingGroups < 1)
    ) {
        throw new TypeError("Invalid IPv6 address");
    }

    const groups = halves.length === 1
        ? left
        : [...left, ...Array(missingGroups).fill("0"), ...right];
    if (groups.some((group) => !/^[\da-f]{1,4}$/i.test(group))) {
        throw new TypeError("Invalid IPv6 address");
    }

    return groups.map((group) => Number.parseInt(group, 16));
};

export const normalizeRateLimitIp = (ipAddress) => {
    if (typeof ipAddress !== "string") {
        throw new TypeError("Client IP address must be a string");
    }

    const ip = ipAddress.trim();
    const ipVersion = isIP(ip);
    if (ipVersion === 4) {
        return `ipv4:${ip}`;
    }
    if (ipVersion !== 6) {
        throw new TypeError("Client IP address is invalid");
    }

    const groups = expandIPv6Address(ip);
    const isIPv4Mapped =
        groups.slice(0, 5).every((group) => group === 0)
        && groups[5] === 0xffff;

    if (isIPv4Mapped) {
        const octets = [
            groups[6] >> 8,
            groups[6] & 0xff,
            groups[7] >> 8,
            groups[7] & 0xff
        ];
        return `ipv4:${octets.join(".")}`;
    }

    const subnet = groups
        .slice(0, 4)
        .map((group) => group.toString(16))
        .join(":");
    return `ipv6:${subnet}/64`;
};

export const createRateLimitIdentifier = (policyName, keyBy, identity) => {
    if (
        typeof policyName !== "string"
        || !validPolicyName.test(policyName)
        || !validKeyBy.has(keyBy)
    ) {
        throw new TypeError("Rate-limit policy name or identity type is invalid");
    }

    const normalizedIdentity = keyBy === "ip"
        ? normalizeRateLimitIp(identity)
        : typeof identity === "string" && identity.trim()
            ? identity.trim().toLowerCase()
            : null;

    if (!normalizedIdentity) {
        throw new TypeError("Rate-limit identity must be a non-empty string");
    }

    const digest = createHash("sha256")
        .update(`${policyName}:${keyBy}:${normalizedIdentity}`)
        .digest("hex");

    return `${policyName}:${digest}`;
};

const getRequestIdentity = (req, keyBy) => {
    if (keyBy === "ip") {
        const ipAddress = req.ip ?? req.socket?.remoteAddress;
        if (typeof ipAddress !== "string" || !ipAddress) {
            throw new ApiError(500, "Could not determine client IP address");
        }
        return ipAddress;
    }

    const userId = req.user?._id ?? req.user?.id;
    if (userId === undefined || userId === null || !String(userId).trim()) {
        throw new ApiError(401, "Authentication required");
    }
    return String(userId);
};

const setRateLimitHeaders = (res, policy, result) => {
    res.setHeader("RateLimit-Limit", String(policy.maxRequests));
    res.setHeader(
        "RateLimit-Policy",
        `${policy.maxRequests};w=${policy.windowSeconds}`
    );
    res.setHeader("X-RateLimit-Limit", String(policy.maxRequests));

    if (!result.available) {
        return;
    }

    const remaining = Math.max(0, result.remaining);
    const reset = Math.max(0, result.retryAfter);
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(reset));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(reset));
};

const isDevelopmentBenchmarkBypassEnabled = () =>
    process.env.NODE_ENV === "development"
    && process.env.RATE_LIMIT_ENABLED === "false";

export const createRateLimiter = (policy) => {
    if (
        !policy
        || typeof policy.name !== "string"
        || !validPolicyName.test(policy.name)
    ) {
        throw new TypeError("Rate-limit policy name is invalid");
    }
    if (!Number.isSafeInteger(policy.maxRequests) || policy.maxRequests < 1) {
        throw new RangeError("Maximum requests must be a positive safe integer");
    }
    if (!Number.isSafeInteger(policy.windowSeconds) || policy.windowSeconds < 1) {
        throw new RangeError("Window duration must be a positive safe integer");
    }
    if (!Number.isSafeInteger(policy.windowSeconds * 1_000)) {
        throw new RangeError("Window duration is too large");
    }
    if (!validKeyBy.has(policy.keyBy)) {
        throw new TypeError("Rate-limit identity type must be ip or user");
    }
    if (!validFailModes.has(policy.failMode)) {
        throw new TypeError("Rate-limit failure mode must be open or closed");
    }

    return async (req, res, next) => {
        if (isDevelopmentBenchmarkBypassEnabled()) {
            res.setHeader("RateLimit-Bypass", "true");
            return next();
        }

        try {
            const identity = getRequestIdentity(req, policy.keyBy);
            const identifier = createRateLimitIdentifier(
                policy.name,
                policy.keyBy,
                identity
            );
            const result = await checkRateLimit(
                identifier,
                policy.maxRequests,
                policy.windowSeconds
            );

            setRateLimitHeaders(res, policy, result);

            if (!result.available) {
                if (policy.failMode === "open") {
                    return next();
                }

                res.setHeader("Retry-After", "1");
                recordRateLimitedRequest(policy.name);
                return res.status(503).json({
                    statusCode: 503,
                    success: false,
                    message: "Rate limiting is temporarily unavailable",
                    data: null,
                    errors: []
                });
            }

            if (!result.allowed) {
                const retryAfter = Math.max(1, result.retryAfter);
                recordRateLimitedRequest(policy.name);
                res.setHeader("Retry-After", String(retryAfter));
                return next(new ApiError(429, "Too many requests"));
            }

            return next();
        } catch (error) {
            return next(error);
        }
    };
};
