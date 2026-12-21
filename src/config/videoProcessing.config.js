import "dotenv/config";

import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { FFMPEG_RESOLUTIONS } from "./ffmpeg.config.js";

const parseBoundedInteger = (value, defaultValue, name, maximum) => {
    const parsed = value?.trim() ? Number(value) : defaultValue;
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }

    return parsed;
};

const tempDirectory = process.env.VIDEO_PROCESSING_TEMP_DIR?.trim()
    || join(tmpdir(), "mediaengine-video-processing");
if (!isAbsolute(tempDirectory) || /[\u0000-\u001f\u007f]/u.test(tempDirectory)) {
    throw new TypeError("VIDEO_PROCESSING_TEMP_DIR must be an absolute local path");
}

export const MAX_VIDEO_SOURCE_BYTES = parseBoundedInteger(
    process.env.MAX_VIDEO_SOURCE_BYTES,
    2_000_000_000,
    "MAX_VIDEO_SOURCE_BYTES",
    10_000_000_000
);
export const MAX_VIDEO_DURATION_SECONDS = parseBoundedInteger(
    process.env.MAX_VIDEO_DURATION_SECONDS,
    3_600,
    "MAX_VIDEO_DURATION_SECONDS",
    86_400
);
export const MAX_VIDEO_WIDTH = parseBoundedInteger(
    process.env.MAX_VIDEO_WIDTH,
    3840,
    "MAX_VIDEO_WIDTH",
    7680
);
export const MAX_VIDEO_HEIGHT = parseBoundedInteger(
    process.env.MAX_VIDEO_HEIGHT,
    2160,
    "MAX_VIDEO_HEIGHT",
    4320
);
export const MAX_CONCURRENT_VIDEO_JOBS = parseBoundedInteger(
    process.env.FFMPEG_MAX_CONCURRENT_JOBS,
    2,
    "FFMPEG_MAX_CONCURRENT_JOBS",
    8
);
const configuredResolutions = process.env.VIDEO_VARIANT_RESOLUTIONS?.trim()
    || "360p,480p,720p,1080p";
const variantResolutions = configuredResolutions.split(",").map(
    (resolution) => resolution.trim()
);
if (
    variantResolutions.some(
        (resolution) => !Object.hasOwn(FFMPEG_RESOLUTIONS, resolution)
    )
    || new Set(variantResolutions).size !== variantResolutions.length
) {
    throw new TypeError(
        `VIDEO_VARIANT_RESOLUTIONS must be unique supported values: ${Object.keys(FFMPEG_RESOLUTIONS).join(", ")}`
    );
}

export const VIDEO_PROCESSING_TEMP_DIR = tempDirectory;
export const VIDEO_VARIANT_RESOLUTIONS = Object.freeze(variantResolutions);
export const VIDEO_INTENT_RECONCILE_INTERVAL_MS = parseBoundedInteger(
    process.env.VIDEO_INTENT_RECONCILE_INTERVAL_MS,
    5_000,
    "VIDEO_INTENT_RECONCILE_INTERVAL_MS",
    60_000
);
