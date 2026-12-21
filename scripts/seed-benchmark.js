import "dotenv/config";

import bcrypt from "bcrypt";
import { faker } from "@faker-js/faker";
import mongoose from "mongoose";
import { performance } from "node:perf_hooks";

import { DB_NAME } from "../src/constants.js";
import { User } from "../src/models/user.model.js";
import { Video } from "../src/models/video.model.js";

const BENCHMARK_DB_NAME = "videotube_benchmark";
const FAKER_SEED = 20261220;
const USER_COUNT = 100;
const VIDEO_COUNT = 10_000;
const VIDEO_BATCH_SIZE = 1_000;
const BENCHMARK_PASSWORD = "benchmark-only-password";
const DATE_RANGE_START = new Date("2025-12-20T00:00:00.000Z");
const DATE_RANGE_END = new Date("2026-12-19T23:59:59.999Z");
const OBJECT_ID_TIMESTAMP = Math.floor(DATE_RANGE_END.getTime() / 1_000)
    .toString(16)
    .padStart(8, "0");

const createBenchmarkId = (collectionMarker, index) =>
    new mongoose.Types.ObjectId(
        `${OBJECT_ID_TIMESTAMP}${collectionMarker}${index.toString(16).padStart(15, "0")}`
    );

const createTimestamp = () =>
    faker.date.between({
        from: DATE_RANGE_START,
        to: DATE_RANGE_END
    });

const createUserRecords = async () => {
    const password = await bcrypt.hash(BENCHMARK_PASSWORD, 12);

    return Array.from({ length: USER_COUNT }, (_, index) => {
        const userNumber = index + 1;
        const id = createBenchmarkId("a", userNumber);
        const createdAt = createTimestamp();

        return {
            _id: id,
            username: `benchmark_user_${String(userNumber).padStart(3, "0")}`,
            email: `benchmark.user.${userNumber}@example.test`,
            fullName: faker.person.fullName(),
            avatar: `https://example.test/benchmark/avatars/${id}.png`,
            coverImage: `https://example.test/benchmark/covers/${id}.jpg`,
            password,
            createdAt,
            updatedAt: createdAt
        };
    });
};

const createVideoRecord = (index, userIds) => {
    const videoNumber = index + 1;
    const id = createBenchmarkId("b", videoNumber);
    const createdAt = createTimestamp();
    const updatedAt = faker.date.between({
        from: createdAt,
        to: DATE_RANGE_END
    });
    const rawTitle = faker.lorem.words({ min: 3, max: 8 });

    return {
        _id: id,
        videoFile: `https://example.test/benchmark/videos/${id}.mp4`,
        thumbnail: `https://example.test/benchmark/thumbnails/${id}.jpg`,
        title: `${rawTitle[0].toUpperCase()}${rawTitle.slice(1)}`,
        description: faker.lorem.sentences({ min: 3, max: 7 }),
        duration: faker.number.int({ min: 30, max: 5_400 }),
        views: faker.number.int({ min: 0, max: 5_000_000 }),
        isPublished: true,
        owner: userIds[faker.number.int({ min: 0, max: userIds.length - 1 })],
        createdAt,
        updatedAt
    };
};

const main = async () => {
    if (!process.env.MONGODB_URI?.trim()) {
        throw new Error("MONGODB_URI must be configured before seeding");
    }
    if (BENCHMARK_DB_NAME === DB_NAME) {
        throw new Error("Benchmark database must be separate from the application database");
    }

    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: BENCHMARK_DB_NAME
    });

    if (mongoose.connection.name !== BENCHMARK_DB_NAME) {
        throw new Error(
            `Connected to unexpected database "${mongoose.connection.name}"; refusing to seed`
        );
    }

    const database = mongoose.connection.db;
    if (!database) {
        throw new Error("MongoDB connection is missing its database handle");
    }

    const [existingUsers, existingVideos] = await Promise.all([
        database.collection(User.collection.collectionName).countDocuments(),
        database.collection(Video.collection.collectionName).countDocuments()
    ]);

    if (existingUsers > 0 || existingVideos > 0) {
        throw new Error(
            `Refusing to seed non-empty ${BENCHMARK_DB_NAME} ` +
            `(users: ${existingUsers}, videos: ${existingVideos}). ` +
            "No records were deleted."
        );
    }

    faker.seed(FAKER_SEED);
    const users = await createUserRecords();
    await Promise.all([User.init(), Video.init()]);

    // insertMany validates records but does not run the User save hook.
    await User.insertMany(users, { ordered: true });
    console.log(`Inserted ${USER_COUNT}/${USER_COUNT} benchmark users`);

    const userIds = users.map(({ _id }) => _id);
    for (let offset = 0; offset < VIDEO_COUNT; offset += VIDEO_BATCH_SIZE) {
        const batch = Array.from(
            { length: Math.min(VIDEO_BATCH_SIZE, VIDEO_COUNT - offset) },
            (_, index) => createVideoRecord(offset + index, userIds)
        );

        await Video.insertMany(batch, { ordered: true });
        console.log(
            `Inserted ${Math.min(offset + batch.length, VIDEO_COUNT)}/${VIDEO_COUNT} benchmark videos`
        );
    }
};

const startedAt = performance.now();
let benchmarkDatabaseVerified = false;

try {
    await main();
    benchmarkDatabaseVerified = mongoose.connection.name === BENCHMARK_DB_NAME;
} catch (error) {
    console.error("Benchmark seeding failed:", error.message);
    process.exitCode = 1;
} finally {
    if (
        mongoose.connection.readyState === 1
        && mongoose.connection.name === BENCHMARK_DB_NAME
    ) {
        benchmarkDatabaseVerified = true;
    }

    if (benchmarkDatabaseVerified) {
        try {
            const [users, videos] = await Promise.all([
                User.countDocuments(),
                Video.countDocuments()
            ]);
            console.log(
                `Final counts in ${BENCHMARK_DB_NAME}: ${users} users, ${videos} videos`
            );
        } catch (error) {
            console.error("Unable to read final benchmark counts:", error.message);
            process.exitCode = 1;
        }
    }

    if (mongoose.connection.readyState !== 0) {
        try {
            await mongoose.disconnect();
        } catch (error) {
            console.error("Failed to close MongoDB connection:", error.message);
            process.exitCode = 1;
        }
    }

    console.log(`Total execution time: ${((performance.now() - startedAt) / 1_000).toFixed(2)}s`);
}
