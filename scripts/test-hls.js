import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testDirectory = await mkdtemp(
    join(tmpdir(), "mediaengine-hls-test-")
);
process.env.FFMPEG_OUTPUT_DIR = join(testDirectory, "ffmpeg-output");
process.env.HLS_STORAGE_DIR = join(testDirectory, "hls-storage");

const createFixture = async (runFFmpeg, path, withAudio) => {
    const args = [
        "-nostdin", "-hide_banner", "-v", "error",
        "-f", "lavfi",
        "-i", "testsrc=size=1280x720:rate=24",
    ];
    if (withAudio) {
        args.push(
            "-f", "lavfi",
            "-i", "sine=frequency=1000:sample_rate=48000"
        );
    }
    args.push(
        "-t", "14",
        "-map", "0:v:0",
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p"
    );
    if (withAudio) args.push("-map", "1:a:0", "-c:a", "aac");
    else args.push("-an");
    args.push("-movflags", "+faststart", path);
    await runFFmpeg(args);
};

const parsePlaylistSegments = (content) => {
    const durations = [];
    const segments = [];
    for (const line of content.split(/\r?\n/)) {
        const duration = /^#EXTINF:([\d.]+)/.exec(line);
        if (duration) durations.push(Number(duration[1]));
        if (line && !line.startsWith("#")) segments.push(line);
    }
    return { durations, segments };
};

const main = async () => {
    const [{ runFFmpeg, runFFprobe }, { generateHls }, {
        getLocalHlsFile,
        storeLocalHls
    }] = await Promise.all([
        import("../src/utils/processRunner.js"),
        import("../src/services/hls.service.js"),
        import("../src/services/hlsStorage.service.js")
    ]);

    await runFFmpeg(["-version"]);
    await runFFprobe(["-version"]);

    const audioFixture = join(testDirectory, "audio.mp4");
    const noAudioFixture = join(testDirectory, "no-audio.mp4");
    await createFixture(runFFmpeg, audioFixture, true);
    await createFixture(runFFmpeg, noAudioFixture, false);

    const videoId = randomUUID().replaceAll("-", "").padStart(24, "0").slice(0, 24);
    const audioResult = await generateHls(audioFixture, {
        resolutions: ["360p", "480p"]
    });
    const stored = await storeLocalHls(videoId, audioResult.directory);
    const masterPath = getLocalHlsFile(stored.storageId, "master.m3u8");
    const master = await readFile(masterPath, "utf8");

    assert.match(master, /#EXTM3U/);
    assert.match(master, /#EXT-X-INDEPENDENT-SEGMENTS/);
    assert.match(master, /BANDWIDTH=\d+.*RESOLUTION=\d+x\d+/);
    assert.match(master, /360p\/index\.m3u8/);
    assert.match(master, /480p\/index\.m3u8/);

    const segmentCounts = [];
    for (const variant of audioResult.variants) {
        const playlistPath = getLocalHlsFile(
            stored.storageId,
            variant.playlistPath
        );
        const playlist = await readFile(playlistPath, "utf8");
        const parsed = parsePlaylistSegments(playlist);
        assert.ok(parsed.segments.length >= 2);
        assert.ok(parsed.durations.every((duration) =>
            duration > 0 && duration <= 6.5
        ));
        segmentCounts.push(parsed.segments.length);

        for (const segmentName of parsed.segments) {
            const segmentPath = getLocalHlsFile(
                stored.storageId,
                `${variant.resolution}/${segmentName}`
            );
            const details = await stat(segmentPath);
            assert.ok(details.isFile() && details.size > 0);
            const { stdout } = await runFFprobe([
                "-v", "error",
                "-show_entries",
                "stream=codec_name,codec_type,width,height",
                "-of", "json",
                "-protocol_whitelist", "file,pipe",
                segmentPath
            ]);
            const probe = JSON.parse(stdout);
            const video = probe.streams.find(
                (stream) => stream.codec_type === "video"
            );
            const audio = probe.streams.find(
                (stream) => stream.codec_type === "audio"
            );
            assert.equal(video.codec_name, "h264");
            assert.equal(video.width, variant.width);
            assert.equal(video.height, variant.height);
            assert.equal(audio?.codec_name, "aac");
        }
    }
    assert.deepEqual(segmentCounts, [3, 3]);

    const noAudioResult = await generateHls(noAudioFixture, {
        resolutions: ["360p"]
    });
    const noAudioVariant = noAudioResult.variants[0];
    assert.equal(noAudioVariant.hasAudio, false);
    assert.equal(noAudioVariant.audioCodec, null);

    await assert.rejects(
        generateHls(noAudioFixture, { resolutions: ["8k"] }),
        RangeError
    );
    await assert.rejects(
        generateHls(noAudioFixture, {
            resolutions: ["360p"],
            timeoutMs: 1
        }),
        (error) => error.code === "PROCESS_TIMEOUT"
    );

    console.log("PASS - HLS master and 360p/480p media playlists contain valid metadata");
    console.log("PASS - MPEG-TS segments are FFprobe-valid and boundaries are aligned");
    console.log("PASS - HLS supports both audio and video-only fixtures");
    console.log("PASS - Failed HLS processing rejects unsupported resolutions and timeouts");
};

try {
    await main();
} catch (error) {
    console.error(`HLS integration tests failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    await rm(testDirectory, { recursive: true, force: true });
}
