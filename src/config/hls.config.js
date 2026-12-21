import "dotenv/config";

import { isAbsolute, resolve } from "node:path";

const parseInteger = (value, defaultValue, name, minimum, maximum) => {
    const parsed = value?.trim() ? Number(value) : defaultValue;
    if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
        throw new RangeError(
            `${name} must be an integer from ${minimum} to ${maximum}`
        );
    }
    return parsed;
};

export const HLS_SEGMENT_DURATION_SECONDS = parseInteger(
    process.env.HLS_SEGMENT_DURATION_SECONDS,
    6,
    "HLS_SEGMENT_DURATION_SECONDS",
    2,
    30
);

const provider = process.env.HLS_STORAGE_PROVIDER?.trim().toLowerCase() || "local";
if (!["local"].includes(provider)) {
    throw new TypeError(
        "HLS_STORAGE_PROVIDER is unsupported; use local"
    );
}

const storageDirectory = process.env.HLS_STORAGE_DIR?.trim()
    || resolve(process.cwd(), "storage", "hls");
if (!isAbsolute(storageDirectory) || /[\u0000-\u001f\u007f]/u.test(storageDirectory)) {
    throw new TypeError("HLS_STORAGE_DIR must be an absolute local path");
}

export const HLS_STORAGE_PROVIDER = provider;
export const HLS_STORAGE_DIR = storageDirectory;
