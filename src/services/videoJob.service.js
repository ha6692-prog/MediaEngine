import mongoose from "mongoose";

import { getVideoQueue } from "../queues/video.queue.js";
import {
    VIDEO_PROCESSING_STATUS,
    Video
} from "../models/video.model.js";
import { ApiError } from "../utils/ApiError.js";
import { recordQueueJobEvent } from "../utils/metrics.js";

const PROCESSING_FIELDS =
    "+processingStatus +processingProgress +processingVersion " +
    "+processingJobId +processingError +processingStartedAt " +
    "+processingCompletedAt +sourceVideoUrl +processingOwner " +
    "+processingLeaseExpiresAt +processingIntent";
const JOB_NAME = "process-video";
const MAX_ENQUEUE_COLLISIONS = 3;

const normalizeCorrelationId = (value) => {
    if (value === undefined) return undefined;
    if (
        typeof value !== "string"
        || value.length < 1
        || value.length > 128
        || !/^[A-Za-z0-9._:-]+$/.test(value)
    ) {
        throw new TypeError("Correlation ID is invalid");
    }
    return value;
};

const normalizeVideoId = (videoId) => {
    if (
        typeof videoId !== "string"
        || !/^[a-f\d]{24}$/i.test(videoId)
        || !mongoose.Types.ObjectId.isValid(videoId)
    ) {
        throw new TypeError("Video job requires a valid video ObjectId");
    }

    return videoId.toLowerCase();
};

const normalizeSourceVideoUrl = (sourceVideoUrl) => {
    if (typeof sourceVideoUrl !== "string" || !sourceVideoUrl.trim()) {
        throw new TypeError("Source video URL must be a non-empty HTTPS URL");
    }

    let url;
    try {
        url = new URL(sourceVideoUrl.trim());
    } catch {
        throw new TypeError("Source video URL must be a valid HTTPS URL");
    }

    if (url.protocol !== "https:" || url.username || url.password) {
        throw new TypeError("Source video URL must use HTTPS without credentials");
    }

    return url.href;
};

export const createVideoJobId = (videoId, processingVersion) => {
    const normalizedVideoId = normalizeVideoId(videoId);
    if (!Number.isSafeInteger(processingVersion) || processingVersion < 1) {
        throw new TypeError("Processing version must be a positive safe integer");
    }

    return `video-${normalizedVideoId}-v${processingVersion}`;
};

export const validateVideoJobData = (value, expectedJobId) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new TypeError("Video job data must be an object");
    }

    const videoId = normalizeVideoId(value.videoId);
    const processingVersion = value.processingVersion;
    const processingJobId = createVideoJobId(videoId, processingVersion);
    if (
        value.processingJobId !== processingJobId
        || (expectedJobId !== undefined && expectedJobId !== processingJobId)
    ) {
        throw new TypeError("Video job ID does not match its processing version");
    }
    if (value.sourceVideoUrl !== undefined) {
        normalizeSourceVideoUrl(value.sourceVideoUrl);
    }

    return Object.freeze({
        videoId,
        processingVersion,
        processingJobId,
        ...(value.correlationId
            ? { correlationId: normalizeCorrelationId(value.correlationId) }
            : {})
    });
};

export const createUnprocessedVideo = async (videoFields) => {
    if (
        !videoFields
        || typeof videoFields !== "object"
        || Array.isArray(videoFields)
    ) {
        throw new TypeError("Video fields must be an object");
    }

    const { sourceVideoUrl, ...otherFields } = videoFields;
    return Video.create({
        ...otherFields,
        sourceVideoUrl: normalizeSourceVideoUrl(sourceVideoUrl),
        isPublished: false,
        processingStatus: VIDEO_PROCESSING_STATUS.UNPROCESSED,
        processingProgress: 0,
        processingVersion: 0,
        processingJobId: null,
        processingError: null,
        processingStartedAt: null,
        processingCompletedAt: null,
        processingOwner: null,
        processingLeaseExpiresAt: null
    });
};

const readProcessingVideo = (videoId) =>
    Video.findById(videoId)
        .select(PROCESSING_FIELDS)
        .lean()
        .exec();

const isActiveStatus = (status) =>
    status === VIDEO_PROCESSING_STATUS.QUEUED
    || status === VIDEO_PROCESSING_STATUS.PROCESSING;

const buildCompareAndSetFilter = (video) => {
    const processingVersion = Number.isSafeInteger(video.processingVersion)
        ? video.processingVersion
        : 0;
    const status = video.processingStatus
        || VIDEO_PROCESSING_STATUS.UNPROCESSED;
    const stateFilters = [
        processingVersion === 0
            ? {
                $or: [
                    { processingVersion: 0 },
                    { processingVersion: { $exists: false } }
                ]
            }
            : { processingVersion },
        status === VIDEO_PROCESSING_STATUS.UNPROCESSED
            ? {
                $or: [
                    { processingStatus: status },
                    { processingStatus: { $exists: false } }
                ]
            }
            : { processingStatus: status }
    ];

    return {
        _id: video._id,
        isPublished: false,
        $and: stateFilters
    };
};

const returnExistingSubmission = async (queue, video, sourceVideoUrl) => {
    if (video.sourceVideoUrl !== sourceVideoUrl) {
        throw new ApiError(
            409,
            "A different video source is already queued for processing"
        );
    }

    const processingVersion = Number.isSafeInteger(video.processingVersion)
        ? video.processingVersion
        : 0;
    if (processingVersion < 1 || !video.processingJobId) {
        throw new ApiError(409, "Video processing state is inconsistent");
    }

    const data = validateVideoJobData({
        videoId: String(video._id),
        processingVersion,
        processingJobId: video.processingJobId
    });
    let job = await queue.getJob(data.processingJobId);
    if (!job && isActiveStatus(video.processingStatus)) {
        job = await queue.add(
            JOB_NAME,
            data,
            { jobId: data.processingJobId }
        );
        recordQueueJobEvent("waiting");
    } else if (job && isActiveStatus(video.processingStatus)) {
        const state = await job.getState();
        if (state === "failed") {
            await job.retry("failed", {
                resetAttemptsMade: true,
                resetAttemptsStarted: true
            });
            recordQueueJobEvent("waiting");
        }
    }
    if (isActiveStatus(video.processingStatus)) {
        await Video.updateOne(
            {
                _id: video._id,
                processingVersion,
                processingJobId: data.processingJobId,
                processingStatus: video.processingStatus
            },
            {
                $set: {
                    "processingIntent.status": "PENDING",
                    "processingIntent.nextAttemptAt": new Date(
                        Date.now() + 30_000
                    ),
                    "processingIntent.lastSubmittedAt": new Date()
                },
                $inc: { "processingIntent.attempts": 1 }
            },
            { runValidators: true }
        ).exec();
    }

    return {
        job,
        jobId: data.processingJobId,
        processingVersion,
        duplicate: true,
        status: video.processingStatus
    };
};

export const enqueueVideoProcessing = async (
    { videoId, sourceVideoUrl },
    options = {}
) => {
    const normalizedVideoId = normalizeVideoId(videoId);
    const normalizedSourceUrl = normalizeSourceVideoUrl(sourceVideoUrl);
    const queueOptions = options.prefix === undefined
        ? {}
        : { prefix: options.prefix };
    if (
        queueOptions.prefix !== undefined
        && (
            typeof queueOptions.prefix !== "string"
            || queueOptions.prefix.trim().length === 0
        )
    ) {
        throw new TypeError("BullMQ queue prefix must be a non-empty string");
    }

    for (let collision = 0; collision < MAX_ENQUEUE_COLLISIONS; collision += 1) {
        const video = await readProcessingVideo(normalizedVideoId);
        if (!video) {
            throw new ApiError(404, "Video not found");
        }
        if (video.isPublished !== false) {
            throw new ApiError(
                409,
                "Only unpublished videos can be queued for processing"
            );
        }

        const status = video.processingStatus
            || VIDEO_PROCESSING_STATUS.UNPROCESSED;
        const sameSource = video.sourceVideoUrl === normalizedSourceUrl;
        if (isActiveStatus(status) || (
            status === VIDEO_PROCESSING_STATUS.SIMULATED && sameSource
        )) {
            const queue = await getVideoQueue(queueOptions);
            return returnExistingSubmission(queue, video, normalizedSourceUrl);
        }

        if (
            status !== VIDEO_PROCESSING_STATUS.UNPROCESSED
            && status !== VIDEO_PROCESSING_STATUS.FAILED
            && status !== VIDEO_PROCESSING_STATUS.SIMULATED
        ) {
            throw new ApiError(409, "Video cannot be queued in its current state");
        }

        const currentVersion = Number.isSafeInteger(video.processingVersion)
            ? video.processingVersion
            : 0;
        const nextVersion = currentVersion + 1;
        if (!Number.isSafeInteger(nextVersion)) {
            throw new ApiError(409, "Video processing version is exhausted");
        }
        const processingJobId = createVideoJobId(
            normalizedVideoId,
            nextVersion
        );

        const updateResult = await Video.updateOne(
            buildCompareAndSetFilter(video),
            {
                $inc: { processingVersion: 1 },
                $set: {
                    isPublished: false,
                    sourceVideoUrl: normalizedSourceUrl,
                    processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
                    processingProgress: 0,
                    processingJobId,
                    processingError: null,
                    processingStartedAt: null,
                    processingCompletedAt: null,
                    processingOwner: null,
                    processingLeaseExpiresAt: null,
                    processingIntent: {
                        status: "PENDING",
                        processingVersion: nextVersion,
                        processingJobId,
                        createdAt: new Date(),
                        lastSubmittedAt: null,
                        nextAttemptAt: null,
                        attempts: 0
                    }
                }
            },
            { runValidators: true }
        ).exec();

        if (updateResult.modifiedCount !== 1) {
            continue;
        }

        const data = validateVideoJobData({
            videoId: normalizedVideoId,
            processingVersion: nextVersion,
            processingJobId,
            ...(options.correlationId
                ? { correlationId: normalizeCorrelationId(options.correlationId) }
                : {})
        });

        try {
            const queue = await getVideoQueue(queueOptions);
            const job = await queue.add(
                JOB_NAME,
                data,
                { jobId: processingJobId }
            );
            recordQueueJobEvent("waiting");
            await Video.updateOne(
                {
                    _id: normalizedVideoId,
                    processingVersion: nextVersion,
                    processingJobId,
                    processingStatus: VIDEO_PROCESSING_STATUS.QUEUED
                },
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
            return {
                job,
                jobId: processingJobId,
                processingVersion: nextVersion,
                duplicate: false,
                status: VIDEO_PROCESSING_STATUS.QUEUED
            };
        } catch (error) {
            try {
                const attempt = (video.processingIntent?.attempts ?? 0) + 1;
                const retryDelay = Math.min(
                    60_000,
                    1_000 * 2 ** Math.min(attempt, 6)
                );
                await Video.updateOne(
                    {
                        _id: normalizedVideoId,
                        processingVersion: nextVersion,
                        processingJobId,
                        processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
                        processingOwner: null
                    },
                    {
                        $set: {
                            "processingIntent.status": "PENDING",
                            "processingIntent.nextAttemptAt": new Date(
                                Date.now() + retryDelay
                            )
                        },
                        $inc: { "processingIntent.attempts": 1 }
                    }
                ).exec();
            } catch (rollbackError) {
                throw new AggregateError(
                    [error, rollbackError],
                    "Could not submit video job or schedule its durable retry"
                );
            }

            throw error;
        }
    }

    throw new ApiError(
        409,
        "Video processing state changed repeatedly; try again"
    );
};
