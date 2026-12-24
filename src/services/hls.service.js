import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    writeFile
} from "node:fs/promises";
import { join } from "node:path";

import {
    FFMPEG_RESOLUTIONS,
    FFMPEG_TIMEOUT_MS,
    FFMPEG_OUTPUT_DIR
} from "../config/ffmpeg.config.js";
import {
    HLS_SEGMENT_DURATION_SECONDS
} from "../config/hls.config.js";
import { runFFmpeg, runFFprobe } from "../utils/processRunner.js";
import { getVideoMetadata } from "./ffmpeg.service.js";
import {
    encodeWithFallback,
    getVideoEncoderArguments,
    selectVideoEncoder
} from "./ffmpegEncoder.service.js";

const safeReadPlaylist = async (filePath) => {
    const content = await readFile(filePath, "utf8");
    if (!content.startsWith("#EXTM3U")) {
        throw new Error("Invalid HLS playlist header");
    }
    return content;
};

const parseMediaPlaylist = (content) => {
    const segments = [];
    let totalDuration = 0;
    for (const line of content.split(/\r?\n/)) {
        const duration = /^#EXTINF:([\d.]+),?/.exec(line);
        if (duration) {
            totalDuration += Number(duration[1]);
            continue;
        }
        if (line && !line.startsWith("#")) {
            segments.push(line.trim());
        }
    }
    if (segments.length === 0) {
        throw new Error("HLS media playlist contains no segments");
    }
    return { segments, totalDuration };
};

const calculateDimensions = (source, bounds) => {
    const scale = Math.min(
        1,
        bounds.width / source.width,
        bounds.height / source.height
    );
    const width = Math.max(2, Math.floor(source.width * scale / 2) * 2);
    const height = Math.max(2, Math.floor(source.height * scale / 2) * 2);
    return { width, height };
};

const probeSegment = async (segmentPath) => {
    const { stdout } = await runFFprobe([
        "-v", "error",
        "-show_entries",
        "stream=codec_type,codec_name,width,height",
        "-of", "json",
        "-protocol_whitelist", "file,pipe",
        segmentPath
    ]);
    let probe;
    try {
        probe = JSON.parse(stdout);
    } catch (error) {
        throw new Error("HLS segment returned invalid FFprobe JSON", { cause: error });
    }
    const video = probe.streams?.find((stream) => stream.codec_type === "video");
    if (!video || video.codec_name !== "h264") {
        throw new Error("HLS segment does not contain a valid H.264 stream");
    }
};

export const generateHls = async (
    sourcePath,
    {
        resolutions,
        signal,
        timeoutMs = FFMPEG_TIMEOUT_MS,
        encoderMode,
        allowCpuFallback
    } = {}
) => {
    if (
        !Number.isSafeInteger(timeoutMs)
        || timeoutMs < 1
        || timeoutMs > 3_600_000
    ) {
        throw new RangeError("HLS timeout is invalid");
    }
    if (
        typeof sourcePath !== "string"
        || !sourcePath.trim()
    ) {
        throw new TypeError("HLS source path is required");
    }
    if (!Array.isArray(resolutions) || resolutions.length === 0) {
        throw new RangeError("HLS resolutions must be a non-empty array");
    }
    if (resolutions.some((resolution) =>
        typeof resolution !== "string"
        || !Object.hasOwn(FFMPEG_RESOLUTIONS, resolution)
    )) {
        throw new RangeError("HLS contains an unsupported resolution");
    }

    const sourceMetadata = await getVideoMetadata(sourcePath);
    await mkdir(FFMPEG_OUTPUT_DIR, { recursive: true });
    const outputDirectory = await mkdtemp(
        join(FFMPEG_OUTPUT_DIR, "hls-")
    );
    const variants = [];

    try {
        const applicableResolutions = [...new Set(resolutions)]
            .filter((resolution) =>
                FFMPEG_RESOLUTIONS[resolution].height <= sourceMetadata.height
            )
            .sort(
                (left, right) =>
                    FFMPEG_RESOLUTIONS[left].height
                    - FFMPEG_RESOLUTIONS[right].height
            );
        const selectedResolutions = applicableResolutions.length > 0
            ? applicableResolutions
            : [[...new Set(resolutions)].sort(
                (left, right) =>
                    FFMPEG_RESOLUTIONS[left].height
                    - FFMPEG_RESOLUTIONS[right].height
            )[0]];

        const encoder = await selectVideoEncoder({
            mode: encoderMode,
            allowCpuFallback
        });

        for (const resolution of selectedResolutions) {
            const bounds = FFMPEG_RESOLUTIONS[resolution];
            const dimensions = calculateDimensions(sourceMetadata, bounds);
            const variantDirectory = join(outputDirectory, resolution);
            await mkdir(variantDirectory, { recursive: true });
            const playlistPath = join(variantDirectory, "index.m3u8");
            const segmentPattern = join(variantDirectory, "segment-%05d.ts");

            await encodeWithFallback({
                codec: encoder.codec,
                mode: encoderMode,
                allowCpuFallback,
                run: async (codec) => {
                    if (codec === "libx264" && encoder.codec === "h264_nvenc") {
                        await rm(variantDirectory, {
                            recursive: true,
                            force: true
                        });
                        await mkdir(variantDirectory, { recursive: true });
                    }
                    return runFFmpeg([
                        "-nostdin",
                        "-hide_banner",
                        "-v", "error",
                        "-autorotate",
                        "-i", sourcePath,
                        "-map", "0:v:0",
                        "-map", "0:a?",
                        "-vf",
                        `scale=${dimensions.width}:${dimensions.height}`,
                        ...getVideoEncoderArguments(codec),
                        "-g", String(Math.max(48, HLS_SEGMENT_DURATION_SECONDS * 24)),
                        "-keyint_min", String(Math.max(48, HLS_SEGMENT_DURATION_SECONDS * 24)),
                        "-sc_threshold", "0",
                        "-force_key_frames",
                        `expr:gte(t,n_forced*${HLS_SEGMENT_DURATION_SECONDS})`,
                        "-f", "hls",
                        "-hls_time", String(HLS_SEGMENT_DURATION_SECONDS),
                        "-hls_playlist_type", "vod",
                        "-hls_flags", "independent_segments",
                        "-hls_segment_filename", segmentPattern,
                        playlistPath
                    ], {
                        timeoutMs,
                        signal
                    });
                }
            });

            const playlist = await safeReadPlaylist(playlistPath);
            const parsed = parseMediaPlaylist(playlist);
            for (const segmentName of parsed.segments) {
                const segmentPath = join(variantDirectory, segmentName);
                const details = await stat(segmentPath);
                if (!details.isFile() || details.size === 0) {
                    throw new Error(`HLS segment is missing or empty: ${segmentName}`);
                }
                await probeSegment(segmentPath);
            }

            const segmentFiles = await readdir(variantDirectory);
            const segmentPaths = segmentFiles
                .filter((name) => /\.ts$/i.test(name))
                .map((name) => join(variantDirectory, name));
            const segmentBytes = (
                await Promise.all(segmentPaths.map((path) => stat(path)))
            ).reduce((total, details) => total + details.size, 0);
            const bandwidth = parsed.totalDuration > 0
                ? Math.ceil(segmentBytes * 8 / parsed.totalDuration)
                : 1;

            variants.push({
                resolution,
                width: dimensions.width,
                height: dimensions.height,
                bandwidth,
                averageBandwidth: bandwidth,
                codec: "h264",
                audioCodec: sourceMetadata.hasAudio ? "aac" : null,
                hasAudio: sourceMetadata.hasAudio,
                playlistPath: `${resolution}/index.m3u8`,
                segmentCount: parsed.segments.length
            });
        }

        const masterLines = [
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            "#EXT-X-INDEPENDENT-SEGMENTS"
        ];
        for (const variant of variants) {
            const codecs = variant.hasAudio
                ? 'CODECS="avc1.64001f,mp4a.40.2"'
                : 'CODECS="avc1.64001f"';
            masterLines.push(
                `#EXT-X-STREAM-INF:BANDWIDTH=${variant.bandwidth},AVERAGE-BANDWIDTH=${variant.averageBandwidth},RESOLUTION=${variant.width}x${variant.height},${codecs}`
            );
            masterLines.push(variant.playlistPath);
        }
        const masterPath = join(outputDirectory, "master.m3u8");
        await writeFile(
            masterPath,
            `${masterLines.join("\n")}\n`,
            "utf8"
        );
        await safeReadPlaylist(masterPath);

        return {
            directory: outputDirectory,
            masterPath,
            masterPlaylistPath: "master.m3u8",
            variants
        };
    } catch (error) {
        await rm(outputDirectory, { recursive: true, force: true });
        throw error;
    }
};
