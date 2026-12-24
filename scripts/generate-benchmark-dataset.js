import "dotenv/config";

import bcrypt from "bcrypt";
import { faker } from "@faker-js/faker";
import mongoose from "mongoose";
import os from "node:os";
import { mkdir, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const PROFILE_COUNTS = Object.freeze({
    "10k": {
        users: 100,
        videos: 10_000,
        comments: 50_000,
        likes: 100_000,
        subscriptions: 2_000,
        watchHistory: 30_000
    },
    "100k": {
        users: 1_000,
        videos: 100_000,
        comments: 500_000,
        likes: 1_200_000,
        subscriptions: 20_000,
        watchHistory: 300_000
    },
    "1m": {
        users: 10_000,
        videos: 1_000_000,
        comments: 5_000_000,
        likes: 12_000_000,
        subscriptions: 200_000,
        watchHistory: 3_000_000
    }
});

const collectTemporaryGarbage = () => {
    if (typeof globalThis.gc === "function") globalThis.gc();
};

const RECORD_BYTES_ESTIMATE = Object.freeze({
    users: 2_000,
    videos: 1_000,
    comments: 2_000,
    likes: 2_500,
    subscriptions: 1_000,
    watchHistory: 1_500
});
const MIN_FREE_DISK_BYTES = 20 * 1024 ** 3;
const DEFAULT_MIN_FREE_MEMORY_BYTES = 1 * 1024 ** 3;
const DEFAULT_MEMORY_HEADROOM_BYTES = 256 * 1024 ** 2;
const DEFAULT_BATCH_SIZE = 500;
const MAX_BATCH_SIZE = 5_000;
const DATE_START = new Date("2024-01-01T00:00:00.000Z").getTime();
const DATE_END = new Date("2026-12-01T00:00:00.000Z").getTime();
const ID_TIMESTAMP = Math.floor(DATE_END / 1_000)
    .toString(16)
    .padStart(8, "0");
const PASSWORD_FOR_BENCHMARK_ACCOUNTS = "benchmark-only-not-for-auth";
const SEARCH_TERMS = ["travel", "music", "gaming", "education", "food"];
const COMMENT_TEMPLATES = [
    "Useful details and a clear explanation.",
    "I enjoyed this video and learned something new.",
    "The examples make this topic easier to follow.",
    "Good pacing and helpful information."
];

const parseArgs = (args) => {
    const values = {};
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (!argument.startsWith("--")) {
            throw new Error(`Unexpected argument: ${argument}`);
        }
        const separator = argument.indexOf("=");
        if (separator > 2) {
            values[argument.slice(2, separator)] = argument.slice(separator + 1);
        } else {
            const key = argument.slice(2);
            if (
                key === "dry-run"
                || key === "list-profiles"
                || key === "resume"
                || key === "validate-only"
            ) {
                values[key] = "true";
            } else {
                index += 1;
                if (!args[index] || args[index].startsWith("--")) {
                    throw new Error(`Missing value for --${key}`);
                }
                values[key] = args[index];
            }
        }
    }
    return values;
};

const integerValue = (
    value,
    fallback,
    name,
    { minimum = 1, maximum = 100_000_000 } = {}
) => {
    const result = value === undefined ? fallback : Number(value);
    if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
        throw new RangeError(
            `${name} must be an integer from ${minimum} to ${maximum}`
        );
    }
    return result;
};

const datasetId = (marker, index) =>
    new mongoose.Types.ObjectId(
        `${ID_TIMESTAMP}${marker}${index.toString(16).padStart(15, "0")}`
    );

const randomUnit = () => faker.number.float({ min: 0, max: 1 });

const randomDate = () =>
    new Date(DATE_START + Math.floor(randomUnit() * (DATE_END - DATE_START)));

const resourceSnapshot = () => ({
    rssBytes: process.memoryUsage().rss,
    heapUsedBytes: process.memoryUsage().heapUsed,
    freeSystemMemoryBytes: os.freemem(),
    totalSystemMemoryBytes: os.totalmem()
});

const estimateStorageBytes = (counts) =>
    Object.entries(counts).reduce(
        (total, [collection, count]) =>
            total + count * RECORD_BYTES_ESTIMATE[collection],
        0
    ) * 3;

const assertResources = async ({
    estimatedStorageBytes,
    minimumFreeMemoryBytes,
    memoryHeadroomBytes,
    maximumRssBytes
}) => {
    const disk = await statfs(process.cwd());
    const freeDiskBytes = disk.bavail * disk.bsize;
    if (freeDiskBytes < Math.max(MIN_FREE_DISK_BYTES, estimatedStorageBytes)) {
        throw new Error(
            `Insufficient disk space: ${freeDiskBytes} bytes free; ` +
            `${Math.max(MIN_FREE_DISK_BYTES, estimatedStorageBytes)} bytes required by the conservative estimate.`
        );
    }
    const resources = resourceSnapshot();
    if (resources.freeSystemMemoryBytes < minimumFreeMemoryBytes) {
        throw new Error(
            `Insufficient free memory: ${resources.freeSystemMemoryBytes} bytes available; ` +
            `${minimumFreeMemoryBytes} bytes required.`
        );
    }
    if (
        resources.freeSystemMemoryBytes
        < minimumFreeMemoryBytes + memoryHeadroomBytes
    ) {
        throw new Error(
            `Insufficient free memory headroom: ${resources.freeSystemMemoryBytes} bytes available; ` +
            `${minimumFreeMemoryBytes + memoryHeadroomBytes} bytes required ` +
            `(${minimumFreeMemoryBytes} byte safety floor plus ` +
            `${memoryHeadroomBytes} byte batch reserve).`
        );
    }
    if (resources.rssBytes > maximumRssBytes) {
        throw new Error(
            `Generator RSS ${resources.rssBytes} exceeds configured limit ${maximumRssBytes}.`
        );
    }
    return { ...resources, freeDiskBytes };
};

const insertInBatches = async ({
    model,
    collectionName,
    count,
    batchSize,
    createRecord,
    resourceLimits,
    insertedCounts,
    progressState,
    resumeCount = 0
}) => {
    for (let offset = 0; offset < resumeCount; offset += batchSize) {
        if (offset > 0 && offset % (batchSize * 40) === 0) {
            collectTemporaryGarbage();
        }
        await assertResources(resourceLimits);
        const replayCount = Math.min(batchSize, resumeCount - offset);
        for (let index = 0; index < replayCount; index += 1) {
            createRecord(offset + index);
        }
    }

    for (let offset = resumeCount; offset < count; offset += batchSize) {
        const batchCount = Math.min(batchSize, count - offset);
        await assertResources(resourceLimits);
        const records = Array.from(
            { length: batchCount },
            (_, index) => createRecord(offset + index)
        );
        await model.insertMany(records, { ordered: true });
        insertedCounts[collectionName] += records.length;
        progressState.batches += 1;
        const now = performance.now();
        if (
            progressState.batches % 10 === 0
            || offset + batchCount === count
            || now - progressState.lastLogAt >= 5_000
        ) {
            const resources = resourceSnapshot();
            console.log(
                `Inserted ${collectionName} ${insertedCounts[collectionName]}/${count}; ` +
                `batch=${batchSize}; rssMiB=${(resources.rssBytes / 1024 ** 2).toFixed(0)}; ` +
                `freeMemoryMiB=${(resources.freeSystemMemoryBytes / 1024 ** 2).toFixed(0)}`
            );
            progressState.lastLogAt = now;
        }
        if (progressState.batches % 40 === 0) {
            collectTemporaryGarbage();
        }
    }
};

const main = async () => {
    const args = parseArgs(process.argv.slice(2));
    if (args["list-profiles"] === "true") {
        console.log(JSON.stringify(PROFILE_COUNTS, null, 2));
        return;
    }
    const profile = args.profile || "100k";
    if (!Object.hasOwn(PROFILE_COUNTS, profile)) {
        throw new Error(`Unknown profile "${profile}"; use 10k, 100k, or 1m.`);
    }
    const seed = integerValue(
        args.seed,
        20261224,
        "--seed",
        { maximum: 2_147_483_647 }
    );
    const counts = { ...PROFILE_COUNTS[profile] };
    for (const name of Object.keys(counts)) {
        if (args[name] !== undefined) {
            counts[name] = integerValue(
                args[name],
                counts[name],
                `--${name}`,
                { minimum: name === "users" || name === "videos" ? 1 : 0 }
            );
        }
    }
    const batchSize = integerValue(
        args["batch-size"],
        DEFAULT_BATCH_SIZE,
        "--batch-size",
        { maximum: MAX_BATCH_SIZE }
    );
    const dbName = args.db
        || `mediaengine_bench_${profile}_seed_${seed}`;
    const resume = args.resume === "true";
    const validateOnly = args["validate-only"] === "true";
    if (validateOnly && !resume) {
        throw new Error("--validate-only requires --resume.");
    }
    if (!/^mediaengine_bench_[a-z0-9_]+$/i.test(dbName)) {
        throw new Error(
            "--db must use the isolated mediaengine_bench_ database prefix."
        );
    }
    if (!process.env.MONGODB_URI?.trim()) {
        throw new Error("MONGODB_URI must be configured before generating data.");
    }
    if (
        counts.subscriptions > counts.users * (counts.users - 1)
        || counts.likes > counts.users * Math.floor(counts.videos * 0.85)
        || counts.watchHistory > counts.users * Math.floor(counts.videos * 0.85)
    ) {
        throw new RangeError(
            "Requested relationship counts exceed unique user/video or user/channel capacity."
        );
    }

    const estimatedStorageBytes = estimateStorageBytes(counts);
    const minimumFreeMemoryBytes = integerValue(
        process.env.BENCH_MIN_FREE_MEMORY_MB,
        DEFAULT_MIN_FREE_MEMORY_BYTES / 1024 ** 2,
        "BENCH_MIN_FREE_MEMORY_MB",
        { maximum: 1_048_576 }
    ) * 1024 ** 2;
    const maximumRssBytes = integerValue(
        process.env.BENCH_MAX_RSS_MB,
        2_048,
        "BENCH_MAX_RSS_MB",
        { maximum: 1_048_576 }
    ) * 1024 ** 2;
    const resourceLimits = {
        estimatedStorageBytes,
        minimumFreeMemoryBytes,
        memoryHeadroomBytes: DEFAULT_MEMORY_HEADROOM_BYTES,
        maximumRssBytes
    };
    const initialResources = await assertResources(resourceLimits);
    const freeDiskBytes = initialResources.freeDiskBytes;
    const configuration = {
        profile,
        seed,
        database: dbName,
        counts,
        batchSize,
        resumeRequested: resume,
        estimatedStorageBytes,
        estimateIncludesSafetyFactor: 3,
        minimumFreeMemoryBytes,
        memoryHeadroomBytes: DEFAULT_MEMORY_HEADROOM_BYTES,
        requiredFreeMemoryWithHeadroomBytes:
            minimumFreeMemoryBytes + DEFAULT_MEMORY_HEADROOM_BYTES,
        maximumRssBytes,
        initialFreeDiskBytes: freeDiskBytes,
        initialResources
    };
    if (args["dry-run"] === "true") {
        console.log(JSON.stringify({ status: "dry-run", ...configuration }, null, 2));
        return;
    }

    await mongoose.connect(process.env.MONGODB_URI, {
        dbName,
        serverSelectionTimeoutMS: 5_000,
        socketTimeoutMS: 30_000,
        waitQueueTimeoutMS: 5_000
    });
    if (mongoose.connection.name !== dbName) {
        throw new Error("Connected to an unexpected database; refusing to write.");
    }
    const database = mongoose.connection.db;
    const existingCollections = await database
        .listCollections({}, { nameOnly: true })
        .toArray();
    if (existingCollections.length > 0 && !resume) {
        throw new Error(
            `Refusing to write to non-empty database "${dbName}". ` +
            "No collections or records were deleted."
        );
    }
    const collectionDefinitions = [
        ["users", "a", counts.users],
        ["videos", "b", counts.videos],
        ["comments", "c", counts.comments],
        ["likes", "d", counts.likes],
        ["subscriptions", "e", counts.subscriptions],
        ["watchhistories", "f", counts.watchHistory]
    ];
    const expectedCollectionNames = new Set(
        collectionDefinitions.map(([name]) => name)
    );
    if (existingCollections.some(({ name }) => !expectedCollectionNames.has(name))) {
        throw new Error(
            `Refusing to resume "${dbName}" because it contains unexpected collections.`
        );
    }
    const existingCounts = {};
    for (const [collectionName, marker, targetCount] of collectionDefinitions) {
        const collection = database.collection(collectionName);
        const count = existingCollections.some(({ name }) => name === collectionName)
            ? await collection.countDocuments()
            : 0;
        if (count > targetCount) {
            throw new Error(
                `Refusing to resume: ${collectionName} has ${count} records, ` +
                `more than the requested ${targetCount}.`
            );
        }
        if (count > 0) {
            const firstId = datasetId(marker, 1);
            const lastId = datasetId(marker, count);
            const [belowRange, inRange, aboveRange] = await Promise.all([
                collection.countDocuments({ _id: { $lt: firstId } }),
                collection.countDocuments({
                    _id: { $gte: firstId, $lte: lastId }
                }),
                collection.countDocuments({ _id: { $gt: lastId } })
            ]);
            if (
                belowRange !== 0
                || inRange !== count
                || aboveRange !== 0
            ) {
                throw new Error(
                    `Refusing to resume: ${collectionName} is not a contiguous ` +
                    `prefix of the seeded dataset.`
                );
            }
        }
        existingCounts[collectionName] = count;
    }
    if (resume && existingCounts.users > 0) {
        const users = database.collection("users");
        const firstUser = await users.findOne(
            { _id: datasetId("a", 1) },
            { projection: { username: 1 } }
        );
        const lastUser = await users.findOne(
            { _id: datasetId("a", existingCounts.users) },
            { projection: { username: 1 } }
        );
        if (
            firstUser?.username !== `bench_${seed}_000001`
            || lastUser?.username
                !== `bench_${seed}_${String(existingCounts.users).padStart(6, "0")}`
        ) {
            throw new Error(
                "Refusing to resume: existing user records do not match the requested seed."
            );
        }
    }
    let incompleteCollectionFound = false;
    for (const [collectionName, , targetCount] of collectionDefinitions) {
        const count = existingCounts[collectionName];
        if (incompleteCollectionFound && count > 0) {
            throw new Error(
                `Refusing to resume: ${collectionName} contains records after ` +
                "an earlier collection was incomplete."
            );
        }
        if (count < targetCount) incompleteCollectionFound = true;
    }
    if (existingCollections.length > 0 && !resume) {
        throw new Error(
            `Refusing to write to non-empty database "${dbName}". ` +
            "Pass --resume only for a verified contiguous generated prefix."
        );
    }
    if (validateOnly) {
        console.log(JSON.stringify({
            status: "resume-prefix-valid",
            database: dbName,
            profile,
            seed,
            existingCounts
        }, null, 2));
        return;
    }

    faker.seed(seed);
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
    const models = { users: User, videos: Video, comments: Comment, likes: Like,
        subscriptions: Subscription, watchHistory: WatchHistory };
    const insertedCounts = {
        users: existingCounts.users,
        videos: existingCounts.videos,
        comments: existingCounts.comments,
        likes: existingCounts.likes,
        subscriptions: existingCounts.subscriptions,
        watchHistory: existingCounts.watchhistories
    };
    const progressState = { batches: 0, lastLogAt: performance.now() };
    const startedAt = new Date().toISOString();
    const start = performance.now();
    await Promise.all(Object.values(models).map((model) => model.init()));

    const userIds = Array.from(
        { length: counts.users },
        (_, index) => datasetId("a", index + 1)
    );
    const passwordHash = await bcrypt.hash(PASSWORD_FOR_BENCHMARK_ACCOUNTS, 10);
    await insertInBatches({
        model: User,
        collectionName: "users",
        count: counts.users,
        batchSize,
        resourceLimits,
        insertedCounts,
        progressState,
        resumeCount: existingCounts.users,
        createRecord: (index) => {
            const userId = userIds[index];
            const createdAt = randomDate();
            return {
                _id: userId,
                username: `bench_${seed}_${String(index + 1).padStart(6, "0")}`,
                email: `bench.${seed}.${index + 1}@example.test`,
                fullName: faker.person.fullName(),
                avatar: `https://example.test/benchmark/avatar/${userId}.png`,
                coverImage: `https://example.test/benchmark/cover/${userId}.jpg`,
                password: passwordHash,
                createdAt,
                updatedAt: createdAt
            };
        }
    });

    const publishedVideoIndices = [];
    const topCreatorCount = Math.max(1, Math.ceil(counts.users * 0.05));
    const videoCategories = SEARCH_TERMS;
    await insertInBatches({
        model: Video,
        collectionName: "videos",
        count: counts.videos,
        batchSize,
        resourceLimits,
        insertedCounts,
        progressState,
        resumeCount: existingCounts.videos,
        createRecord: (index) => {
            const createdAt = randomDate();
            const isPublished = index === 0 || randomUnit() >= 0.15;
            if (isPublished) publishedVideoIndices.push(index);
            const viral = index < Math.ceil(counts.videos * 0.01);
            const idle = !isPublished || randomUnit() < 0.2;
            const views = !isPublished || idle
                ? 0
                : viral
                    ? faker.number.int({ min: 100_000, max: 10_000_000 })
                    : Math.floor(randomUnit() ** 4 * 100_000);
            const ownerIndex = randomUnit() < 0.70
                ? faker.number.int({ min: 0, max: topCreatorCount - 1 })
                : faker.number.int({ min: 0, max: counts.users - 1 });
            const topic = videoCategories[index % videoCategories.length];
            const title = `${topic} ${faker.lorem.words({ min: 2, max: 4 })} ${index + 1}`;
            return {
                _id: datasetId("b", index + 1),
                videoFile: `https://example.test/benchmark/video/${datasetId("b", index + 1)}.mp4`,
                thumbnail: `https://example.test/benchmark/thumbnail/${datasetId("b", index + 1)}.jpg`,
                title,
                description: `${topic} ${faker.lorem.sentence()} ${faker.lorem.sentence()}`,
                duration: faker.number.int({ min: 30, max: 5_400 }),
                views,
                isPublished,
                owner: userIds[ownerIndex],
                createdAt,
                updatedAt: createdAt
            };
        }
    });

    const publishedVideoIdAt = (index) =>
        datasetId("b", publishedVideoIndices[index] + 1);
    const choosePopularVideoIndex = () => Math.min(
        publishedVideoIndices.length - 1,
        Math.floor(randomUnit() ** 2.2 * publishedVideoIndices.length)
    );
    const videoEngagementCounts = new Uint32Array(publishedVideoIndices.length);
    await insertInBatches({
        model: Comment,
        collectionName: "comments",
        count: counts.comments,
        batchSize,
        resourceLimits,
        insertedCounts,
        progressState,
        resumeCount: existingCounts.comments,
        createRecord: (index) => {
            const videoIndex = choosePopularVideoIndex();
            const createdAt = randomDate();
            return {
                _id: datasetId("c", index + 1),
                content: `${COMMENT_TEMPLATES[index % COMMENT_TEMPLATES.length]} ${index + 1}`,
                video: publishedVideoIdAt(videoIndex),
                owner: userIds[faker.number.int({ min: 0, max: counts.users - 1 })],
                createdAt,
                updatedAt: createdAt
            };
        }
    });

    await insertInBatches({
        model: Like,
        collectionName: "likes",
        count: counts.likes,
        batchSize,
        resourceLimits,
        insertedCounts,
        progressState,
        resumeCount: existingCounts.likes,
        createRecord: (index) => {
            let videoIndex = choosePopularVideoIndex();
            while (
                videoEngagementCounts[videoIndex] >= counts.users
            ) {
                videoIndex = choosePopularVideoIndex();
            }
            const engagementCount = videoEngagementCounts[videoIndex];
            videoEngagementCounts[videoIndex] += 1;
            const createdAt = randomDate();
            return {
                _id: datasetId("d", index + 1),
                video: publishedVideoIdAt(videoIndex),
                likedBy: userIds[(videoIndex + engagementCount) % counts.users],
                createdAt,
                updatedAt: createdAt
            };
        }
    });

    await insertInBatches({
        model: Subscription,
        collectionName: "subscriptions",
        count: counts.subscriptions,
        batchSize,
        resourceLimits,
        insertedCounts,
        progressState,
        resumeCount: existingCounts.subscriptions,
        createRecord: (index) => {
            const subscriberIndex = index % counts.users;
            const channelIndex =
                (subscriberIndex + 1 + Math.floor(index / counts.users))
                % counts.users;
            const createdAt = randomDate();
            return {
                _id: datasetId("e", index + 1),
                subscriber: userIds[subscriberIndex],
                channel: userIds[channelIndex],
                createdAt,
                updatedAt: createdAt
            };
        }
    });

    const historyCounts = new Uint32Array(publishedVideoIndices.length);
    await insertInBatches({
        model: WatchHistory,
        collectionName: "watchHistory",
        count: counts.watchHistory,
        batchSize,
        resourceLimits,
        insertedCounts,
        progressState,
        resumeCount: existingCounts.watchhistories,
        createRecord: (index) => {
            let videoIndex = choosePopularVideoIndex();
            while (historyCounts[videoIndex] >= counts.users) {
                videoIndex = choosePopularVideoIndex();
            }
            const userOffset = historyCounts[videoIndex];
            historyCounts[videoIndex] += 1;
            const createdAt = randomDate();
            return {
                _id: datasetId("f", index + 1),
                user: userIds[(videoIndex * 37 + userOffset) % counts.users],
                video: publishedVideoIdAt(videoIndex),
                progress: faker.number.float({ min: 0, max: 1_800 }),
                lastWatchedAt: createdAt,
                createdAt,
                updatedAt: createdAt
            };
        }
    });

    const collectionNames = Object.fromEntries(
        Object.entries(models).map(([name, model]) => [name, model.collection.name])
    );
    const collectionStats = {};
    for (const [name, collectionName] of Object.entries(collectionNames)) {
        const stats = await database.command({ collStats: collectionName, scale: 1 });
        collectionStats[name] = {
            count: stats.count,
            sizeBytes: stats.size,
            storageSizeBytes: stats.storageSize,
            indexSizeBytes: stats.totalIndexSize,
            indexSizes: stats.indexSizes
        };
    }
    const manifest = {
        status: "completed",
        startedAt,
        completedAt: new Date().toISOString(),
        elapsedSeconds: (performance.now() - start) / 1_000,
        ...configuration,
        resumeFromCounts: existingCounts,
        actualCounts: insertedCounts,
        publishedVideos: publishedVideoIndices.length,
        collectionStats,
        finalResources: resourceSnapshot(),
        notes: [
            "All generated accounts use the same synthetic-only password hash and must never be used outside benchmark environments.",
            "The 100k profile uses a seeded creator, popularity, inactivity, comment, like, and watch-history distribution.",
            "The generator never drops collections or deletes existing records."
        ]
    };
    const manifestDirectory = join(process.cwd(), "benchmarks", "datasets");
    await mkdir(manifestDirectory, { recursive: true });
    const manifestPath = join(manifestDirectory, `${dbName}.json`);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
        flag: "wx"
    });
    console.log(
        `Dataset complete: ${dbName}; videos=${insertedCounts.videos}; ` +
        `elapsed=${manifest.elapsedSeconds.toFixed(1)}s; manifest=${manifestPath}`
    );
};

try {
    await main();
} catch (error) {
    console.error(`Benchmark dataset generation failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
}
