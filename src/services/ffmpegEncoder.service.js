import {
    FFMPEG_AUDIO_BITRATE,
    FFMPEG_ENCODER_MODE,
    FFMPEG_GPU_FALLBACK,
    FFMPEG_NVENC_PRESET,
    FFMPEG_THREADS,
    FFMPEG_VIDEO_CRF,
    FFMPEG_VIDEO_PRESET
} from "../config/ffmpeg.config.js";
import { childLogger } from "../utils/logger.js";
import { runFFmpeg } from "../utils/processRunner.js";

let nvencProbe;
let fallbackLogged = false;

const probeNvenc = async () => {
    if (!nvencProbe) {
        nvencProbe = runFFmpeg([
            "-nostdin",
            "-hide_banner",
            "-v", "error",
            "-f", "lavfi",
            "-i", "testsrc2=size=320x240:rate=1",
            "-frames:v", "2",
            "-pix_fmt", "yuv420p",
            "-c:v", "h264_nvenc",
            "-preset", FFMPEG_NVENC_PRESET,
            "-tune", "hq",
            "-rc", "vbr",
            "-cq", String(FFMPEG_VIDEO_CRF),
            "-b:v", "0",
            "-f", "null",
            "-"
        ], { timeoutMs: 10_000 }).then(
            () => ({ available: true }),
            (error) => ({ available: false, error })
        );
    }
    return nvencProbe;
};

export const selectVideoEncoder = async ({
    mode = FFMPEG_ENCODER_MODE,
    allowCpuFallback = FFMPEG_GPU_FALLBACK,
    probe = probeNvenc
} = {}) => {
    if (!["cpu", "gpu", "auto"].includes(mode)) {
        throw new TypeError("Encoder mode must be cpu, gpu, or auto");
    }
    if (typeof allowCpuFallback !== "boolean" || typeof probe !== "function") {
        throw new TypeError("Encoder fallback and probe options are invalid");
    }
    if (mode === "cpu") {
        return { codec: "libx264", hardwareAccelerated: false };
    }

    const availability = await probe();
    if (availability?.available) {
        return { codec: "h264_nvenc", hardwareAccelerated: true };
    }
    if (mode === "auto" || allowCpuFallback) {
        if (!fallbackLogged) {
            childLogger({ component: "ffmpeg" }).warn({
                event: "nvenc_unavailable_cpu_fallback"
            }, "NVENC is unavailable; using the CPU video encoder");
            fallbackLogged = true;
        }
        return {
            codec: "libx264",
            hardwareAccelerated: false,
            fallbackReason: "NVENC is unavailable"
        };
    }

    const error = new Error(
        "NVIDIA NVENC is unavailable and CPU fallback is disabled",
        { cause: availability?.error }
    );
    error.code = "NVENC_UNAVAILABLE";
    throw error;
};

export const isNvencUnavailableError = (error) => {
    const detail = `${error?.message ?? ""}\n${error?.stderr ?? ""}`;
    return /No capable devices found|No NVENC capable devices|OpenEncodeSessionEx failed|NV_ENC_ERR_(?:DEVICE_NOT_EXIST|NO_ENCODE_DEVICE)|Cannot load (?:nvcuda|nvEncodeAPI)|NVENC API version mismatch/i
        .test(detail);
};

export const encodeWithFallback = async ({
    codec,
    mode = FFMPEG_ENCODER_MODE,
    allowCpuFallback = FFMPEG_GPU_FALLBACK,
    run
}) => {
    if (typeof run !== "function") {
        throw new TypeError("Encoder run callback is required");
    }
    try {
        return await run(codec);
    } catch (error) {
        if (
            codec !== "h264_nvenc"
            || !isNvencUnavailableError(error)
            || !(mode === "auto" || allowCpuFallback)
        ) {
            throw error;
        }
        childLogger({ component: "ffmpeg" }).warn({
            event: "nvenc_runtime_cpu_fallback",
            errorCode: error?.code
        }, "NVENC became unavailable during encoding; retrying with the CPU encoder");
        return run("libx264");
    }
};

export const getVideoEncoderArguments = (
    codec,
    {
        crf = FFMPEG_VIDEO_CRF,
        cpuPreset = FFMPEG_VIDEO_PRESET,
        nvencPreset = FFMPEG_NVENC_PRESET,
        threads = FFMPEG_THREADS,
        audioBitrate = FFMPEG_AUDIO_BITRATE
    } = {}
) => {
    if (codec === "libx264") {
        return [
            "-c:v", "libx264",
            "-preset", cpuPreset,
            "-crf", String(crf),
            "-threads", String(threads),
            "-c:a", "aac",
            "-b:a", audioBitrate
        ];
    }
    if (codec === "h264_nvenc") {
        return [
            "-c:v", "h264_nvenc",
            "-preset", nvencPreset,
            "-tune", "hq",
            "-rc", "vbr",
            "-cq", String(crf),
            "-b:v", "0",
            "-c:a", "aac",
            "-b:a", audioBitrate
        ];
    }
    throw new TypeError("Unsupported video encoder");
};
