import "dotenv/config";

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const runId = process.env.BENCH_RUN_ID;
const resultsRoot = join(process.cwd(), "benchmarks", "results");
const historicalRoot = join(process.cwd(), "benchmarks", "redis-10k");
const historicalConnections = [10, 50, 100];

const readJson = async (path) => JSON.parse(
    (await readFile(path, "utf8")).replace(/^\uFEFF/, "")
);

const format = (value, digits = 2) =>
    Number.isFinite(value) ? value.toFixed(digits) : "not recorded";

const percentChange = (before, after) =>
    before > 0 && Number.isFinite(after)
        ? ((after - before) / before) * 100
        : null;

const historicalRows = [];
const currentResumeStatements = [];
for (const connections of historicalConnections) {
    try {
        const [before, after] = await Promise.all([
            readJson(join(
                historicalRoot,
                `before-redis-c${connections}.json`
            )),
            readJson(join(
                historicalRoot,
                `after-redis-c${connections}.json`
            ))
        ]);
        historicalRows.push({
            connections,
            before,
            after,
            throughputRatio:
                after.requests.average / before.requests.average,
            throughputImprovementPercent: percentChange(
                before.requests.average,
                after.requests.average
            ),
            latencyImprovementPercent:
                percentChange(
                    before.latency.average,
                    after.latency.average
                ) * -1
        });
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        historicalRows.push({ connections, error: error.message });
    }
}

let selectedRun = runId;
if (!selectedRun) {
    try {
        const entries = await readdir(resultsRoot, { withFileTypes: true });
        selectedRun = entries
            .filter((entry) => entry.isDirectory())
            .map(({ name }) => name)
            .sort()
            .at(-1);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        selectedRun = undefined;
    }
}

const reportLines = [
    "# Stage 26 performance benchmark report",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Historical 10,000-video feed comparison",
    "",
    "These preserved Autocannon captures are legacy single runs from `benchmarks/redis-10k/`. They are not Stage 26 repeated runs. Their original host details and P95 were not captured; no values are inferred.",
    "",
    "| Connections | Cache | Avg latency (ms) | P50 (ms) | P99 (ms) | Avg req/s | Errors | Error rate | Timeouts | Timeout rate |",
    "|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|"
];

for (const row of historicalRows) {
    if (row.error) {
        reportLines.push(
            `| ${row.connections} | missing | not recorded | not recorded | not recorded | not recorded | not recorded | not recorded |`
        );
        continue;
    }
    for (const [label, raw] of [
        ["off", row.before],
        ["on", row.after]
    ]) {
        reportLines.push(
            `| ${row.connections} | ${label} | ` +
            `${format(raw.latency.average)} | ${format(raw.latency.p50)} | ` +
            `${format(raw.latency.p99)} | ${format(raw.requests.average)} | ` +
            `${raw.errors ?? "not recorded"} | ` +
            `${Number.isFinite(raw.errors) && Number.isFinite(raw.requests?.total)
                ? format(raw.errors / raw.requests.total * 100)
                : "not recorded"}${Number.isFinite(raw.errors)
                    && Number.isFinite(raw.requests?.total) ? "%" : ""} | ` +
            `${raw.timeouts ?? "not recorded"} | ` +
            `${Number.isFinite(raw.timeouts) && Number.isFinite(raw.requests?.total)
                ? format(raw.timeouts / raw.requests.total * 100)
                : "not recorded"}${Number.isFinite(raw.timeouts)
                    && Number.isFinite(raw.requests?.total) ? "%" : ""} |`
        );
    }
}

reportLines.push(
    "",
    "### Historical calculated comparison",
    "",
    "| Connections | Throughput ratio (on/off) | Throughput change | Avg-latency reduction |",
    "|---:|---:|---:|---:|"
);
for (const row of historicalRows) {
    if (row.error) continue;
    reportLines.push(
        `| ${row.connections} | ${format(row.throughputRatio, 3)}x | ` +
        `${format(row.throughputImprovementPercent)}% | ` +
        `${format(row.latencyImprovementPercent)}% |`
    );
}

if (selectedRun) {
    const runDirectory = join(resultsRoot, selectedRun);
    reportLines.push(
        "",
        `## Reproducible run: \`${selectedRun}\``,
        "",
        `Raw measurements: [run directory](./).`
    );
    let manifest;
    try {
        manifest = await readJson(join(runDirectory, "manifest.json"));
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        manifest = null;
    }
    if (manifest) {
        reportLines.push(
            "",
            `- Dataset: ${manifest.workload?.dataset?.users ?? "not verified"} users / ${manifest.workload?.dataset?.videos ?? "not verified"} videos in \`${manifest.workload?.dataset?.database ?? "unknown"}\`.`,
            `- HTTP workload: ${manifest.workload?.connections?.join(", ") ?? "not recorded"} connections; ${manifest.workload?.warmupSeconds ?? "not recorded"}s warm-up; ${manifest.workload?.durationSeconds ?? "not recorded"}s measured; ${manifest.workload?.repetitions ?? "not recorded"} repetitions.`,
            `- Host: ${manifest.host?.platform ?? "not recorded"} ${manifest.host?.osRelease ?? ""}; ${manifest.host?.cpuModel ?? "not recorded"}; ${manifest.host?.logicalCpus ?? "not recorded"} logical CPUs; ${manifest.host?.totalMemoryBytes ?? "not recorded"} bytes RAM; Node ${manifest.host?.nodeVersion ?? "not recorded"}.`
        );
    }

    try {
        const httpFiles = await readdir(join(runDirectory, "http"));
        const httpRuns = [];
        for (const file of httpFiles.filter((name) => name.endsWith(".json"))) {
            httpRuns.push(await readJson(join(runDirectory, "http", file)));
        }
        const scenarioNames = [...new Set(httpRuns.map(({ scenario }) => scenario))];
        if (scenarioNames.length) {
            reportLines.push(
                "",
                "### Measured HTTP scenarios",
                "",
                "| Scenario | Conn. | Runs | Avg latency ms | P50 ms | P95 ms | P99 ms | Avg req/s | Errors | Error rate % | Timeouts | Timeout rate % | CPU % one core | Peak RSS MiB | Cache hit ratio |",
                "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|"
            );
            for (const scenario of scenarioNames) {
                for (const connections of [10, 50, 100]) {
                    const allRuns = httpRuns.filter(
                        (item) =>
                            item.scenario === scenario
                            && item.connections === connections
                    );
                    const selected = allRuns.filter(
                        (item) => item.status === "measured" && item.measured
                    );
                    if (!selected.length) {
                        if (allRuns.length) {
                            reportLines.push(
                                `| ${scenario} (skipped) | ${connections} | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |`
                            );
                        }
                        continue;
                    }
                    const mean = (selector) => {
                        const values = selected.map(selector)
                            .filter(Number.isFinite);
                        return values.length
                            ? values.reduce((sum, value) => sum + value, 0)
                                / values.length
                            : null;
                    };
                    reportLines.push(
                        `| ${scenario} | ${connections} | ${selected.length} | ` +
                        `${format(mean((item) => item.measured.averageLatencyMs))} | ` +
                        `${format(mean((item) => item.measured.p50LatencyMs))} | ` +
                        `${format(mean((item) => item.measured.p95LatencyMs))} | ` +
                        `${format(mean((item) => item.measured.p99LatencyMs))} | ` +
                        `${format(mean((item) => item.measured.requestsPerSecond))} | ` +
                        `${selected.reduce((sum, item) => sum + item.measured.errors, 0)} | ` +
                        `${format(mean((item) =>
                            item.measured.errorRatePercent
                            ?? (item.measured.requests > 0
                                ? item.measured.errors
                                    / item.measured.requests * 100
                                : null)
                        ))} | ` +
                        `${selected.reduce((sum, item) => sum + item.measured.timeouts, 0)} | ` +
                        `${format(mean((item) =>
                            item.measured.timeoutRatePercent
                            ?? (item.measured.requests > 0
                                ? item.measured.timeouts
                                    / item.measured.requests * 100
                                : null)
                        ))} | ` +
                        `${format(mean((item) =>
                            item.measured.resources?.cpuPercentOfOneCore
                        ))} | ` +
                        `${format(mean((item) =>
                            Number.isFinite(
                                item.measured.resources?.peakResidentBytes
                            )
                                ? item.measured.resources.peakResidentBytes
                                    / (1024 * 1024)
                                : null
                        ))} | ` +
                        `${format(mean((item) =>
                            Number.isFinite(item.measured.cacheHitRatio)
                                ? item.measured.cacheHitRatio * 100
                                : null
                        ))}${selected.some((item) =>
                            Number.isFinite(item.measured.cacheHitRatio)
                        ) ? "%" : ""} |`
                    );
                }
            }
        }
        const freshPairs = [
            ["redis-disabled-listing", "redis-enabled-listing"],
            ["redis-disabled-detail", "redis-enabled-detail"]
        ];
        reportLines.push(
            "",
            "### Fresh Redis comparisons",
            "",
            "Percentage changes use matched connection levels and the mean of repeated runs. A missing side is reported as unavailable, not estimated.",
            "",
            "| Endpoint | Conn. | Redis off avg req/s | Redis on avg req/s | Throughput ratio | Avg-latency change |",
            "|---|---:|---:|---:|---:|---:|"
        );
        for (const [offName, onName] of freshPairs) {
            for (const connections of [10, 50, 100]) {
                const meanFor = (name, field) => {
                    const values = httpRuns.filter((item) =>
                        item.scenario === name
                        && item.connections === connections
                        && item.status === "measured"
                        && item.measured
                    ).map((item) => item.measured[field])
                        .filter(Number.isFinite);
                    return values.length
                        ? values.reduce((sum, value) => sum + value, 0)
                            / values.length
                        : null;
                };
                const offRps = meanFor(offName, "requestsPerSecond");
                const onRps = meanFor(onName, "requestsPerSecond");
                const offLatency = meanFor(offName, "averageLatencyMs");
                const onLatency = meanFor(onName, "averageLatencyMs");
                reportLines.push(
                    `| ${offName.replace("redis-disabled-", "")} | ${connections} | ` +
                    `${format(offRps)} | ${format(onRps)} | ` +
                    `${offRps > 0 && Number.isFinite(onRps)
                        ? `${format(onRps / offRps, 3)}x`
                        : "not measured"} | ` +
                    `${offLatency && onLatency
                        ? `${format(percentChange(offLatency, onLatency))}%`
                        : "not measured"} |`
                );
            }
        }
        const skippedHttp = [
            ...new Map(httpRuns
                .filter((item) => item.status === "skipped")
                .map((item) => [
                    `${item.scenario}:${item.connections}:${item.reason}`,
                    item
                ])).values()
        ];
        if (skippedHttp.length) {
            reportLines.push(
                "",
                "### Skipped HTTP measurements",
                "",
                ...skippedHttp.map((item) =>
                    `- ${item.scenario} at ${item.connections} connections: ${item.reason}`
                )
            );
        }
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        reportLines.push("", "No HTTP raw result files were found for this run.");
    }

    for (const relativePath of [
        "database/index-optimization.json",
        "processing/synchronous-processing.json",
        "processing/concurrent-processing.json",
        "processing/api-during-ffmpeg.json",
        "processing/async-upload-acceptance.json",
        "processing/async-completion.json",
        "processing/worker-recovery.json"
    ]) {
        try {
            const raw = await readJson(join(runDirectory, relativePath));
            reportLines.push(
                "",
                `### ${relativePath}`,
                "",
                `Status: **${raw.status ?? "not recorded"}**.`
            );
            if (raw.reason) reportLines.push(`Reason: ${raw.reason}`);
            if (relativePath.includes("index-optimization") && raw.after) {
                const p95ReductionPercent = raw.before?.p95Ms > 0
                    ? (raw.before.p95Ms - raw.after.p95Ms)
                        / raw.before.p95Ms * 100
                    : null;
                reportLines.push(
                    `Natural scan avg/P50/P95/P99: ${format(raw.before?.averageMs)}/${format(raw.before?.p50Ms)}/${format(raw.before?.p95Ms)}/${format(raw.before?.p99Ms)}ms; ` +
                    `indexed avg/P50/P95/P99: ${format(raw.after?.averageMs)}/${format(raw.after?.p50Ms)}/${format(raw.after?.p95Ms)}/${format(raw.after?.p99Ms)}ms; ` +
                    `P95 reduction: ${format(p95ReductionPercent)}%; ` +
                    `documents examined: ${raw.before?.docsExamined ?? "not recorded"} → ${raw.after?.docsExamined ?? "not recorded"}.`
                );
                if (raw.status === "measured") {
                    currentResumeStatements.push(
                        `Measured MongoDB natural-scan vs named-index queries over 30 repeated reads of the 10k-video dataset: P95 ${format(raw.before?.p95Ms)}ms → ${format(raw.after?.p95Ms)}ms (${format(p95ReductionPercent)}% lower), with examined documents ${raw.before?.docsExamined} → ${raw.after?.docsExamined}.`
                    );
                }
            }
            if (relativePath.includes("synchronous-processing")) {
                reportLines.push(
                    `Direct processing avg/P50/P95/P99: ${format(raw.synchronousProcessingMs?.average)}/${format(raw.synchronousProcessingMs?.p50)}/${format(raw.synchronousProcessingMs?.p95)}/${format(raw.synchronousProcessingMs?.p99)}ms.`
                );
                if (raw.status === "measured") {
                    currentResumeStatements.push(
                        `Measured direct FFmpeg processing of the deterministic 640x360 two-second fixture at ${format(raw.synchronousProcessingMs?.average)}ms average across ${raw.synchronousProcessingMs?.count} runs.`
                    );
                }
            }
            if (relativePath.includes("async-upload-acceptance")) {
                if (raw.acceptanceLatencyMs) {
                    reportLines.push(
                        `HTTP acceptance latency: avg ${format(raw.acceptanceLatencyMs.average)}ms; P95 ${format(raw.acceptanceLatencyMs.p95)}ms across ${raw.acceptedRequests?.length ?? 0} accepted uploads.`
                    );
                }
            }
            if (raw.metrics?.jobsCompletedPerMinute !== undefined) {
                const endToEndMetrics =
                    raw.metrics.endToEndCompletionMs
                    ?? raw.metrics.endToEndFromAcceptanceMs;
                reportLines.push(
                    `Completed jobs/min: ${format(raw.metrics.jobsCompletedPerMinute)}; queue wait P95: ${format(raw.metrics.queueWaitMs?.p95)}ms; processing P95: ${format(raw.metrics.processingDurationMs?.p95)}ms; end-to-end P95: ${format(endToEndMetrics?.p95)}ms.`
                );
            }
            if (
                relativePath.includes("concurrent-processing")
                || relativePath.includes("api-during-ffmpeg")
            ) {
                const apiLoad = raw.apiResponsivenessWhileJobsActive
                    ?? raw.measurements;
                const apiLoadStatus =
                    relativePath.includes("api-during-ffmpeg")
                        ? raw.status
                        : apiLoad?.status ?? raw.status;
                const activeJobs =
                    raw.activeJobsAtLoadStart
                    ?? raw.workload?.activeJobsWhenApiLoadStarted;
                if (Number.isFinite(activeJobs)) {
                    reportLines.push(
                        `Active worker jobs when API load began: ${activeJobs}.`
                    );
                }
                if (apiLoad?.http) {
                    const durationSeconds =
                        apiLoad.workload?.durationSeconds;
                    const cpuParts = [
                        apiLoad.apiProcess?.cpuUserSeconds,
                        apiLoad.apiProcess?.cpuSystemSeconds
                    ];
                    const apiCpuSeconds = cpuParts.every(Number.isFinite)
                        ? cpuParts[0] + cpuParts[1]
                        : null;
                    const apiCpuPercent = Number.isFinite(apiCpuSeconds)
                        && Number.isFinite(durationSeconds)
                        && durationSeconds > 0
                        ? apiCpuSeconds / durationSeconds * 100
                        : null;
                    reportLines.push(
                        `API load (${apiLoadStatus}): ${apiLoad.http.requestsPerSecond ?? "not recorded"} req/s; ` +
                        `avg/P50/P95/P99 latency ${format(apiLoad.http.averageLatencyMs)}/${format(apiLoad.http.p50LatencyMs)}/${format(apiLoad.http.p95LatencyMs)}/${format(apiLoad.http.p99LatencyMs)}ms; ` +
                        `errors ${apiLoad.http.errors ?? "not recorded"}; timeouts ${apiLoad.http.timeouts ?? "not recorded"}; ` +
                        `API CPU ${format(apiCpuPercent)}% of one core; ` +
                        `observed RSS ${Number.isFinite(apiLoad.apiProcess?.observedPeakBytes)
                            ? `${format(apiLoad.apiProcess.observedPeakBytes / (1024 * 1024))} MiB`
                            : "not recorded"}.`
                    );
                } else if (apiLoad?.status === "no-worker-overlap") {
                    reportLines.push(
                        `API load was measured without confirmed active-worker overlap: ${apiLoad.limitation ?? raw.reason ?? "worker overlap was not observed"}.`
                    );
                }
            }
            if (raw.attemptsMade !== undefined) {
                reportLines.push(
                    `Attempts: ${raw.attemptsMade}; recovered: ${raw.completed}; recovery time: ${format(raw.recoveryTimeMs)}ms.`
                );
            }
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
            reportLines.push(
                "",
                `### ${relativePath}`,
                "",
                "Status: not run."
            );
        }
    }
} else {
    reportLines.push(
        "",
        "## Reproducible run",
        "",
        "No Stage 26 run directory exists yet. The historical comparison above is derived only from preserved raw captures."
    );
}

reportLines.push(
    "",
    "## Resume-ready, evidence-backed statements",
    "",
    ...historicalRows
        .filter((row) => !row.error)
        .map((row) =>
            `- Measured the existing 10k-video listing benchmark at ${format(row.after.requests.average)} req/s with Redis caching at ${row.connections} connections (${format(row.throughputRatio, 2)}x the preserved uncached run); legacy single-run result, not a new Stage 26 measurement.`
        ),
    ...currentResumeStatements.map((statement) => `- ${statement}`),
    "",
    "## Limitations",
    "",
    "- Legacy captures are one run per connection level, lack hardware metadata, and do not contain P95 values; use them as historical evidence, not a controlled statistical comparison.",
    "- A skipped scenario has no measured value. Cloudinary, Redis, worker, and host availability determine which new tests can execute.",
    "- HTTP latency P95/P99 in new runs are computed from individual Autocannon response events; multi-run summaries are means of the per-run values.",
    "- Processing timings depend on the synthetic fixture, FFmpeg version/settings, worker concurrency, and media storage adapter documented in each raw file.",
    ""
);

const outputPath = selectedRun
    ? join(resultsRoot, selectedRun, "comparison-report.md")
    : join(process.cwd(), "benchmarks", "stage26-comparison.md");
await writeFile(outputPath, `${reportLines.join("\n").trimEnd()}\n`);
console.log(`Benchmark comparison report written to ${outputPath}`);
