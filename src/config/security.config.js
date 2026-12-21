import "dotenv/config";

const parseCorsOrigins = (value) => {
    if (!value?.trim()) return [];
    const origins = value.split(",").map((origin) => origin.trim()).filter(Boolean);
    for (const origin of origins) {
        try {
            const url = new URL(origin);
            if (url.protocol !== "http:" && url.protocol !== "https:") {
                throw new Error("Invalid CORS protocol");
            }
        } catch {
            throw new TypeError("CORS_ORIGINS must contain valid HTTP(S) origins");
        }
    }
    return [...new Set(origins)];
};

const parseTrustProxyHops = (value) => {
    const parsed = value?.trim() ? Number(value) : (
        process.env.NODE_ENV === "production" ? 1 : 0
    );
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 32) {
        throw new RangeError("TRUST_PROXY_HOPS must be an integer from 0 to 32");
    }
    return parsed;
};

export const CORS_ORIGINS = Object.freeze(parseCorsOrigins(
    process.env.CORS_ORIGINS
));
export const TRUST_PROXY_HOPS = parseTrustProxyHops(
    process.env.TRUST_PROXY_HOPS
);
export const JWT_ISSUER = process.env.JWT_ISSUER?.trim() || undefined;
export const JWT_AUDIENCE = process.env.JWT_AUDIENCE?.trim() || undefined;
