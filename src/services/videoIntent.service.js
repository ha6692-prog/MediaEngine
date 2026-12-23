import { getVideoQueue } from "../queues/video.queue.js";
import { randomUUID } from "node:crypto";
import {
    VIDEO_PROCESSING_STATUS,
    Video
} from "../models/video.model.js";
import {
    createVideoJobId,
    validateVideoJobData
} from "./videoJob.service.js";
import { recordQueueJobEvent } from "../utils/metrics.js";

const INTENT_FIELDS =
    "+processingStatus +processingVersion +processingJobId +processingIntent";
const MAX_RECONCILE_BATCH = 50;

const intentFilter = ({ videoId, processingVersion, processingJobId }) => ({
    _id: videoId,
    isPublished: false,
    processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
    processingVersion,
    processingJobId,
    "processingIntent.status": "PENDING"
});

export const submitProcessingIntent = async ({
    videoId,
    processingVersion,
    processingJobId,
    correlationId
}) => {
    const data = validateVideoJobData({
        videoId: String(videoId),
        processingVersion,
        processingJobId,
        ...(correlationId ? { correlationId } : {})
    });
    const filter = intentFilter(data);
    const video = await Video.findOne(filter)
        .select(INTENT_FIELDS)
        .lean()
        .exec();
    if (!video) {
        return { submitted: false, stale: true, jobId: data.processingJobId };
    }

    try {
        const queue = await getVideoQueue();
        let job = await queue.getJob(data.processingJobId);
        if (job && await job.getState() === "failed") {
            await job.retry("failed", {
                resetAttemptsMade: true,
                resetAttemptsStarted: true
            });
        } else if (!job) {
            job = await queue.add(
                "process-video",
                data,
                { jobId: data.processingJobId }
            );
        }
        recordQueueJobEvent("waiting");
        await Video.updateOne(
            filter,
            {
                $set: {
                    "processingIntent.lastSubmittedAt": new Date(),
                    "processingIntent.nextAttemptAt": new Date(
                        Date.now() + 30_000
                    )
                },
                $inc: { "processingIntent.attempts": 1 }
            },
            { runValidators: true }
        ).exec();
        return { submitted: true, stale: false, jobId: job.id, job };
    } catch (error) {
        const attempt = (video.processingIntent?.attempts ?? 0) + 1;
        const retryDelay = Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6));
        await Video.updateOne(
            filter,
            {
                $set: {
                    "processingIntent.nextAttemptAt": new Date(
                        Date.now() + retryDelay
                    )
                },
                $inc: { "processingIntent.attempts": 1 }
            },
            { runValidators: true }
        ).exec();
        throw error;
    }
};

export const reconcilePendingVideoIntents = async ({
    limit = 20
} = {}) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECONCILE_BATCH) {
        throw new RangeError(
            `Reconciliation limit must be from 1 to ${MAX_RECONCILE_BATCH}`
        );
    }

    const now = new Date();
    const pending = await Video.find({
        isPublished: false,
        processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
        "processingIntent.status": "PENDING",
        $or: [
            { "processingIntent.nextAttemptAt": null },
            { "processingIntent.nextAttemptAt": { $lte: now } }
        ]
    })
        .select(INTENT_FIELDS)
        .sort({ "processingIntent.createdAt": 1, _id: 1 })
        .limit(limit)
        .lean()
        .exec();

    const results = [];
    const staleProcessing = pending.length < limit
        ? await Video.find({
            isPublished: false,
            processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
            $or: [
                { processingLeaseExpiresAt: { $lte: now } },
                { processingLeaseExpiresAt: null },
                { processingLeaseExpiresAt: { $exists: false } }
            ]
        })
            .select(INTENT_FIELDS)
            .sort({ processingLeaseExpiresAt: 1, _id: 1 })
            .limit(limit - pending.length)
            .lean()
            .exec()
        : [];

    for (const video of staleProcessing) {
        const transition = await Video.updateOne(
            {
                _id: video._id,
                isPublished: false,
                processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
                processingVersion: video.processingVersion,
                processingJobId: video.processingJobId,
                $or: [
                    { processingLeaseExpiresAt: { $lte: now } },
                    { processingLeaseExpiresAt: null },
                    { processingLeaseExpiresAt: { $exists: false } }
                ]
            },
            {
                $set: {
                    processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
                    processingProgress: 0,
                    processingOwner: null,
                    processingLeaseExpiresAt: null,
                    "processingIntent.status": "PENDING",
                    "processingIntent.nextAttemptAt": null
                }
            },
            { runValidators: true }
        ).exec();
        if (transition.modifiedCount === 1) {
            pending.push(video);
        }
    }

    for (const video of pending.slice(0, limit)) {
        const jobId = video.processingIntent?.processingJobId
            || createVideoJobId(String(video._id), video.processingVersion);
        try {
            results.push(await submitProcessingIntent({
                videoId: String(video._id),
                processingVersion: video.processingVersion,
                processingJobId: jobId,
                correlationId: randomUUID()
            }));
        } catch (error) {
            console.error(
                "Could not reconcile video processing intent:",
                error?.code || error?.name || "QueueError"
            );
            results.push({
                submitted: false,
                stale: false,
                jobId,
                error: error?.code || error?.name || "QueueError"
            });
        }
    }

    return {
        examined: pending.length,
        submitted: results.filter(({ submitted }) => submitted).length,
        failed: results.filter(({ error }) => error).length,
        results
    };
};
