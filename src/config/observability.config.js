import "dotenv/config";

const parsePort = (value, name, minimum, maximum) => {
    const parsed = value?.trim() ? Number(value) : undefined;
    if (
        parsed !== undefined
        && (
            !Number.isSafeInteger(parsed)
            || parsed < minimum
            || parsed > maximum
        )
    ) {
        throw new RangeError(
            `${name} must be an integer from ${minimum} to ${maximum}`
        );
    }
    return parsed;
};

export const LOG_LEVEL = process.env.LOG_LEVEL?.trim()
    || (process.env.NODE_ENV === "production" ? "info" : "debug");
export const METRICS_ENABLED =
    process.env.METRICS_ENABLED?.trim().toLowerCase() !== "false";
export const METRICS_TOKEN = process.env.METRICS_TOKEN?.trim() || null;
export const METRICS_SAMPLE_INTERVAL_MS = parsePort(
    process.env.METRICS_SAMPLE_INTERVAL_MS,
    "METRICS_SAMPLE_INTERVAL_MS",
    1_000,
    60_000
) ?? 10_000;
