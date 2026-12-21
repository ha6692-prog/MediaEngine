import "dotenv/config";

import assert from "node:assert/strict";
import mongoose from "mongoose";

const BENCHMARK_DB_NAME = "videotube_benchmark";

const main = async () => {
    process.env.MONGODB_DB_NAME = BENCHMARK_DB_NAME;
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: BENCHMARK_DB_NAME
    });
    assert.equal(mongoose.connection.name, BENCHMARK_DB_NAME);

    const database = mongoose.connection.db;
    const videos = database.collection("videos");
    const users = database.collection("users");
    const [videoCount, userCount] = await Promise.all([
        videos.countDocuments(),
        users.countDocuments()
    ]);
    assert.equal(videoCount, 10_000);
    assert.equal(userCount, 100);

    const modelModules = await Promise.all([
        import("../src/models/video.model.js"),
        import("../src/models/comment.model.js"),
        import("../src/models/subscription.model.js"),
        import("../src/models/like.model.js"),
        import("../src/models/watch-history.model.js")
    ]);
    await Promise.all(modelModules.map(({ default: model } = {}) =>
        Promise.resolve()
    ));

    await Promise.all([
        mongoose.model("Video").syncIndexes(),
        mongoose.model("Comment").syncIndexes(),
        mongoose.model("Subscription").syncIndexes(),
        mongoose.model("Like").syncIndexes(),
        mongoose.model("WatchHistory").syncIndexes()
    ]);

    const explain = async (name, collection, filter, sort, limit = 10) => {
        const result = await collection
            .find(filter)
            .sort(sort)
            .limit(limit)
            .explain("executionStats");
        const stats = result.executionStats;
        const stringified = JSON.stringify(result.queryPlanner.winningPlan);
        const indexUsed = /IXSCAN|PROJECTION_COVERED/.test(stringified);
        const collectionScan = /COLLSCAN/.test(stringified);

        console.log(
            `${name}: docsExamined=${stats.totalDocsExamined}, ` +
            `keysExamined=${stats.totalKeysExamined}, ` +
            `executionTimeMillis=${stats.executionTimeMillis}, ` +
            `nReturned=${stats.nReturned}, ` +
            `indexUsed=${indexUsed}, collectionScan=${collectionScan}`
        );
        assert.equal(collectionScan, false);
        assert.equal(indexUsed, true);
        return stats;
    };

    await explain(
        "Published video feed",
        videos,
        { isPublished: true },
        { createdAt: -1, _id: -1 }
    );

    const firstOwner = await users.findOne();
    await explain(
        "Owner video feed",
        videos,
        { owner: firstOwner._id, isPublished: true },
        { createdAt: -1, _id: -1 }
    );

    const comments = database.collection("comments");
    await explain(
        "Comment listing",
        comments,
        { video: new mongoose.Types.ObjectId() },
        { createdAt: -1, _id: -1 },
        20
    );

    const subscriptions = database.collection("subscriptions");
    await explain(
        "Channel subscribers",
        subscriptions,
        { channel: firstOwner._id },
        { createdAt: -1, _id: -1 },
        20
    );

    const likes = database.collection("likes");
    await explain(
        "Liked videos",
        likes,
        { likedBy: firstOwner._id, video: { $type: "objectId" } },
        { createdAt: -1, _id: -1 },
        20
    );

    const watchHistory = database.collection("watchhistories");
    await explain(
        "Watch history",
        watchHistory,
        { user: firstOwner._id },
        { lastWatchedAt: -1, _id: -1 },
        20
    );

    const intentStats = await videos.find({
        processingStatus: "QUEUED",
        "processingIntent.status": "PENDING"
    }).sort({ "processingIntent.createdAt": 1 }).limit(20)
        .explain("executionStats");
    const intentPlan = JSON.stringify(
        intentStats.queryPlanner.winningPlan
    );
    console.log(
        "Processing intent: " +
        `docsExamined=${intentStats.executionStats.totalDocsExamined}, ` +
        `keysExamined=${intentStats.executionStats.totalKeysExamined}, ` +
        `executionTimeMillis=${intentStats.executionStats.executionTimeMillis}, ` +
        `indexUsed=${/IXSCAN/.test(intentPlan)}, ` +
        `collectionScan=${/COLLSCAN/.test(intentPlan)}`
    );

    const indexes = await Promise.all([
        videos.listIndexes().toArray(),
        comments.listIndexes().toArray(),
        subscriptions.listIndexes().toArray(),
        likes.listIndexes().toArray(),
        watchHistory.listIndexes().toArray()
    ]);
    console.log(
        "Index counts: " +
        indexes.map((collectionIndexes) => collectionIndexes.length).join("/")
    );
};

try {
    await main();
} catch (error) {
    console.error(`Database performance test failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
}
