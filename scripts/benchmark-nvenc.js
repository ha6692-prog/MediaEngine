import "dotenv/config";

import autocannon from "autocannon";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
    mkdir,
    readFile,
    rm,
    stat,
    writeFile
} from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const RUN_ID = process.env.NVENC_RUN_ID
    || new Date().toISOString().replace(/[:.]/g, "-");
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(RUN_ID)) {
    throw new TypeError("NVENC_RUN_ID may contain only letters, digits, dot, dash, and underscore");
}
const RUN_DIRECTORY = join(
    process.cwd(),
    "benchmarks",
    "nvenc",
    "results",
    RUN_ID
);
const FIXTURE_DIRECTORY = join(RUN_DIRECTORY, "fixtures");
const OUTPUT_DIRECTORY = join(RUN_DIRECTORY, "outputs");
const REPETITIONS = Number(process.env.NVENC_REPETITIONS || 3);
const CONCURRENCY = Number(process.env.NVENC_CONCURRENCY || 2);
const API_URL = process.env.NVENC_API_URL?.trim();
const API_DURATION_SECONDS = Number(
    process.env.NVENC_API_DURATION_SECONDS || 10
);
const API_ONLY = process.env.NVENC_API_ONLY?.trim().toLowerCase() === "true";
const WORKLOADS = [
    {
        id: "720p-low-motion",
        width: 1280,
        height: 720,
        durationSeconds: 3,
        motion: "static color field",
        source: "color=c=0x203040:size=1280x720:rate=30",
        bitrateKbps: 3_000
    },
    {
        id: "1080p-medium-motion",
        width: 1920,
        height: 1080,
        durationSeconds: 4,
        motion: "testsrc2 moving pattern",
        source: "testsrc2=size=1920x1080:rate=30",
        bitrateKbps: 6_000
    },
    {
        id: "2160p-high-detail",
        width: 3840,
        height: 2160,
        durationSeconds: 2,
        motion: "testsrc2 high-detail pattern",
        source: "testsrc2=size=3840x2160:rate=30",
        bitrateKbps: 16_000
    }
];

for (const [name, value, maximum] of [
    ["NVENC_REPETITIONS", REPETITIONS, 10],
    ["NVENC_CONCURRENCY", CONCURRENCY, 4],
    ["NVENC_API_DURATION_SECONDS", API_DURATION_SECONDS, 120]
]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
        throw new RangeError(`${name} must be from 1 to ${maximum}`);
    }
}

process.env.FFMPEG_OUTPUT_DIR = OUTPUT_DIRECTORY;

const [{ runFFmpeg, runFFprobe }, { selectVideoEncoder }] = await Promise.all([
    import("../src/utils/processRunner.js"),
    import("../src/services/ffmpegEncoder.service.js")
]);

const wait = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

const summarize = (values) => {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const percentile = (fraction) =>
        sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
    return {
        count: values.length,
        average: values.reduce((total, value) => total + value, 0) / values.length,
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
        min: sorted[0],
        max: sorted.at(-1)
    };
};

const cpuTimes = () => os.cpus().map(({ times }) => ({ ...times }));

const cpuUsageBetween = (before, after) => {
    let total = 0;
    let idle = 0;
    for (let index = 0; index < Math.min(before.length, after.length); index += 1) {
        const previous = before[index];
        const current = after[index];
        const deltaTotal = Object.keys(current).reduce(
            (sum, key) => sum + current[key] - previous[key],
            0
        );
        total += deltaTotal;
        idle += current.idle - previous.idle;
    }
    return total > 0 ? (1 - idle / total) * 100 : null;
};

const startResourceSampler = () => {
    const samples = [];
    let previousCpus = cpuTimes();
    const sample = () => {
        const currentCpus = cpuTimes();
        samples.push({
            systemCpuPercent: cpuUsageBetween(previousCpus, currentCpus),
            processRssBytes: process.memoryUsage().rss,
            systemAvailableBytes: os.freemem()
        });
        previousCpus = currentCpus;
    };
    const interval = setInterval(sample, 50);
    interval.unref();

    let gpuOutput = "";
    let gpuProcess;
    try {
        gpuProcess = spawn("nvidia-smi", [
            "--query-gpu=utilization.gpu,utilization.encoder,memory.used",
            "--format=csv,noheader,nounits",
            "-lms", "100"
        ], {
            stdio: ["ignore", "pipe", "ignore"],
            windowsHide: true
        });
        gpuProcess.stdout.on("data", (chunk) => {
            gpuOutput += chunk.toString();
        });
        gpuProcess.on("error", () => {});
    } catch {
        gpuProcess = null;
    }

    return {
        async stop() {
            clearInterval(interval);
            sample();
            if (gpuProcess && gpuProcess.exitCode === null) {
                gpuProcess.kill();
                await Promise.race([
                    new Promise((resolve) => gpuProcess.once("close", resolve)),
                    wait(1_000)
                ]);
            }
            const gpuSamples = gpuOutput
                .split(/\r?\n/)
                .map((line) => /^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*$/.exec(line))
                .filter(Boolean)
                .map((match) => ({
                    utilizationPercent: Number(match[1]),
                    encoderUtilizationPercent: Number(match[2]),
                    memoryUsedMiB: Number(match[3])
                }));
            return {
                systemCpuPercent: summarize(
                    samples.map(({ systemCpuPercent }) => systemCpuPercent)
                        .filter(Number.isFinite)
                ),
                processRssPeakBytes: samples.length
                    ? Math.max(...samples.map(({ processRssBytes }) => processRssBytes))
                    : null,
                systemAvailableBytesMinimum: samples.length
                    ? Math.min(...samples.map(({ systemAvailableBytes }) =>
                        systemAvailableBytes
                    ))
                    : null,
                gpuUtilizationPercent: summarize(
                    gpuSamples.map(({ utilizationPercent }) => utilizationPercent)
                ),
                gpuEncoderUtilizationPercent: summarize(
                    gpuSamples.map(({ encoderUtilizationPercent }) =>
                        encoderUtilizationPercent
                    )
                ),
                gpuMemoryUsedMiBPeak: gpuSamples.length
                    ? Math.max(...gpuSamples.map(({ memoryUsedMiB }) => memoryUsedMiB))
                    : null,
                gpuSamples: gpuSamples.length
            };
        }
    };
};

const writeJson = async (name, value) => {
    await writeFile(
        join(RUN_DIRECTORY, name),
        `${JSON.stringify(value, null, 2)}\n`
    );
};

const hostDetails = async () => {
    let ffmpegVersion = null;
    try {
        const { stdout } = await runFFmpeg(["-version"]);
        ffmpegVersion = stdout.split(/\r?\n/, 1)[0];
    } catch (error) {
        ffmpegVersion = `unavailable: ${error.message}`;
    }

    let gpu = null;
    try {
        const process = spawn("nvidia-smi", [
            "--query-gpu=name,driver_version,memory.total,memory.free",
            "--format=csv,noheader,nounits"
        ], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
        let output = "";
        process.stdout.on("data", (chunk) => {
            output += chunk.toString();
        });
        const exitCode = await new Promise((resolve) => {
            process.once("close", resolve);
            process.once("error", () => resolve(-1));
        });
        if (exitCode === 0) gpu = output.trim();
    } catch {
        gpu = null;
    }
    return {
        platform: process.platform,
        architecture: process.arch,
        osRelease: os.release(),
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        logicalCpus: os.cpus().length,
        totalMemoryBytes: os.totalmem(),
        initialAvailableMemoryBytes: os.freemem(),
        nodeVersion: process.version,
        ffmpegVersion,
        gpu
    };
};

const createFixture = async (workload) => {
    const fixturePath = join(FIXTURE_DIRECTORY, `${workload.id}.mp4`);
    await runFFmpeg([
        "-nostdin",
        "-hide_banner",
        "-v", "error",
        "-f", "lavfi",
        "-i", workload.source,
        "-t", String(workload.durationSeconds),
        "-frames:v", String(workload.durationSeconds * 30),
        "-an",
        "-pix_fmt", "yuv420p",
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "18",
        "-threads", "2",
        "-g", "60",
        "-metadata", "creation_time=2026-01-01T00:00:00Z",
        "-fflags", "+bitexact",
        "-flags:v", "+bitexact",
        "-movflags", "+faststart",
        fixturePath
    ]);
    const [details, fixtureBytes] = await Promise.all([
        stat(fixturePath),
        readFile(fixturePath)
    ]);
    return {
        ...workload,
        fixturePath,
        fixtureBytes: details.size,
        fixtureSha256: createHash("sha256").update(fixtureBytes).digest("hex")
    };
};

const outputArgs = (codec, workload) => {
    const rate = `${workload.bitrateKbps}k`;
    const args = [
        "-nostdin",
        "-hide_banner",
        "-v", "error",
        "-i", workload.fixturePath,
        "-map", "0:v:0",
        "-an",
        "-pix_fmt", "yuv420p"
    ];
    if (codec === "libx264") {
        args.push(
            "-c:v", "libx264",
            "-preset", "medium",
            "-threads", "2",
            "-b:v", rate,
            "-minrate", rate,
            "-maxrate", rate,
            "-bufsize", `${workload.bitrateKbps * 2}k`,
            "-x264-params", "nal-hrd=cbr"
        );
    } else {
        args.push(
            "-c:v", "h264_nvenc",
            "-preset", "p4",
            "-tune", "hq",
            "-rc", "cbr",
            "-b:v", rate,
            "-maxrate", rate,
            "-bufsize", `${workload.bitrateKbps * 2}k`
        );
    }
    args.push(
        "-g", "60",
        "-keyint_min", "60",
        "-sc_threshold", "0",
        "-movflags", "+faststart",
        "-f", "mp4"
    );
    return args;
};

const measureQuality = async (fixturePath, outputPath) => {
    const { stderr } = await runFFmpeg([
        "-nostdin",
        "-hide_banner",
        "-v", "info",
        "-i", fixturePath,
        "-i", outputPath,
        "-lavfi", "[0:v][1:v]ssim=shortest=1",
        "-f", "null",
        "-"
    ]);
    const match = /All:([0-9.]+)/.exec(stderr);
    if (!match) {
        throw new Error("FFmpeg SSIM summary was missing from encoder output");
    }
    return Number(match[1]);
};

const validateOutput = async (outputPath, workload) => {
    const { stdout } = await runFFprobe([
        "-v", "error",
        "-show_format",
        "-show_streams",
        "-of", "json",
        outputPath
    ]);
    const result = JSON.parse(stdout);
    const video = result.streams?.find((stream) =>
        stream.codec_type === "video"
    );
    if (
        video?.codec_name !== "h264"
        || Number(video.width) !== workload.width
        || Number(video.height) !== workload.height
        || !Number.isFinite(Number(result.format?.duration))
    ) {
        throw new Error("Encoded output failed FFprobe H.264/dimension validation");
    }
};

const runEncode = async (workload, codec, repetition, phase) => {
    const outputPath = join(
        OUTPUT_DIRECTORY,
        `${workload.id}-${codec}-${phase}-${repetition}.mp4`
    );
    const sampler = startResourceSampler();
    const startedAt = performance.now();
    try {
        await runFFmpeg(outputArgs(codec, workload).concat(outputPath));
        const elapsedMs = performance.now() - startedAt;
        const resources = await sampler.stop();
        const details = await stat(outputPath);
        await validateOutput(outputPath, workload);
        const quality = await measureQuality(workload.fixturePath, outputPath);
        return {
            status: "measured",
            workload: workload.id,
            codec,
            phase,
            repetition,
            dimensions: `${workload.width}x${workload.height}`,
            durationSeconds: workload.durationSeconds,
            bitrateKbps: workload.bitrateKbps,
            outputBytes: details.size,
            encodingTimeMs: elapsedMs,
            framesPerSecond: workload.durationSeconds * 30 / (elapsedMs / 1_000),
            realTimeFactor: workload.durationSeconds / (elapsedMs / 1_000),
            ssim: quality,
            resources,
            outputPath: outputPath.replace(`${process.cwd()}\\`, "")
        };
    } catch (error) {
        await sampler.stop();
        await rm(outputPath, { force: true });
        return {
            status: "failed",
            workload: workload.id,
            codec,
            phase,
            repetition,
            error: error.message,
            ffmpegStderr: error.stderr?.slice(-2_000) ?? null
        };
    }
};

const runConcurrent = async (workload, codec, repetition) => {
    const startedAt = performance.now();
    const results = await Promise.all(
        Array.from({ length: CONCURRENCY }, (_, index) =>
            runEncode(workload, codec, `${repetition}-${index + 1}`, "concurrent")
        )
    );
    const elapsedMs = performance.now() - startedAt;
    const frames = results
        .filter(({ status }) => status === "measured")
        .reduce((sum, item) => sum + item.durationSeconds * 30, 0);
    return {
        status: results.every(({ status }) => status === "measured")
            ? "measured"
            : "partial",
        codec,
        workload: workload.id,
        concurrency: CONCURRENCY,
        repetition,
        elapsedMs,
        jobsPerMinute: results.filter(({ status }) =>
            status === "measured"
        ).length / (elapsedMs / 60_000),
        aggregateFramesPerSecond: frames / (elapsedMs / 1_000),
        runs: results
    };
};

const runApiLoad = async () => {
    if (!API_URL) {
        return {
            status: "not_run",
            reason: "Set NVENC_API_URL to an already-running MediaEngine API"
        };
    }
    const endpoint = `${API_URL.replace(/\/+$/, "")}/api/v1/videos?page=1&limit=10`;
    try {
        const latencies = [];
        const result = await new Promise((resolve, reject) => {
            const instance = autocannon({
                url: endpoint,
                connections: 10,
                duration: API_DURATION_SECONDS,
                pipelining: 1,
                timeout: 10
            }, (error, value) => error ? reject(error) : resolve(value));
            instance.on("response", (_client, _status, _bytes, responseTime) => {
                latencies.push(responseTime);
            });
            instance.on("error", reject);
        });
        return {
            status: "measured",
            endpoint: "/api/v1/videos?page=1&limit=10",
            connections: 10,
            durationSeconds: API_DURATION_SECONDS,
            requests: result.requests.total,
            requestsPerSecond: result.requests.average,
            latencyMs: summarize(latencies),
            errors: result.errors,
            timeouts: result.timeouts,
            non2xx: Object.entries(result.statusCodeStats ?? {})
                .filter(([status]) => !status.startsWith("2"))
                .reduce((sum, [, record]) => sum + record.count, 0)
        };
    } catch (error) {
        return { status: "failed", error: error.message };
    }
};

const runSustainedEncoding = async (workload, codec) => {
    const startedAt = Date.now();
    const deadline = startedAt + API_DURATION_SECONDS * 1_000;
    const batches = [];
    while (Date.now() < deadline || batches.length === 0) {
        batches.push(
            await runConcurrent(
                workload,
                codec,
                `api-overlap-${batches.length + 1}`
            )
        );
    }
    return {
        codec,
        workload: workload.id,
        concurrency: CONCURRENCY,
        elapsedMs: Date.now() - startedAt,
        batches
    };
};

const run = async () => {
    await mkdir(join(process.cwd(), "benchmarks", "nvenc", "results"), {
        recursive: true
    });
    try {
        await stat(RUN_DIRECTORY);
        throw new Error(
            `NVENC results directory already exists: ${RUN_DIRECTORY}. ` +
            "Use a new NVENC_RUN_ID to preserve historical results."
        );
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    if (os.freemem() < 1_500_000_000) {
        throw new Error("NVENC benchmark requires at least 1.5 GB available RAM");
    }
    await mkdir(FIXTURE_DIRECTORY, { recursive: true });
    await mkdir(OUTPUT_DIRECTORY, { recursive: true });

    const host = await hostDetails();
    const encoderAvailability = await selectVideoEncoder({ mode: "auto" });
    const manifest = {
        status: "running",
        runId: RUN_ID,
        startedAt: new Date().toISOString(),
        host,
        encoderAvailability: {
            selectedCodec: encoderAvailability.codec,
            hardwareAccelerated: encoderAvailability.hardwareAccelerated
        },
        methodology: {
            warmupsPerCodecPerWorkload: 1,
            measuredRepetitionsPerCodecPerWorkload: REPETITIONS,
            concurrency: CONCURRENCY,
            videoRate: 30,
            comparison: "Same deterministic source file, frame count, H.264 output, and CBR bitrate",
            qualityMetric: "FFmpeg SSIM against the identical source file"
        },
        workloads: [],
        concurrentRuns: [],
        apiDuringEncoding: {
            status: "not_run",
            reason: "Set NVENC_API_URL to run HTTP load concurrently with the 1080p encoder workload"
        }
    };
    await writeJson("raw-results.json", manifest);

    if (API_ONLY) {
        if (!API_URL) {
            throw new Error("NVENC_API_ONLY requires NVENC_API_URL");
        }
        manifest.methodology.apiOverlapOnly = true;
        manifest.methodology.warmupsPerCodecPerWorkload = 0;
        manifest.methodology.measuredRepetitionsPerCodecPerWorkload = 0;
        const workload = await createFixture(WORKLOADS[1]);
        const codec = encoderAvailability.hardwareAccelerated
            ? "h264_nvenc"
            : "libx264";
        const [processing, api] = await Promise.all([
            runSustainedEncoding(workload, codec),
            runApiLoad()
        ]);
        manifest.workloads.push({
            ...workload,
            fixturePath: workload.fixturePath.replace(`${process.cwd()}\\`, ""),
            results: []
        });
        manifest.apiDuringEncoding = { status: api.status, processing, api };
        manifest.completedAt = new Date().toISOString();
        manifest.status = api.status === "measured"
            ? "completed"
            : "completed_with_failures";
        await writeJson("raw-results.json", manifest);
        await writeFile(
            join(RUN_DIRECTORY, "report.md"),
            createReport(manifest),
            "utf8"
        );
        console.log(`NVENC API-overlap results: ${RUN_DIRECTORY}`);
        return;
    }

    for (const workloadConfig of WORKLOADS) {
        const workload = await createFixture(workloadConfig);
        const fixtureResults = [];
        for (const codec of ["libx264", "h264_nvenc"]) {
            if (codec === "h264_nvenc" && !encoderAvailability.hardwareAccelerated) {
                fixtureResults.push({
                    status: "unavailable",
                    workload: workload.id,
                    codec,
                    reason: "Functional NVENC probe did not succeed"
                });
                continue;
            }
            const warmup = await runEncode(workload, codec, 0, "warmup");
            fixtureResults.push(warmup);
            if (warmup.status !== "measured") continue;
            await rm(warmup.outputPath, { force: true }).catch(() => {});
            for (let repetition = 1; repetition <= REPETITIONS; repetition += 1) {
                fixtureResults.push(
                    await runEncode(workload, codec, repetition, "single")
                );
            }
        }
        manifest.workloads.push({
            ...workload,
            fixturePath: workload.fixturePath.replace(`${process.cwd()}\\`, ""),
            results: fixtureResults
        });
        await writeJson("raw-results.json", manifest);
        console.log(
            `${workload.id}: ${fixtureResults.filter(({ status }) =>
                status === "measured"
            ).length} encoding runs measured`
        );
    }

    const concurrencyWorkload = manifest.workloads.find(
        ({ id }) => id === "1080p-medium-motion"
    );
    if (concurrencyWorkload) {
        for (let repetition = 1; repetition <= REPETITIONS; repetition += 1) {
            for (const codec of ["libx264", "h264_nvenc"]) {
                if (
                    codec === "h264_nvenc"
                    && !encoderAvailability.hardwareAccelerated
                ) continue;
                manifest.concurrentRuns.push(
                    await runConcurrent(concurrencyWorkload, codec, repetition)
                );
                await writeJson("raw-results.json", manifest);
            }
        }
    }

    if (API_URL) {
        const workload = manifest.workloads.find(
            ({ id }) => id === "1080p-medium-motion"
        );
        const codec = encoderAvailability.hardwareAccelerated
            ? "h264_nvenc"
            : "libx264";
        const encodePromise = runSustainedEncoding(workload, codec);
        const apiPromise = runApiLoad();
        const [processing, api] = await Promise.all([encodePromise, apiPromise]);
        manifest.apiDuringEncoding = {
            status: api.status,
            processing,
            api
        };
    }

    manifest.completedAt = new Date().toISOString();
    manifest.status = manifest.workloads.some(({ results }) =>
        results.some(({ status }) => status === "failed")
    ) || manifest.concurrentRuns.some(({ status }) => status === "partial")
        ? "completed_with_failures"
        : "completed";
    await writeJson("raw-results.json", manifest);
    await writeFile(
        join(RUN_DIRECTORY, "report.md"),
        createReport(manifest),
        "utf8"
    );
    console.log(`NVENC benchmark results: ${RUN_DIRECTORY}`);
};

function createReport(manifest) {
    const rows = [];
    for (const workload of manifest.methodology.apiOverlapOnly
        ? []
        : manifest.workloads) {
        const measuredByCodec = Object.fromEntries(
            ["libx264", "h264_nvenc"].map((codec) => {
                const runs = workload.results.filter((item) =>
                    item.codec === codec
                    && item.phase === "single"
                    && item.status === "measured"
                );
                return [codec, {
                    runs,
                    averageMs: runs.length
                        ? summarize(runs.map(({ encodingTimeMs }) =>
                            encodingTimeMs
                        )).average
                        : null,
                    averageFps: runs.length
                        ? summarize(runs.map(({ framesPerSecond }) =>
                            framesPerSecond
                        )).average
                        : null
                }];
            })
        );
        for (const codec of ["libx264", "h264_nvenc"]) {
            const { runs, averageMs, averageFps } = measuredByCodec[codec];
            if (runs.length === 0) {
                rows.push(`| ${workload.id} | ${codec} | unavailable | - | - | - | - | - |`);
                continue;
            }
            const cpuTime = measuredByCodec.libx264.averageMs;
            const timeChange = codec === "h264_nvenc" && cpuTime
                ? `${((averageMs - cpuTime) / cpuTime * 100).toFixed(1)}%`
                : "baseline";
            const throughputRatio = codec === "h264_nvenc"
                && measuredByCodec.libx264.averageFps
                ? (averageFps / measuredByCodec.libx264.averageFps).toFixed(2)
                : "—";
            const cpuPercent = summarize(runs.flatMap(({ resources }) =>
                resources.systemCpuPercent
                    ? [resources.systemCpuPercent.average]
                    : []
            ));
            const gpuPercent = summarize(runs.flatMap(({ resources }) =>
                resources.gpuUtilizationPercent
                    ? [resources.gpuUtilizationPercent.average]
                    : []
            ));
            const encoderPercent = summarize(runs.flatMap(({ resources }) =>
                resources.gpuEncoderUtilizationPercent
                    ? [resources.gpuEncoderUtilizationPercent.average]
                    : []
            ));
            const rssPeak = Math.max(...runs.map(({ resources }) =>
                resources.processRssPeakBytes
            ));
            const vramPeak = Math.max(...runs.map(({ resources }) =>
                resources.gpuMemoryUsedMiBPeak ?? 0
            ));
            rows.push(
                `| ${workload.id} | ${codec} | ${runs.length} | ` +
                `${averageMs.toFixed(1)} | ` +
                `${averageFps.toFixed(1)} | ` +
                `${summarize(runs.map(({ outputBytes }) => outputBytes)).average.toFixed(0)} | ` +
                `${summarize(runs.map(({ ssim }) => ssim)).average.toFixed(5)} | ` +
                `${timeChange} | ${throughputRatio}${throughputRatio === "—" ? "" : "x"} | ` +
                `${cpuPercent?.average?.toFixed(1) ?? "n/a"}% | ` +
                `${(rssPeak / 1_048_576).toFixed(1)} | ` +
                `${gpuPercent?.average?.toFixed(1) ?? "n/a"}% | ` +
                `${encoderPercent?.average?.toFixed(1) ?? "n/a"}% | ${vramPeak} |`
            );
        }
    }
    const concurrentRows = ["libx264", "h264_nvenc"].map((codec) => {
        const runs = manifest.concurrentRuns.filter((run) =>
            run.codec === codec && run.status === "measured"
        );
        if (runs.length === 0) return `| ${codec} | unavailable | - | - |`;
        return `| ${codec} | ${runs.length} | ` +
            `${summarize(runs.map(({ jobsPerMinute }) => jobsPerMinute)).average.toFixed(2)} | ` +
            `${summarize(runs.map(({ aggregateFramesPerSecond }) =>
                aggregateFramesPerSecond
            )).average.toFixed(1)} |`;
    });
    return [
        "# NVENC vs CPU encoding benchmark",
        "",
        `Run: ${manifest.runId}`,
        `Status: ${manifest.status}`,
        `Hardware: ${manifest.host.gpu ?? "No NVIDIA GPU telemetry"}`,
        `CPU: ${manifest.host.cpuModel} (${manifest.host.logicalCpus} logical CPUs)`,
        `FFmpeg: ${manifest.host.ffmpegVersion ?? "unknown"}`,
        "",
        "## Method",
        "",
        `- Warm-ups per encoder/workload: ${manifest.methodology.warmupsPerCodecPerWorkload}.`,
        `- Measured repetitions: ${manifest.methodology.measuredRepetitionsPerCodecPerWorkload}.`,
        `- CBR output rates: 3 Mbps (720p), 6 Mbps (1080p), and 16 Mbps (2160p); the libx264 run also sets minrate=maxrate and HRD CBR.`,
        "- Inputs are deterministic synthetic fixtures. The 720p fixture is static; 1080p and 2160p use testsrc2 patterns.",
        "- Quality is measured with FFmpeg SSIM against the exact shared fixture. CPU/GPU speed claims require inspecting both SSIM and output size.",
        "- Time change is (GPU time - CPU time) / CPU time; a negative percentage means NVENC encoded faster.",
        "- System CPU, process RSS, available system RAM, and nvidia-smi samples are saved per measured run when available.",
        "",
        "## Single-job measurements",
        "",
        ...(manifest.methodology.apiOverlapOnly
            ? ["Not included in this API-overlap-only run."]
            : [
                "| Workload | Encoder | Samples | Avg encode ms | Avg FPS | Avg output bytes | Avg SSIM | Time change vs CPU | FPS ratio vs CPU | System CPU avg % | Peak process RSS MiB | GPU util avg % | NVENC engine avg % | Peak VRAM MiB |",
                "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
                ...rows
            ]),
        "",
        "## Concurrent processing",
        "",
        ...(manifest.methodology.apiOverlapOnly
            ? [
                `API-overlap encoder concurrency: ${manifest.methodology.concurrency}; sustained batches are recorded in raw-results.json.`
            ]
            : [
                `Concurrency configured: ${manifest.methodology.concurrency}.`,
                "",
                "| Encoder | Repetitions | Avg jobs/min | Avg aggregate FPS |",
                "|---|---:|---:|---:|",
                ...concurrentRows
            ]),
        "",
        "## API responsiveness",
        "",
        `Status: ${manifest.apiDuringEncoding.status}.`,
        manifest.apiDuringEncoding.status === "not_run"
            ? "Set NVENC_API_URL to a running API to measure listing responsiveness during encodes."
            : manifest.apiDuringEncoding.api?.status === "measured"
                ? `Requests/s: ${manifest.apiDuringEncoding.api.requestsPerSecond}; avg latency: ${manifest.apiDuringEncoding.api.latencyMs.average} ms; P50: ${manifest.apiDuringEncoding.api.latencyMs.p50} ms; P95: ${manifest.apiDuringEncoding.api.latencyMs.p95} ms; P99: ${manifest.apiDuringEncoding.api.latencyMs.p99} ms; errors: ${manifest.apiDuringEncoding.api.errors}; timeouts: ${manifest.apiDuringEncoding.api.timeouts}.`
                : `API run did not complete successfully: ${manifest.apiDuringEncoding.api?.error ?? "see raw-results.json"}.`,
        "",
        "## Limitations",
        "",
        "- Synthetic sources do not represent every camera codec, resolution, motion profile, or decode bottleneck.",
        "- Wall time includes process startup and file I/O; no claim of general NVENC superiority follows from a single host.",
        "- GPU utilization sampling is host/driver dependent and may be sparse for short jobs.",
        "- The optional API run targets a pre-existing API and is not an end-to-end BullMQ worker benchmark.",
        "- Raw results and outputs are machine-specific; preserve them rather than comparing across mismatched hardware/configuration.",
        ""
    ].join("\n");
}

try {
    await run();
} catch (error) {
    console.error(`NVENC benchmark failed: ${error.message}`);
    process.exitCode = 1;
}
