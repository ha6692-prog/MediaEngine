import { setTimeout as delay } from "node:timers/promises";

import {
    VIDEO_PROCESSING_STATUS,
    Video
} from "../models/video.model.js";
import { invalidateVideoCaches } from "./cache.service.js";

const PROCESSING_FIELDS =
    "+processingStatus +processingProgress +processingVersion " +
    "+processingJobId +processingError +processingStartedAt " +
    "+processingCompletedAt +sourceVideoUrl +processingOwner " +
    "+processingLeaseExpiresAt +sourceVideoPublicId " +
    "+sourceVideoFormat +processingIntent";
export const PROCESSING_LEASE_MS = 60_000;

export class ProcessingOwnershipLostError extends Error {
    constructor() {
        super("Video processing ownership was lost");
        this.name = "ProcessingOwnershipLostError";
    }
}

const readVideoProcessingState = (videoId) =>
    Video.findById(videoId)
        .select(PROCESSING_FIELDS)
        .lean()
        .exec();

const tryClaimVideoProcessing = async (jobData, ownerId) => {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + PROCESSING_LEASE_MS);
    const video = await Video.findOneAndUpdate(
        {
            _id: jobData.videoId,
            isPublished: false,
            processingVersion: jobData.processingVersion,
            processingJobId: jobData.processingJobId,
            $or: [
                { processingStatus: VIDEO_PROCESSING_STATUS.QUEUED },
                {
                    processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
                    processingLeaseExpiresAt: { $lte: now }
                },
                {
                    processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
                    processingLeaseExpiresAt: null
                }
            ]
        },
        {
            $set: {
                processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
                processingProgress: 0,
                processingOwner: ownerId,
                processingLeaseExpiresAt: leaseExpiresAt,
                processingStartedAt: now,
                processingError: null,
                "processingIntent.status": "SUBMITTED",
                "processingIntent.nextAttemptAt": null
            }
        },
        { returnDocument: "after", runValidators: true }
    )
        .select(PROCESSING_FIELDS)
        .lean()
        .exec();

    if (video) {
        return { kind: "claimed", video };
    }

    const current = await readVideoProcessingState(jobData.videoId);
    if (
        !current
        || current.isPublished !== false
        || current.processingVersion !== jobData.processingVersion
        || current.processingJobId !== jobData.processingJobId
    ) {
        return { kind: "stale" };
    }
    if (current.processingStatus === VIDEO_PROCESSING_STATUS.SIMULATED) {
        return { kind: "simulated" };
    }
    if (current.processingStatus === VIDEO_PROCESSING_STATUS.READY) {
        return { kind: "ready" };
    }
    if (current.processingStatus === VIDEO_PROCESSING_STATUS.FAILED) {
        return { kind: "failed" };
    }
    if (current.processingStatus === VIDEO_PROCESSING_STATUS.PROCESSING) {
        const leaseExpiry = current.processingLeaseExpiresAt?.getTime?.() ?? 0;
        if (leaseExpiry > Date.now()) {
            return { kind: "busy", leaseExpiry };
        }
    }

    return { kind: "retry-claim" };
};

export const claimVideoProcessing = async (jobData, ownerId, { signal } = {}) => {
    if (typeof ownerId !== "string" || !ownerId.trim()) {
        throw new TypeError("Processing owner must be a non-empty string");
    }

    while (true) {
        signal?.throwIfAborted();
        const result = await tryClaimVideoProcessing(jobData, ownerId);
        if (result.kind !== "busy" && result.kind !== "retry-claim") {
            return result;
        }

        const waitMs = result.kind === "busy"
            ? Math.min(
                1_000,
                Math.max(50, result.leaseExpiry - Date.now())
            )
            : 50;
        await delay(waitMs, undefined, { signal });
    }
};

export const updateVideoProcessingProgress = async (
    jobData,
    ownerId,
    progress
) => {
    if (!Number.isInteger(progress) || progress < 0 || progress > 100) {
        throw new RangeError("Processing progress must be an integer from 0 to 100");
    }

    const now = new Date();
    const update = await Video.updateOne(
        {
            _id: jobData.videoId,
            isPublished: false,
            processingVersion: jobData.processingVersion,
            processingJobId: jobData.processingJobId,
            processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
            processingOwner: ownerId,
            processingLeaseExpiresAt: { $gt: now },
            processingProgress: { $lte: progress }
        },
        {
            $set: {
                processingProgress: progress,
                processingLeaseExpiresAt: new Date(
                    now.getTime() + PROCESSING_LEASE_MS
                )
            }
        },
        { runValidators: true }
    ).exec();

    if (update.modifiedCount !== 1) {
        throw new ProcessingOwnershipLostError();
    }
};

export const completeVideoProcessing = async (
    jobData,
    ownerId,
    mediaResult
) => {
    if (
        mediaResult !== undefined
        && (
            !mediaResult
            || typeof mediaResult.videoFile !== "string"
            || !mediaResult.videoFile.startsWith("https://")
            || typeof mediaResult.videoFilePublicId !== "string"
            || !mediaResult.videoFilePublicId
            || typeof mediaResult.thumbnail !== "string"
            || !mediaResult.thumbnail.startsWith("https://")
            || typeof mediaResult.thumbnailPublicId !== "string"
            || !mediaResult.thumbnailPublicId
            || !Number.isFinite(mediaResult.duration)
            || mediaResult.duration < 0
        )
    ) {
        throw new TypeError("Processed media result is invalid");
    }

    const now = new Date();
    const update = await Video.updateOne(
        {
            _id: jobData.videoId,
            isPublished: false,
            processingVersion: jobData.processingVersion,
            processingJobId: jobData.processingJobId,
            processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
            processingOwner: ownerId,
            processingLeaseExpiresAt: { $gt: now }
        },
        {
            $set: {
                ...(mediaResult ?? {}),
                processingStatus: mediaResult
                    ? VIDEO_PROCESSING_STATUS.READY
                    : VIDEO_PROCESSING_STATUS.SIMULATED,
                processingProgress: 100,
                processingCompletedAt: now,
                processingError: null,
                processingOwner: null,
                processingLeaseExpiresAt: null,
                "processingIntent.status": "COMPLETED",
                "processingIntent.nextAttemptAt": null
            }
        },
        { runValidators: true }
    ).exec();

    if (update.modifiedCount === 1) {
        await invalidateVideoCaches(String(jobData.videoId));
    }
    return update.modifiedCount === 1;
};

const normalizeProcessingError = (error) => {
    if (typeof error?.code === "string" && error.code.startsWith("PROCESS_")) {
        return `Media processing failed (${error.code})`;
    }
    const message = error instanceof Error
        ? error.message
        : String(error ?? "Unknown processing error");
    return message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 500);
};

export const recordVideoProcessingFailure = async (
    jobData,
    ownerId,
    error,
    terminal
) => {
    const now = new Date();
    const update = await Video.updateOne(
        {
            _id: jobData.videoId,
            isPublished: false,
            processingVersion: jobData.processingVersion,
            processingJobId: jobData.processingJobId,
            processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
            processingOwner: ownerId,
            processingLeaseExpiresAt: { $gt: now }
        },
        {
            $set: terminal
                ? {
                    processingStatus: VIDEO_PROCESSING_STATUS.FAILED,
                    processingError: normalizeProcessingError(error),
                    "processingIntent.status": "FAILED",
                    "processingIntent.nextAttemptAt": null,
                    processingOwner: null,
                    processingLeaseExpiresAt: null
                }
                : {
                    processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
                    processingProgress: 0,
                    processingError: normalizeProcessingError(error),
                    processingStartedAt: null,
                    "processingIntent.status": "PENDING",
                    "processingIntent.nextAttemptAt": null,
                    processingOwner: null,
                    processingLeaseExpiresAt: null
                }
        },
        { runValidators: true }
    ).exec();

    return update.modifiedCount === 1;
};

export const markVideoProcessingFailedFromQueue = async (
    jobData,
    error
) => {
    const update = await Video.updateOne(
        {
            _id: jobData.videoId,
            isPublished: false,
            processingVersion: jobData.processingVersion,
            processingJobId: jobData.processingJobId,
            $or: [
                { processingStatus: VIDEO_PROCESSING_STATUS.QUEUED },
                {
                    processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
                    processingLeaseExpiresAt: { $lte: new Date() }
                },
                {
                    processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
                    processingLeaseExpiresAt: null
                }
            ]
        },
        {
            $set: {
                processingStatus: VIDEO_PROCESSING_STATUS.FAILED,
                processingError: normalizeProcessingError(error),
                "processingIntent.status": "FAILED",
                "processingIntent.nextAttemptAt": null,
                processingOwner: null,
                processingLeaseExpiresAt: null
            }
        },
        { runValidators: true }
    ).exec();

    return update.modifiedCount === 1;
};

export const simulateVideoProcessing = async (
    video,
    { onProgress } = {}
) => {
    for (const progress of [15, 40, 70, 95]) {
        await delay(25);
        await onProgress?.(progress);
    }

    return {
        simulated: true
    };
};

export { readVideoProcessingState };
