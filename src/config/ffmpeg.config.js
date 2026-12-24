import "dotenv/config";

import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

const RESOLUTIONS = Object.freeze({
    "2160p": Object.freeze({ width: 3840, height: 2160 }),
    "1440p": Object.freeze({ width: 2560, height: 1440 }),
    "1080p": Object.freeze({ width: 1920, height: 1080 }),
    "720p": Object.freeze({ width: 1280, height: 720 }),
    "480p": Object.freeze({ width: 854, height: 480 }),
    "360p": Object.freeze({ width: 640, height: 360 })
});
const MAX_TIMEOUT_MS = 3_600_000;
const ENCODER_PRESETS = new Set([
    "ultrafast",
    "superfast",
    "veryfast",
    "faster",
    "fast",
    "medium",
    "slow",
    "slower",
    "veryslow"
]);
const encoderMode = process.env.FFMPEG_ENCODER_MODE?.trim().toLowerCase()
    || "cpu";
if (!["cpu", "gpu", "auto"].includes(encoderMode)) {
    throw new TypeError("FFMPEG_ENCODER_MODE must be cpu, gpu, or auto");
}
const gpuFallbackValue = process.env.FFMPEG_GPU_FALLBACK?.trim().toLowerCase()
    || "false";
if (!["true", "false"].includes(gpuFallbackValue)) {
    throw new TypeError("FFMPEG_GPU_FALLBACK must be true or false");
}
const nvencPreset = process.env.FFMPEG_NVENC_PRESET?.trim().toLowerCase()
    || "p4";
if (!/^p[1-7]$/.test(nvencPreset)) {
    throw new TypeError("FFMPEG_NVENC_PRESET must be from p1 to p7");
}

const parseExecutablePath = (value, name, executableName) => {
    const executable = value?.trim() || executableName;
    if (
        /[\u0000-\u001f\u007f"]/u.test(executable)
        || ![executableName, `${executableName}.exe`].includes(
            basename(executable).toLowerCase()
        )
        || (executable.includes("\\") || executable.includes("/"))
            && !isAbsolute(executable)
    ) {
        throw new TypeError(
            `${name} must be a ${executableName} executable path or command`
        );
    }

    return isAbsolute(executable) ? executable : executableName;
};

const parseInteger = (value, defaultValue, name, minimum, maximum) => {
    const parsed = value?.trim() ? Number(value) : defaultValue;
    if (
        !Number.isSafeInteger(parsed)
        || parsed < minimum
        || parsed > maximum
    ) {
        throw new RangeError(
            `${name} must be an integer from ${minimum} to ${maximum}`
        );
    }

    return parsed;
};

const outputDirectory = process.env.FFMPEG_OUTPUT_DIR?.trim()
    || join(tmpdir(), "mediaengine-ffmpeg");
if (!isAbsolute(outputDirectory) || /[\u0000-\u001f\u007f]/u.test(outputDirectory)) {
    throw new TypeError("FFMPEG_OUTPUT_DIR must be an absolute local path");
}

const targetResolution = process.env.FFMPEG_TARGET_RESOLUTION?.trim() || "1080p";
if (!Object.hasOwn(RESOLUTIONS, targetResolution)) {
    throw new RangeError(
        `FFMPEG_TARGET_RESOLUTION must be one of ${Object.keys(RESOLUTIONS).join(", ")}`
    );
}

const videoCrf = parseInteger(
    process.env.FFMPEG_VIDEO_CRF,
    23,
    "FFMPEG_VIDEO_CRF",
    0,
    51
);
const videoPreset = process.env.FFMPEG_VIDEO_PRESET?.trim() || "medium";
if (!ENCODER_PRESETS.has(videoPreset)) {
    throw new TypeError(
        `FFMPEG_VIDEO_PRESET must be one of ${[...ENCODER_PRESETS].join(", ")}`
    );
}

const audioBitrateValue = process.env.FFMPEG_AUDIO_BITRATE?.trim() || "128k";
const audioBitrateMatch = /^(\d{2,3})k$/.exec(audioBitrateValue);
if (
    !audioBitrateMatch
    || Number(audioBitrateMatch[1]) < 32
    || Number(audioBitrateMatch[1]) > 512
) {
    throw new TypeError("FFMPEG_AUDIO_BITRATE must be from 32k to 512k");
}

export const FFMPEG_PATH = parseExecutablePath(
    process.env.FFMPEG_PATH,
    "FFMPEG_PATH",
    "ffmpeg"
);
export const FFPROBE_PATH = parseExecutablePath(
    process.env.FFPROBE_PATH,
    "FFPROBE_PATH",
    "ffprobe"
);
export const FFMPEG_TIMEOUT_MS = parseInteger(
    process.env.FFMPEG_TIMEOUT_MS,
    120_000,
    "FFMPEG_TIMEOUT_MS",
    1_000,
    MAX_TIMEOUT_MS
);
export const FFMPEG_THREADS = parseInteger(
    process.env.FFMPEG_THREADS,
    2,
    "FFMPEG_THREADS",
    1,
    64
);
export const FFMPEG_OUTPUT_LIMIT_BYTES = parseInteger(
    process.env.FFMPEG_OUTPUT_LIMIT_BYTES,
    2_000_000,
    "FFMPEG_OUTPUT_LIMIT_BYTES",
    4_096,
    16_000_000
);
export const FFMPEG_OUTPUT_DIR = outputDirectory;
export const FFMPEG_TARGET_RESOLUTION = targetResolution;
export const FFMPEG_RESOLUTIONS = RESOLUTIONS;
export const FFMPEG_MAX_TIMEOUT_MS = MAX_TIMEOUT_MS;
export const FFMPEG_VIDEO_CRF = videoCrf;
export const FFMPEG_VIDEO_PRESET = videoPreset;
export const FFMPEG_AUDIO_BITRATE = audioBitrateValue;
export const FFMPEG_ENCODER_MODE = encoderMode;
export const FFMPEG_GPU_FALLBACK = gpuFallbackValue === "true";
export const FFMPEG_NVENC_PRESET = nvencPreset;
