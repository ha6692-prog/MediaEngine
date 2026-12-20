import { createHash } from "node:crypto";

import {
    isRedisReady,
    redisClient
} from "../config/redis.js";
import { CACHE_NAMESPACE } from "../utils/cacheKeys.js";

const RATE_LIMIT_LUA_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])

if ttl == -1 then
    redis.call('PEXPIRE', KEYS[1], ARGV[1])
    ttl = tonumber(ARGV[1])
end

return { count, ttl }
`;

const createRateLimitKey = (identifier) => {
    if (typeof identifier !== "string" || identifier.trim().length === 0) {
        throw new TypeError("Rate-limit identifier must be a non-empty string");
    }

    const identifierHash = createHash("sha256")
        .update(identifier)
        .digest("hex");

    return `${CACHE_NAMESPACE}:rate-limit:${identifierHash}`;
};

const unavailableResult = {
    available: false,
    allowed: null,
    count: null,
    remaining: null,
    retryAfter: null
};

const checkRateLimit = async (identifier, maxRequests, windowSeconds) => {
    if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) {
        throw new RangeError("Maximum requests must be a positive safe integer");
    }
    if (!Number.isSafeInteger(windowSeconds) || windowSeconds < 1) {
        throw new RangeError("Window duration must be a positive safe integer");
    }

    const windowMilliseconds = windowSeconds * 1_000;
    if (!Number.isSafeInteger(windowMilliseconds)) {
        throw new RangeError("Window duration is too large");
    }

    const key = createRateLimitKey(identifier);
    if (!isRedisReady()) {
        return { ...unavailableResult };
    }

    try {
        const result = await redisClient.eval(RATE_LIMIT_LUA_SCRIPT, {
            keys: [key],
            arguments: [String(windowMilliseconds)]
        });

        if (!Array.isArray(result) || result.length !== 2) {
            throw new Error("Redis returned an invalid rate-limit result");
        }

        const count = Number(result[0]);
        const ttlMilliseconds = Number(result[1]);
        if (
            !Number.isSafeInteger(count)
            || count < 1
            || !Number.isSafeInteger(ttlMilliseconds)
            || ttlMilliseconds < 0
        ) {
            throw new Error("Redis returned invalid rate-limit counter values");
        }

        return {
            available: true,
            allowed: count <= maxRequests,
            count,
            remaining: Math.max(0, maxRequests - count),
            retryAfter: Math.ceil(ttlMilliseconds / 1_000)
        };
    } catch (error) {
        console.error("Rate-limit check failed:", error.message);
        return { ...unavailableResult };
    }
};

export {
    checkRateLimit,
    createRateLimitKey
};
