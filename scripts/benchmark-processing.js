import "dotenv/config";

import autocannon from "autocannon";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
    access,
    copyFile,
    mkdir,
    readFile,
    rm,
    writeFile
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

const DATABASE_NAME = "videotube_benchmark";
const RUN_ID = process.env.BENCH_RUN_ID
    || new Date().toISOString().replace(/[:.]/g, "-");
const RUN_DIRECTORY = join(process.cwd(), "benchmarks", "results", RUN_ID);
const PROCESSING_DIRECTORY = join(RUN_DIRECTORY, "processing");
const FIXTURE_DIRECTORY = join(PROCESSING_DIRECTORY, "fixture");
const FIXTURE_PATH = join(FIXTURE_DIRECTORY, "stage26-synthetic.mp4");
const FIXTURE_RELATIVE_PATH = [
    "benchmarks",
    "results",
    RUN_ID,
    "processing",
    "fixture",
    "stage26-synthetic.mp4"
].join("/");
const ASSET_DIRECTORY = join(PROCESSING_DIRECTORY, "local-media");
const WORK_DIRECTORY = join(PROCESSING_DIRECTORY, "work");
const FIXTURE_DURATION_SECONDS = 2;
const WORKER_CONCURRENCY = Number(process.env.BENCH_WORKER_CONCURRENCY || 2);
const BACKGROUND_JOB_COUNT = Number(
    process.env.BENCH_BACKGROUND_JOBS || WORKER_CONCURRENCY * 2
);
const ASYNC_JOB_COUNT = Number(process.env.BENCH_ASYNC_UPLOAD_JOBS || 3);
const HTTP_DURATION_SECONDS = Number(
    process.env.BENCH_BACKGROUND_HTTP_DURATION_SECONDS || 15
);
const WARMUP_SECONDS = Number(process.env.BENCH_WARMUP_SECONDS || 5);

for (const [name, value, maximum] of [
    ["BENCH_WORKER_CONCURRENCY", WORKER_CONCURRENCY, 8],
    ["BENCH_BACKGROUND_JOBS", BACKGROUND_JOB_COUNT, 32],
    ["BENCH_ASYNC_UPLOAD_JOBS", ASYNC_JOB_COUNT, 10],
    ["BENCH_BACKGROUND_HTTP_DURATION_SECONDS", HTTP_DURATION_SECONDS, 300],
    ["BENCH_WARMUP_SECONDS", WARMUP_SECONDS, 60]
]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
        throw new RangeError(`${name} must be from 1 to ${maximum}`);
    }
}

process.env.MONGODB_DB_NAME = DATABASE_NAME;
process.env.QUEUE_ENABLED = "true";
process.env.REDIS_ENABLED = "false";
process.env.VIDEO_VARIANT_RESOLUTIONS = "360p";
process.env.FFMPEG_THREADS = "1";
process.env.FFMPEG_VIDEO_PRESET = "ultrafast";
process.env.FFMPEG_VIDEO_CRF = "23";
process.env.FFMPEG_AUDIO_BITRATE = "128k";
process.env.FFMPEG_OUTPUT_DIR = join(WORK_DIRECTORY, "ffmpeg");
process.env.VIDEO_PROCESSING_TEMP_DIR = join(WORK_DIRECTORY, "downloads");
process.env.HLS_STORAGE_DIR = join(WORK_DIRECTORY, "hls");

const wait = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

const ensureOutputDirectoryIsNew = async (directory) => {
    try {
        await access(directory);
    } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
    }
    throw new Error(
        `Benchmark output already exists: ${directory}. ` +
        "Use a new BENCH_RUN_ID to preserve existing results."
    );
};

const summary = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const percentile = (fraction) =>
        sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
    return {
        count: values.length,
        average: values.reduce((sum, value) => sum + value, 0) / values.length,
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
        min: sorted[0],
        max: sorted.at(-1)
    };
};

const hostDetails = () => ({
    platform: process.platform,
    architecture: process.arch,
    osRelease: os.release(),
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    logicalCpus: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    nodeVersion: process.version
});

const getFreePort = async () => new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
        const port = server.address().port;
        server.close((error) => error ? reject(error) : resolve(port));
    });
});

const startApi = async () => {
    const port = await getFreePort();
    const child = spawn(process.execPath, ["src/index.js"], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            PORT: String(port),
            NODE_ENV: "development",
            RATE_LIMIT_ENABLED: "false",
            REDIS_ENABLED: "false",
            QUEUE_ENABLED: "true",
            MONGODB_DB_NAME: DATABASE_NAME
        },
        stdio: "ignore",
        windowsHide: true
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 15_000;
    let startupError;
    child.once("error", (error) => {
        startupError = error;
    });
    while (Date.now() < deadline) {
        if (startupError) throw startupError;
        if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`API process exited with status ${child.exitCode}`);
        }
        try {
            const response = await fetch(`${baseUrl}/health/live`, {
                signal: AbortSignal.timeout(1_000)
            });
            if (response.ok) return { child, baseUrl };
        } catch {
            await wait(250);
        }
    }
    await stopApi({ child });
    throw new Error("Benchmark API did not become ready");
};

const stopApi = async ({ child }) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
        }, 12_000);
        child.once("exit", () => {
            clearTimeout(timer);
            resolve();
        });
        child.kill("SIGTERM");
    });
};

const createLocalStorage = () => {
    const assets = new Map();
    return {
        assets,
        async downloadSource() {
            return { path: FIXTURE_PATH };
        },
        async upload(filePath, resourceType) {
            await mkdir(ASSET_DIRECTORY, { recursive: true });
            const publicId = randomUUID();
            const format = resourceType === "image" ? "jpg" : "mp4";
            const target = join(ASSET_DIRECTORY, `${publicId}.${format}`);
            await copyFile(filePath, target);
            assets.set(publicId, target);
            return {
                public_id: publicId,
                resource_type: resourceType,
                format,
                secure_url: `https://benchmark.invalid/${publicId}.${format}`
            };
        },
        async delete(publicId) {
            const target = assets.get(publicId);
            if (target) {
                await rm(target, { force: true });
                assets.delete(publicId);
            }
            return { result: "ok" };
        },
        async cleanup() {
            await Promise.all(
                [...assets.keys()].map((publicId) => this.delete(publicId))
            );
        }
    };
};

const writeJson = async (fileName, value) => {
    await writeFile(
        join(PROCESSING_DIRECTORY, fileName),
        `${JSON.stringify(value, null, 2)}\n`
    );
};

const generateFixture = async (runFFmpeg) => {
    await mkdir(FIXTURE_DIRECTORY, { recursive: true });
    await runFFmpeg([
        "-nostdin",
        "-hide_banner",
        "-v", "error",
        "-f", "lavfi",
        "-i", "testsrc2=size=640x360:rate=30",
        "-f", "lavfi",
        "-i", "sine=frequency=440:sample_rate=44100",
        "-t", String(FIXTURE_DURATION_SECONDS),
        "-map", "0:v:0",
        "-map", "1:a:0",
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "23",
        "-threads", "1",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "128k",
        "-metadata", "creation_time=2026-01-01T00:00:00Z",
        "-movflags", "+faststart",
        FIXTURE_PATH
    ]);
    const content = await readFile(FIXTURE_PATH);
    const { createHash } = await import("node:crypto");
    return {
        path: FIXTURE_RELATIVE_PATH,
        sizeBytes: content.length,
        sha256: createHash("sha256").update(content).digest("hex"),
        durationSeconds: FIXTURE_DURATION_SECONDS,
        resolution: "640x360",
        frameRate: 30,
        audio: "440Hz sine, 44100Hz",
        settings: {
            videoCodec: "libx264",
            preset: "ultrafast",
            crf: 23,
            threads: 1,
            audioCodec: "aac",
            audioBitrate: "128k"
        }
    };
};

const processSynchronously = async (fixture, storage, processor) => {
    const { discardProcessedVideoMedia } =
        await import("../src/services/videoMediaProcessing.service.js");
    const runs = [];
    for (let repetition = 1; repetition <= 3; repetition += 1) {
        const id = new mongoose.Types.ObjectId();
        const startedAt = performance.now();
        const media = await processor(
            { _id: String(id), sourceVideoUrl: "https://benchmark.invalid/source.mp4" },
            {
                processingVersion: 1,
                ownerId: randomUUID(),
                signal: new AbortController().signal,
                onProgress: async () => {}
            }
        );
        runs.push({
            repetition,
            durationMs: performance.now() - startedAt,
            videoVariantCount: media.videoVariants.length,
            hlsVariantCount: media.hlsVariants.length
        });
        await discardProcessedVideoMedia(media, { storage });
    }
    const durations = runs.map(({ durationMs }) => durationMs);
    const result = {
        status: "measured",
        workload: { repetitions: runs.length, fixture },
        synchronousProcessingMs: summary(durations),
        runs,
        comparisonNote:
            "Direct local-media processing; not an HTTP latency measurement."
    };
    await writeJson("synchronous-processing.json", result);
    console.log(
        `Sync processing: avg ${result.synchronousProcessingMs.average.toFixed(1)}ms`
    );
};

const readMetrics = async (baseUrl) => {
    try {
        const headers = process.env.METRICS_TOKEN
            ? { authorization: `Bearer ${process.env.METRICS_TOKEN}` }
            : {};
        const response = await fetch(`${baseUrl}/health/metrics`, {
            headers,
            signal: AbortSignal.timeout(2_000)
        });
        return response.ok ? response.text() : null;
    } catch {
        return null;
    }
};

const scrapeValue = (text, name) => {
    if (!text) return null;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`^${escaped}(?:\\{[^}]*\\})?\\s+([\\d.eE+-]+)$`, "m")
        .exec(text);
    return match ? Number(match[1]) : null;
};

const metricDelta = (before, after) =>
    Number.isFinite(before) && Number.isFinite(after)
        ? Math.max(0, after - before)
        : null;

const runHttpLoad = async (baseUrl) => {
    const url = `${baseUrl}/api/v1/videos?page=1&limit=10`;
    const headers = process.env.METRICS_TOKEN
        ? { authorization: `Bearer ${process.env.METRICS_TOKEN}` }
        : {};
    const beforeText = await readMetrics(baseUrl);
    const userCpuStart = scrapeValue(
        beforeText,
        "mediaengine_process_cpu_user_seconds_total"
    );
    const systemCpuStart = scrapeValue(
        beforeText,
        "mediaengine_process_cpu_system_seconds_total"
    );
    const rssStart = scrapeValue(
        beforeText,
        "mediaengine_process_resident_memory_bytes"
    );
    const cpuStart = process.cpuUsage();
    const latencySamples = [];
    const result = await new Promise((resolve, reject) => {
        const instance = autocannon({
            url,
            connections: 10,
            duration: HTTP_DURATION_SECONDS,
            pipelining: 1,
            timeout: 10,
            headers
        }, (error, value) => error ? reject(error) : resolve(value));
        instance.on("error", reject);
        instance.on("response", (_client, _status, _bytes, responseTime) => {
            latencySamples.push(responseTime);
        });
    });
    const cpu = process.cpuUsage(cpuStart);
    const afterText = await readMetrics(baseUrl);
    const cpuTotal = (cpu.user + cpu.system) / 1_000_000;
    const userCpuSeconds = metricDelta(
        userCpuStart,
        scrapeValue(afterText, "mediaengine_process_cpu_user_seconds_total")
    );
    const systemCpuSeconds = metricDelta(
        systemCpuStart,
        scrapeValue(afterText, "mediaengine_process_cpu_system_seconds_total")
    );
    const rssEnd = scrapeValue(
        afterText,
        "mediaengine_process_resident_memory_bytes"
    );
    const durationSeconds = Number(result.duration);
    const raw = {
        status: "measured",
        workload: {
            endpoint: "/api/v1/videos?page=1&limit=10",
            connections: 10,
            durationSeconds: HTTP_DURATION_SECONDS,
            warmupSeconds: WARMUP_SECONDS,
            pipelining: 1
        },
        http: {
            requests: result.requests.total,
            requestsPerSecond: result.requests.average,
            averageLatencyMs: result.latency.average,
            p50LatencyMs: summary(latencySamples)?.p50 ?? null,
            p95LatencyMs: summary(latencySamples)?.p95 ?? null,
            p99LatencyMs: summary(latencySamples)?.p99 ?? null,
            errors: result.errors,
            timeouts: result.timeouts,
            non2xx: Object.entries(result.statusCodeStats ?? {})
                .filter(([status]) => !status.startsWith("2"))
                .reduce((sum, [, record]) => sum + record.count, 0)
        },
        apiProcess: {
            cpuUserSeconds,
            cpuSystemSeconds,
            residentBytesStart: rssStart,
            residentBytesEnd: rssEnd,
            observedPeakBytes:
                Number.isFinite(rssStart) && Number.isFinite(rssEnd)
                    ? Math.max(rssStart, rssEnd)
                    : null
        },
        benchmarkRunner: {
            cpuSeconds: cpuTotal,
            cpuPercentOfOneCore: Number.isFinite(durationSeconds)
                && durationSeconds > 0
                ? cpuTotal / durationSeconds * 100
                : null
        },
        warmup: {
            requests: 0,
            requestsPerSecond: 0,
            performedBeforeWorkerQueueing: true,
            warmupSeconds: WARMUP_SECONDS
        }
    };
    return raw;
};

const waitForCompletion = async (Video, videoId, timeoutMs = 300_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const video = await Video.findById(videoId)
            .select(
                "+processingStatus +processingStartedAt +processingCompletedAt " +
                "+processingError +hlsStorageId +sourceVideoPublicId"
            )
            .lean()
            .exec();
        if (!video) throw new Error(`Benchmark video ${videoId} disappeared`);
        if (video.processingStatus === "READY") return video;
        if (video.processingStatus === "FAILED") {
            throw new Error(`Benchmark job failed: ${video.processingError}`);
        }
        await wait(100);
    }
    throw new Error(`Benchmark video ${videoId} did not complete in time`);
};

const waitForAnyActiveJob = async (Video, videoIds, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const active = await Video.countDocuments({
            _id: { $in: videoIds },
            processingStatus: "PROCESSING"
        }).exec();
        if (active > 0) return active;
        await wait(100);
    }
    return 0;
};

const runQueueBenchmarks = async ({
    fixture,
    storage,
    processor,
    api
}) => {
    const {
        createVideoWorker,
        closeVideoWorker
    } = await import("../src/workers/video.worker.js");
    const {
        createUnprocessedVideo,
        enqueueVideoProcessing,
        createVideoJobId
    } = await import("../src/services/videoJob.service.js");
    const { Video } = await import("../src/models/video.model.js");
    const { User } = await import("../src/models/user.model.js");
    const { deleteLocalHls } =
        await import("../src/services/hlsStorage.service.js");
    const { getVideoQueue, closeVideoQueue } =
        await import("../src/queues/video.queue.js");

    let queue;
    try {
        queue = await getVideoQueue();
        await queue.waitUntilReady();
    } catch (error) {
        await closeVideoQueue().catch((closeError) => {
            throw new AggregateError([error, closeError], "Queue probe cleanup failed");
        });
        await writeJson("concurrent-processing.json", {
            status: "skipped",
            reason: `Queue Redis unavailable: ${error.message}`,
            workload: {
                fixture,
                concurrency: WORKER_CONCURRENCY,
                jobCount: BACKGROUND_JOB_COUNT
            }
        });
        await writeJson("worker-recovery.json", {
            status: "skipped",
            reason: `Queue Redis unavailable: ${error.message}`
        });
        await writeJson("api-during-ffmpeg.json", {
            status: "skipped",
            reason: `Queue Redis unavailable: ${error.message}`
        });
        await writeJson("async-upload-acceptance.json", {
            status: "skipped",
            reason: `Queue Redis unavailable: ${error.message}`
        });
        await writeJson("async-completion.json", {
            status: "skipped",
            reason: `Queue Redis unavailable: ${error.message}`
        });
        return;
    }

    let worker;
    let user;
    const createdIds = [];
    const jobs = [];
    const processingAdapter = async (video, options) => {
        if (String(video._id) === interruptionVideoId && !interrupted) {
            interrupted = true;
            throw new Error("Injected one-time benchmark worker interruption");
        }
        return processor(video, options);
    };
    let interruptionVideoId;
    let interrupted = false;
    let processingStarted = process.cpuUsage();
    let workerStartedAt = performance.now();
    try {
        worker = createVideoWorker({
            concurrency: WORKER_CONCURRENCY,
            processor: processingAdapter
        });
        await worker.waitUntilReady();

        const owner = new mongoose.Types.ObjectId();
        for (let index = 0; index < BACKGROUND_JOB_COUNT; index += 1) {
            const video = await createUnprocessedVideo({
                videoFile: "https://benchmark.invalid/source.mp4",
                title: `Stage 26 background job ${RUN_ID}-${index}`,
                description: "Reproducible benchmark fixture",
                duration: fixture.durationSeconds,
                owner,
                sourceVideoUrl: "https://benchmark.invalid/source.mp4"
            });
            createdIds.push(video._id);
            jobs.push({
                videoId: String(video._id)
            });
        }

        const apiWarmup = await autocannon({
            url: `${api.baseUrl}/api/v1/videos?page=1&limit=10`,
            connections: 10,
            duration: WARMUP_SECONDS,
            pipelining: 1
        });

        const uploadConfigured = Boolean(
            process.env.CLOUDINARY_CLOUD_NAME
            && process.env.CLOUDINARY_API_KEY
            && process.env.CLOUDINARY_API_SECRET
            && process.env.ACCESS_TOKEN_SECRET
        );
        let acceptedUploads = [];
        if (uploadConfigured) {
            user = await User.create({
                username: `stage26_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
                email: `stage26_${randomUUID()}@example.test`,
                fullName: "Stage 26 Benchmark",
                avatar: "https://example.test/benchmark.png",
                password: randomUUID()
            });
            const token = user.generateAccessToken();
            const content = await readFile(FIXTURE_PATH);
            const uploadStarted = performance.now();
            acceptedUploads = await Promise.all(
                Array.from({ length: ASYNC_JOB_COUNT }, async (_, index) => {
                    const form = new FormData();
                    form.append("title", `Stage 26 async upload ${RUN_ID}-${index}`);
                    form.append(
                        "description",
                        "Same deterministic synthetic video fixture"
                    );
                    form.append(
                        "video",
                        new Blob([content], { type: "video/mp4" }),
                        "stage26-synthetic.mp4"
                    );
                    const requestStartedAt = Date.now();
                    const response = await fetch(`${api.baseUrl}/api/v1/videos`, {
                        method: "POST",
                        headers: {
                            authorization: `Bearer ${token}`,
                            "Idempotency-Key": `stage26-${RUN_ID}-${index}`
                        },
                        body: form,
                        signal: AbortSignal.timeout(120_000)
                    });
                    const body = await response.json();
                    if (response.status !== 202) {
                        throw new Error(
                            `Async upload returned ${response.status}: ${body.message}`
                        );
                    }
                    return {
                        videoId: body.data.videoId,
                        jobId: createVideoJobId(
                            body.data.videoId,
                            body.data.processingVersion
                        ),
                        acceptedLatencyMs: Date.now() - requestStartedAt,
                        requestStartedAt,
                        acceptedAt: Date.now()
                    };
                })
            );
            await writeJson("async-upload-acceptance.json", {
                status: "measured",
                workload: {
                    endpoint: "POST /api/v1/videos",
                    repetitions: acceptedUploads.length,
                    concurrentRequests: acceptedUploads.length,
                    fixtureSha256: fixture.sha256,
                    ffmpegSettings: fixture.settings,
                    workerStorageAdapter:
                        "Local output adapter; API source upload uses configured Cloudinary"
                },
                acceptanceLatencyMs: summary(
                    acceptedUploads.map(({ acceptedLatencyMs }) => acceptedLatencyMs)
                ),
                acceptedRequests: acceptedUploads,
                completeAt: new Date().toISOString(),
                preparationTimeMs: performance.now() - uploadStarted
            });
        } else {
            await writeJson("async-upload-acceptance.json", {
                status: "skipped",
                reason:
                    "CLOUDINARY credentials or ACCESS_TOKEN_SECRET are not configured",
                workload: {
                    endpoint: "POST /api/v1/videos",
                    fixtureSha256: fixture.sha256
                }
            });
        }

        const toSubmit = jobs.map((job) => ({ ...job }));
        const manuallySubmitted = await Promise.all(toSubmit.map(async (job) => {
            const queuedAt = Date.now();
            const start = Date.now();
            const result = await enqueueVideoProcessing({
                videoId: job.videoId,
                sourceVideoUrl: "https://benchmark.invalid/source.mp4"
            }, {
                prefix: queue.qualifiedName.split(":").slice(0, -1).join(":")
            });
            return { ...job, queuedAt, enqueueMs: Date.now() - start, ...result };
        }));
        const submissions = [
            ...manuallySubmitted,
            ...acceptedUploads.map(({ videoId, acceptedAt }) => ({
                videoId,
                jobId: createVideoJobId(videoId, 1),
                queuedAt: acceptedAt,
                fromHttpUpload: true
            }))
        ];
        const activeAtLoadStart = await waitForAnyActiveJob(
            Video,
            submissions.map(({ videoId }) => videoId)
        );
        processingStarted = process.cpuUsage();
        workerStartedAt = performance.now();
        const loadPromise = runHttpLoad(api.baseUrl);
        const completionStarted = Date.now();
        const completed = await Promise.all(
            submissions.map(async (job) => {
                const video = await waitForCompletion(Video, job.videoId);
                return {
                    videoId: job.videoId,
                    queueWaitMs: Math.max(0, video.processingStartedAt.getTime() - job.queuedAt),
                    processingDurationMs:
                        video.processingCompletedAt.getTime()
                        - video.processingStartedAt.getTime(),
                    endToEndMs: video.processingCompletedAt.getTime() - job.queuedAt,
                    completedAt: video.processingCompletedAt
                };
            })
        );
        const http = await loadPromise;
        const elapsedMs = Math.max(
            1,
            Math.max(...completed.map(({ completedAt }) =>
                new Date(completedAt).getTime()
            ))
            - Math.min(...submissions.map(({ queuedAt }) => queuedAt))
        );
        const processingOnly = completed.filter(
            (_item, index) => !submissions[index].fromHttpUpload
        );
        const asyncCompleted = completed.slice(manuallySubmitted.length);
        const asyncElapsedMs = acceptedUploads.length
            ? Math.max(
                1,
                Math.max(...asyncCompleted.map(({ completedAt }) =>
                    new Date(completedAt).getTime()
                ))
                - Math.min(...acceptedUploads.map(({ acceptedAt }) => acceptedAt))
            )
            : 1;
        const jobsPerMinute = completed.length / (elapsedMs / 60_000);
        const cpu = process.cpuUsage(processingStarted);
        const cpuSeconds = (cpu.user + cpu.system) / 1_000_000;
        const queueResult = {
            status: "measured",
            workload: {
                fixture,
                concurrency: WORKER_CONCURRENCY,
                queuedVideoJobs: jobs.length,
                asyncHttpJobs: acceptedUploads.length,
                ffmpegSettings: fixture.settings,
                retries: 3,
                warmedUpBeforeQueueing: apiWarmup.requests.total,
                activeJobsWhenApiLoadStarted: activeAtLoadStart
            },
            metrics: {
                queueWaitMs: summary(processingOnly.map(({ queueWaitMs }) => queueWaitMs)),
                processingDurationMs: summary(
                    processingOnly.map(({ processingDurationMs }) => processingDurationMs)
                ),
                endToEndCompletionMs: summary(
                    processingOnly.map(({ endToEndMs }) => endToEndMs)
                ),
                jobsCompleted: completed.length,
                elapsedMs,
                jobsCompletedPerMinute: jobsPerMinute,
                workerNodeProcessCpuSeconds: cpuSeconds,
                workerNodeCpuPercentOfOneCore:
                    cpuSeconds / (performance.now() - workerStartedAt) * 100_000,
                workerNodeRssBytes: process.memoryUsage().rss
            },
            apiResponsivenessWhileJobsActive: http,
            completedJobs: completed,
            limitations: [
                "Worker CPU and RSS are measured for the benchmark Node process; child FFmpeg CPU is not included.",
                "Worker CPU and RSS cover the Node worker host process, not its FFmpeg child processes."
            ]
        };
        await writeJson("concurrent-processing.json", queueResult);
        if (activeAtLoadStart === 0) {
            queueResult.apiResponsivenessWhileJobsActive.status =
                "no-worker-overlap";
            queueResult.apiResponsivenessWhileJobsActive.limitation =
                "No worker was active at the HTTP measurement start; do not interpret as contention data.";
            await writeJson("concurrent-processing.json", queueResult);
        }

        const recoveryVideo = await createUnprocessedVideo({
            videoFile: "https://benchmark.invalid/recovery.mp4",
            title: `Stage 26 recovery ${RUN_ID}`,
            description: "One injected processor interruption",
            duration: fixture.durationSeconds,
            owner,
            sourceVideoUrl: "https://benchmark.invalid/recovery.mp4"
        });
        interruptionVideoId = String(recoveryVideo._id);
        createdIds.push(recoveryVideo._id);
        const recoveryStart = Date.now();
        const recoverySubmission = await enqueueVideoProcessing({
            videoId: String(recoveryVideo._id),
            sourceVideoUrl: recoveryVideo.sourceVideoUrl
        });
        const recovered = await waitForCompletion(
            Video,
            String(recoveryVideo._id)
        );
        const recoveryJob = await queue.getJob(recoverySubmission.jobId);
        await writeJson("worker-recovery.json", {
            status: "measured",
            method: "One injected processor interruption; BullMQ retry and same-owner version reconciliation",
            attemptsMade: recoveryJob?.attemptsMade ?? null,
            completed: recovered.processingStatus === "READY",
            recoveryTimeMs: Date.now() - recoveryStart,
            fixtureSha256: fixture.sha256,
            caveat:
                "This injects a controlled attempt failure, not an operating-system process kill."
        });

        await writeJson("async-completion.json", {
            status: acceptedUploads.length ? "measured" : "skipped",
            reason: acceptedUploads.length
                ? undefined
                : "Cloudinary credentials were unavailable for HTTP upload completion timing.",
            metrics: acceptedUploads.length
                ? {
                    acceptanceLatencyMs: summary(
                        acceptedUploads.map(({ acceptedLatencyMs }) =>
                            acceptedLatencyMs
                        )
                    ),
                    queueWaitMs: summary(asyncCompleted.map(
                        ({ queueWaitMs }) => queueWaitMs
                    )),
                    processingDurationMs: summary(asyncCompleted.map(
                        ({ processingDurationMs }) => processingDurationMs
                    )),
                    endToEndFromAcceptanceMs: summary(asyncCompleted.map(
                        ({ endToEndMs }) => endToEndMs
                    )),
                    jobsCompletedPerMinute: acceptedUploads.length
                        / (asyncElapsedMs / 60_000)
                }
                : null
        });
        const apiOverlap = activeAtLoadStart > 0;
        await writeJson("api-during-ffmpeg.json", {
            status: apiOverlap && http ? "measured" : "no-worker-overlap",
            reason: apiOverlap
                ? undefined
                : "The worker was not observed active when the API load began.",
            connections: 10,
            activeJobsAtLoadStart: activeAtLoadStart,
            measurements: http
        });

        if (recoveryJob) {
            await recoveryJob.remove();
        }
        for (const submission of submissions) {
            const job = await queue.getJob(submission.jobId);
            if (job) await job.remove();
        }
        console.log(
            `Worker benchmark: ${completed.length} jobs, ` +
            `${jobsPerMinute.toFixed(2)} jobs/min`
        );
    } finally {
        const cleanupErrors = [];
        const attemptCleanup = async (operation) => {
            try {
                await operation();
            } catch (error) {
                cleanupErrors.push(error);
            }
        };
        if (worker) {
            await attemptCleanup(() => closeVideoWorker(worker));
        }
        let docs = [];
        if (createdIds.length) {
            try {
                docs = await Video.find({ _id: { $in: createdIds } })
                    .select(
                        "+hlsStorageId +sourceVideoPublicId +sourceVideoFormat " +
                        "+videoFilePublicId +thumbnailPublicId +processingJobId"
                    )
                    .lean()
                    .exec();
            } catch (error) {
                cleanupErrors.push(error);
            }
            for (const doc of docs) {
                if (doc.processingJobId) {
                    await attemptCleanup(async () => {
                        const job = await queue.getJob(doc.processingJobId);
                        if (job) await job.remove();
                    });
                }
                for (const publicId of [
                    doc.videoFilePublicId,
                    doc.thumbnailPublicId
                ]) {
                    if (publicId) {
                        await attemptCleanup(() => storage.delete(publicId));
                    }
                }
            }
            await attemptCleanup(() =>
                Video.deleteMany({ _id: { $in: createdIds } }).exec()
            );
            for (const doc of docs) {
                if (doc.hlsStorageId) {
                    await attemptCleanup(() => deleteLocalHls(doc.hlsStorageId));
                }
                if (doc.sourceVideoPublicId) {
                    await attemptCleanup(async () => {
                        const { deleteFromCloudinary } =
                            await import("../src/utils/cloudinary.js");
                        await deleteFromCloudinary(
                            doc.sourceVideoPublicId,
                            "video",
                            { accessMode: "authenticated" }
                        );
                    });
                }
            }
        }
        if (user) {
            await attemptCleanup(() =>
                User.deleteOne({ _id: user._id }).exec()
            );
        }
        await attemptCleanup(() => storage.cleanup());
        await attemptCleanup(() => closeVideoQueue());
        if (cleanupErrors.length) {
            throw new AggregateError(
                cleanupErrors,
                "Benchmark resource cleanup failed"
            );
        }
    }
};

const main = async () => {
    await ensureOutputDirectoryIsNew(PROCESSING_DIRECTORY);
    await mkdir(PROCESSING_DIRECTORY, { recursive: true });
    await mkdir(WORK_DIRECTORY, { recursive: true });
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: DATABASE_NAME,
        serverSelectionTimeoutMS: 5_000,
        socketTimeoutMS: 30_000
    });
    const { runFFmpeg } = await import("../src/utils/processRunner.js");
    const { processVideoMedia } =
        await import("../src/services/videoMediaProcessing.service.js");
    const [{ Video }, { User }] = await Promise.all([
        import("../src/models/video.model.js"),
        import("../src/models/user.model.js")
    ]);
    const [videoCount, userCount] = await Promise.all([
        Video.countDocuments(),
        User.countDocuments()
    ]);
    if (videoCount !== 10_000 || userCount !== 100) {
        throw new Error(
            `Expected the preserved 100-user/10000-video dataset, found ` +
            `${userCount}/${videoCount}. Refusing to modify benchmark data.`
        );
    }
    const fixture = await generateFixture(runFFmpeg);
    const storage = createLocalStorage();
    const processor = (video, options) =>
        processVideoMedia(video, { ...options, storage });
    await processSynchronously(fixture, storage, processor);

    let api;
    try {
        api = await startApi();
        await runQueueBenchmarks({ fixture, storage, processor, api });
    } catch (error) {
        process.exitCode = 1;
        console.error(`Queue benchmark failed: ${error.message}`);
        await writeJson("concurrent-processing.json", {
            status: "failed",
            reason: error.message,
            workload: {
                fixture,
                concurrency: WORKER_CONCURRENCY,
                jobCount: BACKGROUND_JOB_COUNT
            }
        });
        await writeJson("worker-recovery.json", {
            status: "failed",
            reason: error.message
        });
        await writeJson("api-during-ffmpeg.json", {
            status: "failed",
            reason: error.message
        });
        await writeJson("async-upload-acceptance.json", {
            status: "failed",
            reason: error.message
        });
        await writeJson("async-completion.json", {
            status: "failed",
            reason: error.message
        });
    } finally {
        const cleanupErrors = [];
        for (const operation of [
            () => stopApi(api),
            () => storage.cleanup(),
            () => mongoose.connection.readyState !== 0
                ? mongoose.disconnect()
                : Promise.resolve()
        ]) {
            try {
                await operation();
            } catch (error) {
                cleanupErrors.push(error);
            }
        }
        if (cleanupErrors.length) {
            throw new AggregateError(
                cleanupErrors,
                "Processing benchmark top-level cleanup failed"
            );
        }
    }

    const manifest = {
        runId: RUN_ID,
        fixture,
        workload: {
            synchronousRepetitions: 3,
            workerConcurrency: WORKER_CONCURRENCY,
            backgroundJobCount: BACKGROUND_JOB_COUNT,
            asyncUploadCount: ASYNC_JOB_COUNT,
            backgroundHttpDurationSeconds: HTTP_DURATION_SECONDS,
            warmupSeconds: WARMUP_SECONDS
        },
        host: hostDetails(),
        limits: [
            "Cloudinary-dependent HTTP upload measurements require credentials.",
            "Worker Redis measurements require reachable QUEUE_REDIS_URL.",
            "Worker recovery injects an attempt failure; it is not a process-kill test."
        ]
    };
    await writeJson("processing-manifest.json", manifest);
    console.log(`Processing benchmark results saved under ${PROCESSING_DIRECTORY}`);
};

try {
    await main();
} catch (error) {
    console.error(`Processing benchmark failed: ${error.message}`);
    process.exitCode = 1;
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
}
