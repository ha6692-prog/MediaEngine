import "dotenv/config";

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const originalOutputDirectory = process.env.FFMPEG_OUTPUT_DIR;
const testDirectory = await mkdtemp(join(tmpdir(), "mediaengine-ffmpeg-test-"));
process.env.FFMPEG_OUTPUT_DIR = join(testDirectory, "outputs");

const results = [];
const recordTest = async (name, test) => {
    try {
        await test();
        results.push({ name, passed: true });
    } catch (error) {
        results.push({ name, passed: false, error: error.message });
    }
};

const main = async () => {
    let runFFmpeg;
    let runFFprobe;
    let getVideoMetadata;
    let transcodeVideo;
    let generateThumbnail;
    let encodeWithFallback;
    let isNvencUnavailableError;
    let selectVideoEncoder;
    let noAudioFixture;
    let audioFixture;
    let largeFixture;
    let rotatedFixture;
    let invalidFixture;
    let configurationError;

    try {
        [{ runFFmpeg, runFFprobe }, {
            getVideoMetadata,
            transcodeVideo,
            generateThumbnail
        }, { encodeWithFallback, isNvencUnavailableError, selectVideoEncoder }] =
            await Promise.all([
            import("../src/utils/processRunner.js"),
            import("../src/services/ffmpeg.service.js"),
            import("../src/services/ffmpegEncoder.service.js")
        ]);

        await runFFmpeg(["-version"]);
        await runFFprobe(["-version"]);

        noAudioFixture = join(testDirectory, "without-audio.mp4");
        audioFixture = join(testDirectory, "with-audio.mp4");
        largeFixture = join(testDirectory, "large-video.mp4");
        rotatedFixture = join(testDirectory, "rotated-video.mp4");
        invalidFixture = join(testDirectory, "invalid-video.mp4");
        await writeFile(invalidFixture, "not a media file");
        await runFFmpeg([
            "-nostdin", "-hide_banner", "-v", "error",
            "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24",
            "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-an", "-movflags", "+faststart", noAudioFixture
        ]);
        await runFFmpeg([
            "-nostdin", "-hide_banner", "-v", "error",
            "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24",
            "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=44100",
            "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-movflags", "+faststart", audioFixture
        ]);
        await runFFmpeg([
            "-nostdin", "-hide_banner", "-v", "error",
            "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=24",
            "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-an", "-movflags", "+faststart", largeFixture
        ]);
        await runFFmpeg([
            "-nostdin", "-hide_banner", "-v", "error",
            "-display_rotation", "90",
            "-i", noAudioFixture,
            "-map", "0",
            "-c", "copy",
            "-movflags", "+faststart",
            rotatedFixture
        ]);
    } catch (error) {
        configurationError = error;
    }

    if (configurationError) {
        console.error(
            `FFmpeg test setup failed: ${configurationError.message}`
        );
        console.error(
            "Install system FFmpeg and FFprobe or set FFMPEG_PATH and FFPROBE_PATH."
        );
        process.exitCode = 1;
    } else {
        await recordTest("Extracts video metadata from synthetic fixtures", async () => {
            const metadata = await getVideoMetadata(noAudioFixture);
            assert.equal(metadata.width, 320);
            assert.equal(metadata.height, 240);
            assert.equal(metadata.codec, "h264");
            assert.ok(metadata.container.includes("mp4"));
            assert.ok(metadata.duration >= 3.9 && metadata.duration <= 4.1);
            assert.ok(metadata.fileSize > 0);
            assert.equal(metadata.hasAudio, false);
        });

        await recordTest("Extracts audio availability from source media", async () => {
            const metadata = await getVideoMetadata(audioFixture);
            assert.equal(metadata.hasAudio, true);
            assert.equal(metadata.audioCodec, "aac");
        });

        await recordTest("Downscales while preserving aspect ratio", async () => {
            const outputPath = await transcodeVideo(largeFixture, {
                resolution: "480p"
            });
            const metadata = await getVideoMetadata(outputPath);
            assert.equal(metadata.width, 852);
            assert.equal(metadata.height, 480);
            assert.ok(
                Math.abs(metadata.width / metadata.height - 16 / 9) < 0.01
            );
        });

        await recordTest("Accounts for rotation metadata in dimensions", async () => {
            const metadata = await getVideoMetadata(rotatedFixture);
            assert.ok([90, 270].includes(metadata.rotation));
            assert.equal(metadata.width, 240);
            assert.equal(metadata.height, 320);

            const outputPath = await transcodeVideo(rotatedFixture);
            const outputMetadata = await getVideoMetadata(outputPath);
            assert.equal(outputMetadata.width, 240);
            assert.equal(outputMetadata.height, 320);
        });

        await recordTest("Transcodes video-only input without upscaling", async () => {
            const outputPath = await transcodeVideo(noAudioFixture, {
                resolution: "720p"
            });
            const metadata = await getVideoMetadata(outputPath);
            assert.equal(metadata.codec, "h264");
            assert.ok(metadata.container.includes("mp4"));
            assert.equal(metadata.width, 320);
            assert.equal(metadata.height, 240);
            assert.equal(metadata.hasAudio, false);
        });

        await recordTest("Transcodes audio/video input to H.264 and AAC", async () => {
            const outputPath = await transcodeVideo(audioFixture, {
                resolution: "480p"
            });
            const metadata = await getVideoMetadata(outputPath);
            assert.equal(metadata.codec, "h264");
            assert.equal(metadata.audioCodec, "aac");
            assert.equal(metadata.hasAudio, true);
            assert.equal(metadata.width, 320);
            assert.equal(metadata.height, 240);
        });

        await recordTest("Keeps CPU encoding selectable without probing a GPU", async () => {
            const encoder = await selectVideoEncoder({
                mode: "cpu",
                probe: async () => {
                    throw new Error("CPU selection must not probe NVENC");
                }
            });
            assert.deepEqual(encoder, {
                codec: "libx264",
                hardwareAccelerated: false
            });
        });

        await recordTest("Falls back only when automatic or explicitly enabled", async () => {
            const unavailableProbe = async () => ({
                available: false,
                error: new Error("No NVENC device")
            });
            const automatic = await selectVideoEncoder({
                mode: "auto",
                probe: unavailableProbe
            });
            assert.equal(automatic.codec, "libx264");
            assert.ok(automatic.fallbackReason);

            const explicitFallback = await selectVideoEncoder({
                mode: "gpu",
                allowCpuFallback: true,
                probe: unavailableProbe
            });
            assert.equal(explicitFallback.codec, "libx264");
            await assert.rejects(
                selectVideoEncoder({
                    mode: "gpu",
                    allowCpuFallback: false,
                    probe: unavailableProbe
                }),
                (error) => error.code === "NVENC_UNAVAILABLE"
            );
        });

        await recordTest("Uses NVENC only after a successful functionality probe", async () => {
            const encoder = await selectVideoEncoder({
                mode: "gpu",
                probe: async () => ({ available: true })
            });
            assert.deepEqual(encoder, {
                codec: "h264_nvenc",
                hardwareAccelerated: true
            });
        });

        await recordTest("Falls back only for recognizable NVENC device failures", async () => {
            assert.equal(
                isNvencUnavailableError({
                    stderr: "OpenEncodeSessionEx failed: unsupported device"
                }),
                true
            );
            assert.equal(
                isNvencUnavailableError({
                    code: "PROCESS_TIMEOUT",
                    message: "Media process exceeded its timeout"
                }),
                false
            );
            const attemptedCodecs = [];
            const output = await encodeWithFallback({
                codec: "h264_nvenc",
                mode: "auto",
                run: async (codec) => {
                    attemptedCodecs.push(codec);
                    if (codec === "h264_nvenc") {
                        const error = new Error("NVENC device unavailable");
                        error.stderr = "OpenEncodeSessionEx failed";
                        throw error;
                    }
                    return "encoded-on-cpu";
                }
            });
            assert.equal(output, "encoded-on-cpu");
            assert.deepEqual(attemptedCodecs, ["h264_nvenc", "libx264"]);
            await assert.rejects(
                encodeWithFallback({
                    codec: "h264_nvenc",
                    mode: "gpu",
                    allowCpuFallback: false,
                    run: async () => {
                        const error = new Error("NVENC device unavailable");
                        error.stderr = "OpenEncodeSessionEx failed";
                        throw error;
                    }
                }),
                /NVENC device unavailable/
            );
        });

        await recordTest("Automatic selection transcodes to validated H.264 MP4", async () => {
            const encoder = await selectVideoEncoder({ mode: "auto" });
            const outputPath = await transcodeVideo(noAudioFixture, {
                resolution: "480p",
                encoderMode: encoder.hardwareAccelerated ? "gpu" : "cpu"
            });
            const metadata = await getVideoMetadata(outputPath);
            assert.equal(metadata.codec, "h264");
            assert.ok(metadata.container.split(",").includes("mp4"));
            assert.equal(metadata.hasAudio, false);
        });

        await recordTest("Generates and probes a source-video thumbnail", async () => {
            const thumbnailPath = await generateThumbnail(audioFixture);
            const { stdout } = await runFFprobe([
                "-v", "error",
                "-show_streams",
                "-of", "json",
                thumbnailPath
            ]);
            const probe = JSON.parse(stdout);
            const video = probe.streams.find(
                (stream) => stream.codec_type === "video"
            );
            assert.equal(video.codec_name, "mjpeg");
            assert.ok(video.width > 0);
            assert.ok(video.height > 0);
        });

        await recordTest("Rejects URLs, missing input files, and unsupported resolutions", async () => {
            await assert.rejects(
                getVideoMetadata("https://example.test/video.mp4"),
                /trusted local file/
            );
            await assert.rejects(
                getVideoMetadata(join(testDirectory, "missing.mp4")),
                { code: "ENOENT" }
            );
            await assert.rejects(getVideoMetadata(invalidFixture));
            await assert.rejects(
                transcodeVideo(noAudioFixture, { resolution: "8k" }),
                RangeError
            );
        });

        await recordTest("Bounds child-process output buffering", async () => {
            await assert.rejects(
                runFFmpeg(["-version"], { maxOutputBytes: 1 }),
                (error) => error.code === "PROCESS_OUTPUT_LIMIT"
            );
        });

        await recordTest("Stops timed-out child processes", async () => {
            await assert.rejects(
                runFFmpeg([
                    "-nostdin", "-hide_banner", "-v", "error",
                    "-re", "-f", "lavfi", "-i", "testsrc=size=1920x1080:rate=30",
                    "-t", "5", "-f", "null", "-"
                ], { timeoutMs: 100 }),
                (error) => error.code === "PROCESS_TIMEOUT"
            );
        });

        await recordTest("Removes incomplete output after a failed transcode", async () => {
            const outputsBefore = await readdir(process.env.FFMPEG_OUTPUT_DIR);
            await assert.rejects(
                transcodeVideo(noAudioFixture, {
                    resolution: "720p",
                    timeoutMs: 1
                }),
                (error) => error.code === "PROCESS_TIMEOUT"
            );
            const outputsAfter = await readdir(process.env.FFMPEG_OUTPUT_DIR);
            assert.deepEqual(outputsAfter.sort(), outputsBefore.sort());
        });
    }

    for (const result of results) {
        console.log(
            `${result.passed ? "PASS" : "FAIL"} - ${result.name}` +
            (result.error ? `: ${result.error}` : "")
        );
    }
    if (results.length > 0) {
        const passedCount = results.filter(({ passed }) => passed).length;
        console.log(`FFmpeg integration tests: ${passedCount}/${results.length} passed`);
        if (passedCount !== results.length) process.exitCode = 1;
    }
};

try {
    await main();
} finally {
    await rm(testDirectory, { recursive: true, force: true });
    if (originalOutputDirectory === undefined) {
        delete process.env.FFMPEG_OUTPUT_DIR;
    } else {
        process.env.FFMPEG_OUTPUT_DIR = originalOutputDirectory;
    }
}
