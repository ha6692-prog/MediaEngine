import "dotenv/config";

const createPolicy = (
    name,
    maxRequests,
    windowSeconds,
    keyBy,
    failMode
) => Object.freeze({
    name,
    maxRequests,
    windowSeconds,
    keyBy,
    failMode
});

export const RATE_LIMIT_POLICIES = Object.freeze({
    api: createPolicy("api", 300, 900, "ip", "open"),
    login: createPolicy("login", 10, 900, "ip", "closed"),
    registration: createPolicy("registration", 5, 3_600, "ip", "closed"),
    refreshToken: createPolicy("refresh-token", 30, 900, "ip", "closed"),
    videoListing: createPolicy("video-listing", 120, 60, "ip", "open"),
    authenticatedUpload: createPolicy(
        "authenticated-upload",
        10,
        900,
        "user",
        "closed"
    ),
    videoUpload: createPolicy(
        "video-upload",
        3,
        3_600,
        "user",
        "closed"
    ),
    processingRetry: createPolicy(
        "processing-retry",
        5,
        900,
        "user",
        "closed"
    )
});
