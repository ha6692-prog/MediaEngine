import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hlsStorageIds = [];
const testDirectory = await mkdtemp(
    join(tmpdir(), "mediaengine-video-media-test-")
);
process.env.FFMPEG_OUTPUT_DIR = join(testDirectory, "ffmpeg-output");
process.env.VIDEO_PROCESSING_TEMP_DIR = join(testDirectory, "processing-temp");
process.env.VIDEO_VARIANT_RESOLUTIONS = "360p,480p,720p,1080p";

class ControlledStorage {
    constructor(directory) {
        this.directory = directory;
        this.assets = new Map();
    }

    async downloadSource(video) {
        return { path: video.fixturePath };
    }

    async upload(filePath, resourceType) {
        await mkdir(this.directory, { recursive: true });
        const publicId = randomUUID();
        const format = resourceType === "image" ? "jpg" : "mp4";
        const storedPath = join(this.directory, `${publicId}.${format}`);
        await copyFile(filePath, storedPath);
        this.assets.set(publicId, storedPath);
        return {
            public_id: publicId,
            resource_type: resourceType,
            format,
            secure_url: `https://media.test/${publicId}.${format}`
        };
    }

    async delete(publicId) {
        const path = this.assets.get(publicId);
        if (path) {
            await rm(path, { force: true });
            this.assets.delete(publicId);
        }
        return { result: "ok" };
    }
}

const createFixture = async (runFFmpeg, path, withAudio) => {
    const args = [
        "-nostdin",
        "-hide_banner",
        "-v", "error",
        "-f", "lavfi",
        "-i", "testsrc=size=1280x720:rate=24"
    ];
    if (withAudio) {
        args.push(
            "-f", "lavfi",
            "-i", "sine=frequency=880:sample_rate=44100"
        );
    }
    args.push(
        "-t", "2",
        "-map", "0:v:0",
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-pix_fmt", "yuv420p"
    );
    if (withAudio) {
        args.push("-map", "1:a:0", "-c:a", "aac");
    } else {
        args.push("-an");
    }
    args.push("-movflags", "+faststart", path);
    await runFFmpeg(args);
};

const main = async () => {
    const [{ runFFmpeg, runFFprobe }, {
        getVideoMetadata
    }, {
        processVideoMedia
    }, {
        getLocalHlsFile
    }] = await Promise.all([
        import("../src/utils/processRunner.js"),
        import("../src/services/ffmpeg.service.js"),
        import("../src/services/videoMediaProcessing.service.js"),
        import("../src/services/hlsStorage.service.js")
    ]);

    await runFFmpeg(["-version"]);
    await runFFprobe(["-version"]);

    const sourcePath = join(testDirectory, "source-with-audio.mp4");
    const smallSourcePath = join(testDirectory, "source-small-no-audio.mp4");
    await createFixture(runFFmpeg, sourcePath, true);
    await runFFmpeg([
        "-nostdin",
        "-hide_banner",
        "-v", "error",
        "-f", "lavfi",
        "-i", "testsrc=size=320x240:rate=24",
        "-t", "2",
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-pix_fmt", "yuv420p",
        "-an",
        smallSourcePath
    ]);

    const storage = new ControlledStorage(join(testDirectory, "controlled-storage"));
    const processed = await processVideoMedia(
        {
            _id: "111111111111111111111111",
            fixturePath: sourcePath
        },
        { storage }
    );
    hlsStorageIds.push(processed.hlsStorageId);
    assert.ok(processed.hlsPlaybackUrl?.endsWith("/hls/master.m3u8"));
    assert.ok(processed.hlsStorageId);
    assert.ok(processed.hlsVariants.length >= 1);
    assert.deepEqual(
        processed.videoVariants.map(({ targetResolution }) => targetResolution),
        ["360p", "480p", "720p"]
    );
    assert.equal(processed.videoVariants.length, 3);

    for (const variant of processed.videoVariants) {
        const storedPath = storage.assets.get(variant.storageId);
        assert.ok(storedPath, `Variant ${variant.targetResolution} was not stored`);
        const metadata = await getVideoMetadata(storedPath);
        assert.equal(metadata.codec, "h264");
        assert.equal(metadata.audioCodec, "aac");
        assert.equal(metadata.hasAudio, true);
        assert.equal(metadata.width, variant.width);
        assert.equal(metadata.height, variant.height);
        assert.ok(metadata.width <= 1280 && metadata.height <= 720);
        assert.ok(
            Math.abs(metadata.width / metadata.height - 16 / 9) < 0.01,
            `Aspect ratio changed for ${variant.targetResolution}`
        );
    }

    const thumbnailPath = storage.assets.get(processed.thumbnailPublicId);
    assert.ok(thumbnailPath, "Generated thumbnail was not stored");
    const { stdout } = await runFFprobe([
        "-v", "error",
        "-show_streams",
        "-of", "json",
        "-protocol_whitelist", "file,pipe",
        thumbnailPath
    ]);
    const thumbnailProbe = JSON.parse(stdout);
    const thumbnailStream = thumbnailProbe.streams.find(
        (stream) => stream.codec_type === "video"
    );
    assert.equal(thumbnailStream?.codec_name, "mjpeg");
    assert.ok(thumbnailStream.width > 0 && thumbnailStream.height > 0);

    const thumbnailMetadata = await getVideoMetadata(sourcePath);
    assert.ok(thumbnailMetadata.duration > 0);
    assert.equal(thumbnailMetadata.hasAudio, true);

    const smallProcessed = await processVideoMedia(
        {
            _id: "222222222222222222222222",
            fixturePath: smallSourcePath
        },
        { storage }
    );
    hlsStorageIds.push(smallProcessed.hlsStorageId);
    assert.equal(smallProcessed.videoVariants.length, 1);
    const smallVariant = smallProcessed.videoVariants[0];
    const smallMetadata = await getVideoMetadata(
        storage.assets.get(smallVariant.storageId)
    );
    assert.equal(smallMetadata.width, 320);
    assert.equal(smallMetadata.height, 240);
    assert.equal(smallMetadata.hasAudio, false);
    assert.ok(smallMetadata.width <= 320 && smallMetadata.height <= 240);

    const failedVideoId = "333333333333333333333333";
    const failedOwnerId = randomUUID();
    const failedStorageId =
        `${failedVideoId}-v1-${failedOwnerId}`;
    hlsStorageIds.push(failedStorageId);
    const failedStorage = new ControlledStorage(
        join(testDirectory, "failed-controlled-storage")
    );
    const failingStorage = {
        downloadSource: (video, signal) =>
            failedStorage.downloadSource(video, signal),
        upload: async (filePath, resourceType) => {
            if (resourceType === "image") {
                throw new Error("Injected thumbnail storage outage");
            }
            return failedStorage.upload(filePath, resourceType);
        },
        delete: (publicId, resourceType) =>
            failedStorage.delete(publicId, resourceType)
    };
    await assert.rejects(
        processVideoMedia(
            { _id: failedVideoId, fixturePath: sourcePath },
            {
                storage: failingStorage,
                processingVersion: 1,
                ownerId: failedOwnerId
            }
        ),
        /Video processing failed/
    );
    assert.equal(failedStorage.assets.size, 0);
    await assert.rejects(
        access(getLocalHlsFile(failedStorageId, "master.m3u8"))
    );
    console.log("PASS - Real FFmpeg generated and FFprobe validated 360p/480p/720p variants");
    console.log("PASS - Variants preserve aspect ratio and do not upscale smaller sources");
    console.log("PASS - Real thumbnail generation and video/audio metadata extraction");
    console.log("PASS - Injected storage failure removes uploaded variants and staged HLS output");
};

try {
    await main();
} catch (error) {
    console.error(`Video media integration tests failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    const { deleteLocalHls } =
        await import("../src/services/hlsStorage.service.js");
    await Promise.all(
        hlsStorageIds.map((storageId) => deleteLocalHls(storageId))
    );
    await rm(testDirectory, { recursive: true, force: true });
}
