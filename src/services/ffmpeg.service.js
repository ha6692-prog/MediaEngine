import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
    FFMPEG_OUTPUT_DIR,
    FFMPEG_RESOLUTIONS,
    FFMPEG_TARGET_RESOLUTION,
    FFMPEG_MAX_TIMEOUT_MS,
    FFMPEG_TIMEOUT_MS,
    FFMPEG_VIDEO_CRF
} from "../config/ffmpeg.config.js";
import { runFFmpeg, runFFprobe } from "../utils/processRunner.js";
import {
    encodeWithFallback,
    getVideoEncoderArguments,
    selectVideoEncoder
} from "./ffmpegEncoder.service.js";

const requireLocalFile = async (inputPath) => {
    if (
        typeof inputPath !== "string"
        || !inputPath.trim()
        || inputPath.includes("\0")
        || /^[a-z][a-z\d+.-]*:\/\//i.test(inputPath)
    ) {
        throw new TypeError("Media input must be a trusted local file path");
    }

    const absolutePath = inputPath.trim();
    if (!isAbsolute(absolutePath)) {
        throw new TypeError("Media input must be an absolute local file path");
    }

    const resolvedPath = await realpath(absolutePath);
    const details = await stat(resolvedPath);
    if (!details.isFile()) {
        throw new TypeError("Media input must be a regular local file");
    }

    return { path: resolvedPath, details };
};

const runProbe = async (filePath) => {
    const { stdout } = await runFFprobe([
        "-v", "error",
        "-show_format",
        "-show_streams",
        "-of", "json",
        "-protocol_whitelist", "file,pipe",
        filePath
    ]);

    try {
        return JSON.parse(stdout);
    } catch (error) {
        throw new Error("FFprobe returned invalid JSON output", { cause: error });
    }
};

const parseFiniteNumber = (value) => {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
};

const getRotation = (stream) => {
    const sideDataRotation = stream.side_data_list?.find(
        (entry) => parseFiniteNumber(entry.rotation) !== null
    )?.rotation;
    const rawRotation = sideDataRotation ?? stream.tags?.rotate ?? 0;
    const rotation = parseFiniteNumber(rawRotation);
    if (rotation === null) return 0;

    return ((Math.round(rotation) % 360) + 360) % 360;
};

const extractMetadata = (probe, fileSize, { requireDuration = true } = {}) => {
    const videoStream = probe.streams?.find(
        (stream) => stream.codec_type === "video"
    );
    const width = Number(videoStream?.width);
    const height = Number(videoStream?.height);
    if (
        !videoStream
        || !Number.isSafeInteger(width)
        || width < 2
        || !Number.isSafeInteger(height)
        || height < 2
    ) {
        throw new Error("Media file does not contain a valid video stream");
    }

    const rotation = getRotation(videoStream);
    const rotated = rotation === 90 || rotation === 270;
    const duration = [
        videoStream.duration,
        probe.format?.duration
    ].map(parseFiniteNumber).find((value) => value !== null) ?? null;
    if (requireDuration && (duration === null || duration < 0)) {
        throw new Error("FFprobe could not determine the video duration");
    }

    const audioStream = probe.streams.find(
        (stream) => stream.codec_type === "audio"
    );
    return {
        duration,
        width: rotated ? height : width,
        height: rotated ? width : height,
        codec: videoStream.codec_name,
        container: probe.format?.format_name ?? null,
        fileSize,
        bitrate: parseFiniteNumber(videoStream.bit_rate)
            ?? parseFiniteNumber(probe.format?.bit_rate),
        hasAudio: Boolean(audioStream),
        audioCodec: audioStream?.codec_name ?? null,
        rotation
    };
};

export const getVideoMetadata = async (inputPath) => {
    const input = await requireLocalFile(inputPath);
    const probe = await runProbe(input.path);
    return extractMetadata(probe, input.details.size);
};

const createOutputDirectory = async (prefix) => {
    await mkdir(FFMPEG_OUTPUT_DIR, { recursive: true });
    return mkdtemp(join(FFMPEG_OUTPUT_DIR, `${prefix}-`));
};

const cleanFailedOutput = async (directory, error) => {
    try {
        await rm(directory, { recursive: true, force: true });
    } catch (cleanupError) {
        throw new AggregateError(
            [error, cleanupError],
            "Media processing failed and its incomplete output could not be removed"
        );
    }
};

const assertGeneratedFile = async (outputPath) => {
    const details = await stat(outputPath);
    if (!details.isFile() || details.size === 0) {
        throw new Error("FFmpeg did not produce a non-empty output file");
    }
    return details;
};

const calculateDimensions = (source, bounds) => {
    // A scale factor capped at one prevents upscaling small source videos.
    const scale = Math.min(
        1,
        bounds.width / source.width,
        bounds.height / source.height
    );
    const width = Math.max(2, Math.floor(source.width * scale / 2) * 2);
    const height = Math.max(2, Math.floor(source.height * scale / 2) * 2);
    return { width, height };
};

const parseProgressTime = (key, value) => {
    if (key === "out_time_us" || key === "out_time_ms") {
        const microseconds = Number(value);
        return Number.isFinite(microseconds) && microseconds >= 0
            ? microseconds / 1_000_000
            : null;
    }
    if (key !== "out_time") return null;

    const [hours, minutes, seconds] = value.split(":").map(Number);
    if (![hours, minutes, seconds].every(Number.isFinite)) return null;
    return hours * 3_600 + minutes * 60 + seconds;
};

export const transcodeVideo = async (
    inputPath,
    {
        resolution = FFMPEG_TARGET_RESOLUTION,
        timeoutMs = FFMPEG_TIMEOUT_MS,
        signal,
        onProgress,
        encoderMode,
        allowCpuFallback
    } = {}
) => {
    if (typeof resolution !== "string") {
        throw new TypeError("Target resolution must be a supported resolution name");
    }
    if (!Object.hasOwn(FFMPEG_RESOLUTIONS, resolution)) {
        throw new RangeError(
            `Unsupported target resolution; use ${Object.keys(FFMPEG_RESOLUTIONS).join(", ")}`
        );
    }
    if (
        !Number.isSafeInteger(timeoutMs)
        || timeoutMs < 1
        || timeoutMs > FFMPEG_MAX_TIMEOUT_MS
    ) {
        throw new RangeError(
            `Transcode timeout must be an integer from 1 to ${FFMPEG_MAX_TIMEOUT_MS}`
        );
    }

    const input = await requireLocalFile(inputPath);
    const source = extractMetadata(
        await runProbe(input.path),
        input.details.size
    );
    const dimensions = calculateDimensions(
        source,
        FFMPEG_RESOLUTIONS[resolution]
    );
    const encoder = await selectVideoEncoder({
        mode: encoderMode,
        allowCpuFallback
    });
    const outputDirectory = await createOutputDirectory("transcode");
    const outputPath = join(outputDirectory, "video.mp4");
    let progressBuffer = "";
    let lastProgress = 9;
    const readProgress = async (chunk) => {
        progressBuffer += chunk;
        const lines = progressBuffer.split(/\r?\n/);
        progressBuffer = lines.pop() ?? "";

        for (const line of lines) {
            const separator = line.indexOf("=");
            if (separator < 0) continue;

            const elapsed = parseProgressTime(
                line.slice(0, separator),
                line.slice(separator + 1)
            );
            if (elapsed === null || source.duration <= 0) continue;

            const progress = Math.min(
                94,
                Math.max(10, Math.floor(10 + elapsed / source.duration * 84))
            );
            if (progress > lastProgress) {
                lastProgress = progress;
                await onProgress?.(progress);
            }
        }
    };

    try {
        await encodeWithFallback({
            codec: encoder.codec,
            mode: encoderMode,
            allowCpuFallback,
            run: async (codec) => {
                if (codec === "libx264" && encoder.codec === "h264_nvenc") {
                    await rm(outputPath, { force: true });
                }
                return runFFmpeg(
                    [
                        "-nostdin",
                        "-hide_banner",
                        "-v", "error",
                        "-progress", "pipe:1",
                        "-nostats",
                        "-autorotate",
                        "-i", input.path,
                        "-map", "0:v:0",
                        "-map", "0:a?",
                        "-vf", `scale=${dimensions.width}:${dimensions.height}`,
                        ...getVideoEncoderArguments(codec, {
                            crf: FFMPEG_VIDEO_CRF
                        }),
                        "-movflags", "+faststart",
                        "-f", "mp4",
                        outputPath
                    ],
                    { timeoutMs, signal, onStdout: readProgress }
                );
            }
        });
        if (lastProgress < 94) await onProgress?.(94);
        await assertGeneratedFile(outputPath);

        const outputMetadata = await getVideoMetadata(outputPath);
        if (
            outputMetadata.codec !== "h264"
            || !outputMetadata.container?.split(",").includes("mp4")
            || outputMetadata.width > source.width
            || outputMetadata.height > source.height
            || outputMetadata.hasAudio !== source.hasAudio
            || source.hasAudio && outputMetadata.audioCodec !== "aac"
        ) {
            throw new Error("FFmpeg output did not match the requested media format");
        }

        return outputPath;
    } catch (error) {
        await cleanFailedOutput(outputDirectory, error);
        throw error;
    }
};

export const generateThumbnail = async (
    inputPath,
    { timestampSeconds = 1, signal } = {}
) => {
    if (
        typeof timestampSeconds !== "number"
        || !Number.isFinite(timestampSeconds)
        || timestampSeconds < 0
    ) {
        throw new RangeError("Thumbnail timestamp must be a non-negative number");
    }

    const input = await requireLocalFile(inputPath);
    const source = extractMetadata(
        await runProbe(input.path),
        input.details.size
    );
    const timestamp = Math.min(timestampSeconds, Math.max(0, source.duration / 2));
    const outputDirectory = await createOutputDirectory("thumbnail");
    const outputPath = join(outputDirectory, "thumbnail.jpg");

    try {
        await runFFmpeg(
            [
                "-nostdin",
                "-hide_banner",
                "-v", "error",
                "-autorotate",
                "-i", input.path,
                "-ss", String(timestamp),
                "-frames:v", "1",
                "-q:v", "2",
                "-f", "image2",
                outputPath
            ],
            { signal }
        );
        await assertGeneratedFile(outputPath);
        const thumbnailProbe = await runProbe(outputPath);
        extractMetadata(thumbnailProbe, (await stat(outputPath)).size, {
            requireDuration: false
        });
        return outputPath;
    } catch (error) {
        await cleanFailedOutput(outputDirectory, error);
        throw error;
    }
};
