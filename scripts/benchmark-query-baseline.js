import "dotenv/config";

import assert from "node:assert/strict";
import mongoose from "mongoose";
import os from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { compoundBeforeCursor } from "../src/utils/cursorPagination.js";

const DB_NAME = process.env.BENCH_DB_NAME
    || "mediaengine_bench_100k_seed_20261224";
const OUTPUT_ROOT = join(process.cwd(), "benchmarks", "baselines");
const WARMUP_ITERATIONS = Number(process.env.BENCH_QUERY_WARMUP || 10);
const REPETITIONS = Number(process.env.BENCH_QUERY_REPETITIONS || 50);
const ROUNDS = Number(process.env.BENCH_QUERY_ROUNDS || 3);
const PAGINATION_PAGES = [1, 100, 1_000, 5_000];
const PAGE_SIZE = 20;

const validateSetting = (name, value, maximum) => {
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }
};

validateSetting("BENCH_QUERY_WARMUP", WARMUP_ITERATIONS, 1_000);
validateSetting("BENCH_QUERY_REPETITIONS", REPETITIONS, 10_000);
validateSetting("BENCH_QUERY_ROUNDS", ROUNDS, 20);
if (
    DB_NAME !== "videotube_benchmark"
    && !/^mediaengine_bench_[a-z0-9_]+$/i.test(DB_NAME)
) {
    throw new Error(
        "BENCH_DB_NAME must identify an isolated benchmark database."
    );
}

const percentile = (values, fraction) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
};

const summarize = (values) => ({
    samples: values.length,
    averageMs: values.reduce((sum, value) => sum + value, 0) / values.length,
    p50Ms: percentile(values, 0.50),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    minMs: Math.min(...values),
    maxMs: Math.max(...values)
});

const systemSnapshot = () => ({
    processRssBytes: process.memoryUsage().rss,
    processHeapUsedBytes: process.memoryUsage().heapUsed,
    systemFreeMemoryBytes: os.freemem(),
    systemTotalMemoryBytes: os.totalmem()
});

const extractExecutionStats = (explain) => {
    if (explain?.executionStats) return explain.executionStats;
    const candidates = [];
    const visit = (value) => {
        if (!value || typeof value !== "object") return;
        if (value.$cursor?.executionStats) {
            candidates.push(value.$cursor.executionStats);
        } else if (value.executionStats) {
            candidates.push(value.executionStats);
        }
        if (Array.isArray(value)) {
            value.forEach(visit);
        } else {
            Object.values(value).forEach(visit);
        }
    };
    visit(explain?.stages);
    return candidates[0] ?? null;
};

const summarizeExplain = (explain) => {
    if (explain?.benchmarkStats) return explain.benchmarkStats;
    const stats = extractExecutionStats(explain);
    const planner = explain?.queryPlanner
        ?? explain?.stages?.find((stage) => stage.$cursor)?.$cursor?.queryPlanner;
    const winningPlan = planner?.winningPlan?.queryPlan
        ?? planner?.winningPlan
        ?? null;
    const findIndexName = (node) => {
        if (!node || typeof node !== "object") return null;
        if (typeof node.indexName === "string") return node.indexName;
        for (const value of Object.values(node)) {
            const indexName = findIndexName(value);
            if (indexName) return indexName;
        }
        return null;
    };
    return {
        executionTimeMillis: stats?.executionTimeMillis ?? null,
        nReturned: stats?.nReturned ?? null,
        totalDocsExamined: stats?.totalDocsExamined ?? null,
        totalKeysExamined: stats?.totalKeysExamined ?? null,
        winningPlan: winningPlan?.stage ?? null,
        indexName: findIndexName(winningPlan)
    };
};

const sumExplainStats = (explains) => {
    const summaries = explains.map(summarizeExplain);
    const sum = (field) => summaries.every(
        (summary) => Number.isFinite(summary[field])
    )
        ? summaries.reduce((total, summary) => total + summary[field], 0)
        : null;
    const indexes = [...new Set(
        summaries.map(({ indexName }) => indexName).filter(Boolean)
    )];
    return {
        executionTimeMillis: sum("executionTimeMillis"),
        nReturned: sum("nReturned"),
        totalDocsExamined: sum("totalDocsExamined"),
        totalKeysExamined: sum("totalKeysExamined"),
        winningPlan: "MULTI_QUERY",
        indexName: indexes.length ? indexes.join("; ") : null
    };
};

const collectIndexSizes = async (database, collectionNames) => {
    const result = {};
    for (const [modelName, collectionName] of Object.entries(collectionNames)) {
        const stats = await database.command({
            collStats: collectionName,
            scale: 1
        });
        result[modelName] = {
            documentCount: stats.count,
            documentBytes: stats.size,
            storageBytes: stats.storageSize,
            totalIndexBytes: stats.totalIndexSize,
            indexSizes: stats.indexSizes
        };
    }
    return result;
};

const measureScenario = async ({
    name,
    execute,
    explain,
    repetitions,
    warmupIterations,
    rounds
}) => {
    const explainStats = summarizeExplain(explain);
    const roundResults = [];
    const allLatenciesMs = [];
    let cpuUserMicros = 0;
    let cpuSystemMicros = 0;
    let observedPeakRssBytes = process.memoryUsage().rss;
    let observedMinimumFreeMemoryBytes = os.freemem();

    for (let round = 1; round <= rounds; round += 1) {
        for (let index = 0; index < warmupIterations; index += 1) {
            await execute();
        }
        const cpuStart = process.cpuUsage();
        const start = performance.now();
        const sampler = setInterval(() => {
            const snapshot = systemSnapshot();
            observedPeakRssBytes = Math.max(
                observedPeakRssBytes,
                snapshot.processRssBytes
            );
            observedMinimumFreeMemoryBytes = Math.min(
                observedMinimumFreeMemoryBytes,
                snapshot.systemFreeMemoryBytes
            );
        }, 100);
        sampler.unref();
        try {
            for (let index = 0; index < repetitions; index += 1) {
                const queryStart = performance.now();
                await execute();
                allLatenciesMs.push(performance.now() - queryStart);
            }
        } finally {
            clearInterval(sampler);
        }
        const elapsedMs = performance.now() - start;
        const cpu = process.cpuUsage(cpuStart);
        cpuUserMicros += cpu.user;
        cpuSystemMicros += cpu.system;
        const stats = summarize(allLatenciesMs.slice(
            (round - 1) * repetitions
        ));
        roundResults.push({
            round,
            elapsedMs,
            operationsPerSecond: repetitions / (elapsedMs / 1_000),
            ...stats
        });
        console.log(
            `${name} round ${round}/${rounds}: ` +
            `p95=${stats.p95Ms.toFixed(2)}ms, ` +
            `ops/s=${roundResults.at(-1).operationsPerSecond.toFixed(1)}`
        );
    }
    const elapsedMs = roundResults.reduce((sum, result) => sum + result.elapsedMs, 0);
    const cpuSeconds = (cpuUserMicros + cpuSystemMicros) / 1_000_000;
    const combined = summarize(allLatenciesMs);
    return {
        name,
        warmupIterationsPerRound: warmupIterations,
        repetitionsPerRound: repetitions,
        rounds,
        measuredOperations: allLatenciesMs.length,
        latency: combined,
        throughputOperationsPerSecond: allLatenciesMs.length / (elapsedMs / 1_000),
        cpu: {
            userSeconds: cpuUserMicros / 1_000_000,
            systemSeconds: cpuSystemMicros / 1_000_000,
            percentOfOneCore: cpuSeconds / (elapsedMs / 1_000) * 100
        },
        memory: {
            observedPeakProcessRssBytes: observedPeakRssBytes,
            observedMinimumFreeSystemMemoryBytes: observedMinimumFreeMemoryBytes
        },
        explain: explainStats,
        rounds: roundResults
    };
};

const main = async () => {
    const runId = new Date().toISOString().replace(/[:.]/g, "-");
    const outputDirectory = join(OUTPUT_ROOT, `${runId}-${DB_NAME}`);
    await mkdir(OUTPUT_ROOT, { recursive: true });
    await mkdir(outputDirectory);
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: DB_NAME,
        autoIndex: false,
        autoCreate: false,
        serverSelectionTimeoutMS: 5_000,
        socketTimeoutMS: 30_000,
        waitQueueTimeoutMS: 5_000
    });
    if (mongoose.connection.name !== DB_NAME) {
        throw new Error("Connected to an unexpected database; refusing to benchmark.");
    }

    const [
        { User },
        { Video },
        { Comment },
        { Like },
        { Subscription },
        { WatchHistory }
    ] = await Promise.all([
        import("../src/models/user.model.js"),
        import("../src/models/video.model.js"),
        import("../src/models/comment.model.js"),
        import("../src/models/like.model.js"),
        import("../src/models/subscription.model.js"),
        import("../src/models/watch-history.model.js")
    ]);
    const models = { User, Video, Comment, Like, Subscription, WatchHistory };
    const database = mongoose.connection.db;
    const [userCount, videoCount] = await Promise.all([
        User.countDocuments(),
        Video.countDocuments()
    ]);
    if (videoCount < 1 || userCount < 1) {
        throw new Error(
            `Expected a non-empty user and video dataset in ${DB_NAME}; ` +
            `found ${userCount} users and ${videoCount} videos.`
        );
    }
    const sampleVideo = await Video.findOne({ isPublished: true })
        .sort({ createdAt: -1, _id: -1 })
        .select("_id createdAt owner")
        .lean()
        .exec();
    if (!sampleVideo) throw new Error("The dataset has no published video.");
    const publishedVideoCount = await Video.countDocuments({ isPublished: true });
    const owners = await Video.aggregate([
        { $match: { isPublished: true } },
        { $group: { _id: "$owner", videoCount: { $sum: 1 } } },
        { $sort: { videoCount: -1, _id: 1 } },
        { $limit: 1 }
    ]).exec();
    if (!owners[0]) throw new Error("Could not select a creator for aggregation.");
    const creatorId = owners[0]._id;

    const listing = () => Video.find({ isPublished: true })
        .select("_id title owner createdAt views")
        .sort({ createdAt: -1, _id: -1 })
        .limit(PAGE_SIZE)
        .lean()
        .exec();
    const detail = () => Video.findOne({
        _id: sampleVideo._id,
        isPublished: true
    }).lean().exec();
    const searchFilter = {
        isPublished: true,
        $or: [
            { title: { $regex: "travel", $options: "i" } },
            { description: { $regex: "travel", $options: "i" } }
        ]
    };
    const search = () => Video.find(searchFilter)
        .select("_id title owner createdAt")
        .sort({ createdAt: -1, _id: -1 })
        .limit(PAGE_SIZE)
        .lean()
        .exec();
    const aggregatePipeline = [
        { $match: { owner: creatorId } },
        {
            $facet: {
                videos: [
                    { $sort: { createdAt: -1, _id: -1 } },
                    { $limit: PAGE_SIZE },
                    {
                        $lookup: {
                            from: Comment.collection.name,
                            let: { videoId: "$_id" },
                            pipeline: [
                                { $match: { $expr: { $eq: ["$video", "$$videoId"] } } },
                                { $count: "count" }
                            ],
                            as: "commentCounts"
                        }
                    },
                    {
                        $lookup: {
                            from: Like.collection.name,
                            let: { videoId: "$_id" },
                            pipeline: [
                                {
                                    $match: {
                                        video: { $type: "objectId" },
                                        $expr: { $eq: ["$video", "$$videoId"] }
                                    }
                                },
                                { $count: "count" }
                            ],
                            as: "likeCounts"
                        }
                    },
                    {
                        $project: {
                            _id: 1,
                            title: 1,
                            views: 1,
                            comments: { $ifNull: [{ $first: "$commentCounts.count" }, 0] },
                            likes: { $ifNull: [{ $first: "$likeCounts.count" }, 0] }
                        }
                    }
                ],
                metadata: [{ $count: "totalVideos" }]
            }
        }
    ];
    const aggregate = () => Video.aggregate(aggregatePipeline).exec();
    const { getCreatorVideoPage } = await import(
        "../src/services/dashboardAggregation.service.js"
    );
    const optimizedAggregate = async () => {
        const dashboard = await getCreatorVideoPage({
            creatorId,
            skip: 0,
            limit: PAGE_SIZE
        });
        return [{
            videos: dashboard.videos.map((video) => ({
                _id: video._id,
                title: video.title,
                views: video.views,
                comments: video.commentCount,
                likes: video.likeCount
            })),
            metadata: [{ totalVideos: dashboard.totalVideos }]
        }];
    };
    const selectedCreatorVideos = await Video.find({ owner: creatorId })
        .sort({ createdAt: -1, _id: -1 })
        .limit(PAGE_SIZE)
        .select("_id")
        .lean()
        .exec();
    const selectedVideoIds = selectedCreatorVideos.map(({ _id }) => _id);
    const optimizedAggregateExplains = [
        await Video.find({ owner: creatorId })
            .sort({ createdAt: -1, _id: -1 })
            .limit(PAGE_SIZE)
            .select(
                "_id title description thumbnail videoFile duration views " +
                "isPublished createdAt updatedAt"
            )
            .explain("executionStats"),
        await Video.aggregate([
            { $match: { owner: creatorId } },
            { $count: "totalVideos" }
        ]).explain("executionStats"),
        await Like.aggregate([
            {
                $match: {
                    video: { $in: selectedVideoIds, $type: "objectId" }
                }
            },
            { $group: { _id: "$video", count: { $sum: 1 } } }
        ]).explain("executionStats"),
        await Comment.aggregate([
            { $match: { video: { $in: selectedVideoIds } } },
            { $group: { _id: "$video", count: { $sum: 1 } } }
        ]).explain("executionStats")
    ];
    const optimizedAggregateExplain = {
        benchmarkStats: sumExplainStats(optimizedAggregateExplains)
    };
    const originalAggregateResult = await aggregate();
    const optimizedAggregateResult = await optimizedAggregate();
    assert.deepEqual(
        optimizedAggregateResult,
        originalAggregateResult,
        "Optimized creator-video dashboard results differ from the original pipeline."
    );

    const paginationWorkloads = [];
    const paginationScenarios = [];
    for (const page of PAGINATION_PAGES) {
        const pageSize = page === 5_000 ? 10 : PAGE_SIZE;
        const offset = (page - 1) * pageSize;
        const availableRecords = publishedVideoCount - offset;
        const workload = {
            page,
            pageSize,
            availableRecords,
            status: availableRecords >= pageSize ? "measured" : "insufficient-records"
        };
        paginationWorkloads.push(workload);
        if (workload.status !== "measured") continue;

        const offsetQuery = () => Video.find({ isPublished: true })
            .select("_id title owner createdAt")
            .sort({ createdAt: -1, _id: -1 })
            .skip(offset)
            .limit(pageSize)
            .lean()
            .exec();
        const anchor = offset > 0
            ? await Video.find({ isPublished: true })
                .sort({ createdAt: -1, _id: -1 })
                .skip(offset - 1)
                .limit(1)
                .select("_id createdAt")
                .lean()
                .exec()
                .then((rows) => rows[0])
            : null;
        if (offset > 0 && !anchor) {
            throw new Error(`Could not resolve cursor anchor for page ${page}.`);
        }
        const cursorFilter = anchor
            ? {
                isPublished: true,
                $and: [compoundBeforeCursor(anchor)]
            }
            : { isPublished: true };
        const cursorQuery = () => Video.find(cursorFilter)
            .select("_id title owner createdAt")
            .sort({ createdAt: -1, _id: -1 })
            .limit(pageSize)
            .lean()
            .exec();

        const [offsetRows, cursorRows] = await Promise.all([
            offsetQuery(),
            cursorQuery()
        ]);
        assert.deepEqual(
            cursorRows.map(({ _id }) => String(_id)),
            offsetRows.map(({ _id }) => String(_id)),
            `Offset and cursor results differ at page ${page}.`
        );
        const [offsetExplain, cursorExplain] = await Promise.all([
            Video.find({ isPublished: true })
                .select("_id title owner createdAt")
                .sort({ createdAt: -1, _id: -1 })
                .skip(offset)
                .limit(pageSize)
                .explain("executionStats"),
            Video.find(cursorFilter)
                .select("_id title owner createdAt")
                .sort({ createdAt: -1, _id: -1 })
                .limit(pageSize)
                .explain("executionStats")
        ]);
        paginationScenarios.push(
            {
                name: `video-offset-pagination-page-${page}`,
                execute: offsetQuery,
                explain: offsetExplain
            },
            {
                name: `video-cursor-pagination-page-${page}`,
                execute: cursorQuery,
                explain: cursorExplain
            }
        );
    }

    const scenarios = [
        {
            name: "video-listing",
            execute: listing,
            explain: await Video.find({ isPublished: true })
                .select("_id title owner createdAt views")
                .sort({ createdAt: -1, _id: -1 })
                .limit(PAGE_SIZE)
                .explain("executionStats")
        },
        {
            name: "video-detail",
            execute: detail,
            explain: await Video.findOne({ _id: sampleVideo._id, isPublished: true })
                .explain("executionStats")
        },
        {
            name: "video-search-regex",
            execute: search,
            explain: await Video.find(searchFilter)
                .select("_id title owner createdAt")
                .sort({ createdAt: -1, _id: -1 })
                .limit(PAGE_SIZE)
                .explain("executionStats")
        },
        {
            name: "creator-videos-engagement-aggregation",
            execute: aggregate,
            explain: await Video.aggregate(aggregatePipeline)
                .explain("executionStats")
        },
        {
            name: "creator-videos-engagement-aggregation-optimized",
            execute: optimizedAggregate,
            explain: optimizedAggregateExplain
        },
        ...paginationScenarios
    ];

    const indexSizes = await collectIndexSizes(database, {
        users: User.collection.name,
        videos: Video.collection.name,
        comments: Comment.collection.name,
        likes: Like.collection.name,
        subscriptions: Subscription.collection.name,
        watchHistory: WatchHistory.collection.name
    });
    const baseline = {
        status: "measured",
        runId,
        database: DB_NAME,
        datasetCounts: {
            users: userCount,
            videos: videoCount,
            comments: await Comment.countDocuments(),
            likes: await Like.countDocuments(),
            subscriptions: await Subscription.countDocuments(),
            watchHistory: await WatchHistory.countDocuments()
        },
        workload: {
            warmupIterationsPerRound: WARMUP_ITERATIONS,
            measuredRepetitionsPerRound: REPETITIONS,
            rounds: ROUNDS,
            pageSize: PAGE_SIZE,
            paginationPages: paginationWorkloads,
            searchTerm: "travel",
            aggregationCreatorVideoCount: owners[0].videoCount
        },
        host: {
            platform: process.platform,
            architecture: process.arch,
            release: os.release(),
            cpuModel: os.cpus()[0]?.model ?? "unknown",
            logicalCpus: os.cpus().length,
            totalMemoryBytes: os.totalmem(),
            initialResources: systemSnapshot(),
            nodeVersion: process.version,
            mongoServerVersion: (await database.admin().command({ buildInfo: 1 })).version
        },
        indexes: indexSizes,
        scenarios: []
    };
    for (const scenario of scenarios) {
        baseline.scenarios.push(await measureScenario({
            ...scenario,
            repetitions: REPETITIONS,
            warmupIterations: WARMUP_ITERATIONS,
            rounds: ROUNDS
        }));
    }
    baseline.finalResources = systemSnapshot();
    baseline.completedAt = new Date().toISOString();
    const rawPath = join(outputDirectory, "query-baseline.json");
    await writeFile(rawPath, `${JSON.stringify(baseline, null, 2)}\n`, {
        flag: "wx"
    });
    const markdown = [
        "# MongoDB query baseline",
        "",
        `Run: ${runId}`,
        `Database: \`${DB_NAME}\``,
        `MongoDB: ${baseline.host.mongoServerVersion}`,
        `Host: ${baseline.host.cpuModel}; ${baseline.host.logicalCpus} logical CPUs; ` +
            `${(baseline.host.totalMemoryBytes / 1024 ** 3).toFixed(1)} GiB RAM; ${baseline.host.platform} ${baseline.host.release}`,
        "",
        `Workload: ${WARMUP_ITERATIONS} warm-ups and ${REPETITIONS} measurements per round; ` +
            `${ROUNDS} rounds; page size ${PAGE_SIZE}; page 5,000 uses size 10 ` +
            "when the dataset has enough published records.",
        "",
        `Pagination page availability: ${paginationWorkloads.map(
            ({ page, pageSize, status, availableRecords }) =>
                `${page} (limit ${pageSize}): ${status}, remaining=${availableRecords}`
        ).join("; ")}.`,
        "",
        "## Query measurements",
        "",
        "| Query | Samples | Avg ms | P50 ms | P95 ms | P99 ms | ops/s | CPU % one core | Peak RSS MiB | Docs examined | Keys examined | Plan | Index |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|",
        ...baseline.scenarios.map((scenario) =>
            `| ${scenario.name} | ${scenario.measuredOperations} | ` +
            `${scenario.latency.averageMs.toFixed(2)} | ${scenario.latency.p50Ms.toFixed(2)} | ` +
            `${scenario.latency.p95Ms.toFixed(2)} | ${scenario.latency.p99Ms.toFixed(2)} | ` +
            `${scenario.throughputOperationsPerSecond.toFixed(2)} | ` +
            `${scenario.cpu.percentOfOneCore.toFixed(2)} | ` +
            `${(scenario.memory.observedPeakProcessRssBytes / 1024 ** 2).toFixed(2)} | ` +
            `${scenario.explain.totalDocsExamined ?? "n/a"} | ` +
            `${scenario.explain.totalKeysExamined ?? "n/a"} | ` +
            `${scenario.explain.winningPlan ?? "n/a"} | ${scenario.explain.indexName ?? "n/a"} |`
        ),
        "",
        "## Collection and index sizes",
        "",
        "| Collection | Documents | Document bytes | Storage bytes | Index bytes | Index sizes |",
        "|---|---:|---:|---:|---:|---|",
        ...Object.entries(indexSizes).map(([name, stats]) =>
            `| ${name} | ${stats.documentCount} | ${stats.documentBytes} | ` +
            `${stats.storageBytes} | ${stats.totalIndexBytes} | ` +
            `${Object.entries(stats.indexSizes).map(([index, bytes]) => `${index}: ${bytes}`).join("; ")} |`
        ),
        "",
        "## Interpretation limits",
        "",
        "- This is a read-only baseline on the indexes already present in the generated dataset. No optimization was applied.",
        "- Query execution statistics come from MongoDB `explain(\"executionStats\")`; P50/P95/P99 and throughput are application-side measured query samples.",
        "- CPU and peak RSS are for the Node.js benchmark process, not the MongoDB server process. System available memory is captured for context.",
        "- The regex search is the implemented substring-style title/description query; results do not imply indexed full-text search.",
        "- This run does not demonstrate million-record, million-request, ten-million-request, horizontal-scaling, or cloud performance."
    ].join("\n");
    await writeFile(join(outputDirectory, "report.md"), `${markdown}\n`, {
        flag: "wx"
    });
    console.log(`Baseline report: ${join(outputDirectory, "report.md")}`);
    console.log(`Raw result: ${rawPath}`);
};

try {
    await main();
} catch (error) {
    console.error(`MongoDB baseline benchmark failed: ${error.stack || error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
}
