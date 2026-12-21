import mongoose from "mongoose";
import mongooseAggregatePaginate from "mongoose-aggregate-paginate-v2";

export const VIDEO_PROCESSING_STATUS = Object.freeze({
    UNPROCESSED: "UNPROCESSED",
    QUEUED: "QUEUED",
    PROCESSING: "PROCESSING",
    SIMULATED: "SIMULATED",
    READY: "READY",
    FAILED: "FAILED"
});

const isHttpsUrl = (value) => {
    try {
        return new URL(value).protocol === "https:";
    } catch {
        return false;
    }
};

const videoVariantSchema = new mongoose.Schema(
    {
        resolution: { type: String, required: true },
        targetResolution: { type: String, required: true },
        format: { type: String, required: true },
        width: { type: Number, min: 2, required: true },
        height: { type: Number, min: 2, required: true },
        duration: { type: Number, min: 0, required: true },
        codec: { type: String, required: true },
        container: { type: String, default: null },
        audioCodec: { type: String, default: null },
        bitrate: { type: Number, min: 0, default: null },
        fileSize: { type: Number, min: 0, required: true },
        hasAudio: { type: Boolean, required: true },
        storageId: { type: String, required: true },
        storageUrl: { type: String, required: true }
    },
    { _id: false }
);

const processingIntentSchema = new mongoose.Schema(
    {
        status: {
            type: String,
            enum: ["PENDING", "SUBMITTED", "COMPLETED", "FAILED"],
            default: "PENDING"
        },
        processingVersion: { type: Number, min: 1 },
        processingJobId: { type: String },
        createdAt: { type: Date },
        lastSubmittedAt: { type: Date, default: null },
        nextAttemptAt: { type: Date, default: null },
        attempts: { type: Number, min: 0, default: 0 }
    },
    { _id: false }
);

const hlsVariantSchema = new mongoose.Schema(
    {
        resolution: { type: String, required: true },
        width: { type: Number, min: 2, required: true },
        height: { type: Number, min: 2, required: true },
        bandwidth: { type: Number, min: 1, required: true },
        averageBandwidth: { type: Number, min: 1, required: true },
        codec: { type: String, required: true },
        audioCodec: { type: String, default: null },
        hasAudio: { type: Boolean, required: true },
        playlistPath: { type: String, required: true },
        segmentCount: { type: Number, min: 1, required: true }
    },
    { _id: false }
);

const videoSchema = new mongoose.Schema(
    {
        videoFile: {
            type: String,
            required: true
        },

        thumbnail: {
            type: String,
            default: null
        },

        videoFilePublicId: {
            type: String,
            default: null
        },

        videoFileFormat: {
            type: String,
            default: null
        },

        thumbnailPublicId: {
            type: String,
            default: null
        },

        thumbnailFormat: {
            type: String,
            default: null
        },

        mediaMetadata: {
            type: new mongoose.Schema(
                {
                    width: { type: Number, min: 2 },
                    height: { type: Number, min: 2 },
                    codec: String,
                    container: String,
                    fileSize: { type: Number, min: 0 },
                    hasAudio: Boolean,
                    audioCodec: String
                },
                { _id: false }
            ),
            default: undefined
        },

        hlsPlaybackUrl: {
            type: String,
            default: null
        },

        hlsStorageId: {
            type: String,
            default: null,
            select: false
        },

        hlsVariants: {
            type: [hlsVariantSchema],
            default: [],
            select: false
        },

        videoVariants: {
            type: [videoVariantSchema],
            default: [],
            select: false
        },

        title: {
            type: String,
            required: true,
            trim: true
        },

        description: {
            type: String,
            required: true,
            trim: true
        },

        duration: {
            type: Number,
            required: true,
            min: 0
        },

        views: {
            type: Number,
            default: 0,
            min: 0
        },

        isPublished: {
            type: Boolean,
            default: false
        },

        processingStatus: {
            type: String,
            enum: Object.values(VIDEO_PROCESSING_STATUS),
            default: VIDEO_PROCESSING_STATUS.UNPROCESSED,
            select: false
        },

        processingProgress: {
            type: Number,
            min: 0,
            max: 100,
            default: 0,
            select: false
        },

        processingVersion: {
            type: Number,
            min: 0,
            default: 0,
            validate: Number.isInteger,
            select: false
        },

        processingJobId: {
            type: String,
            default: null,
            select: false
        },

        processingError: {
            type: String,
            default: null,
            select: false
        },

        processingStartedAt: {
            type: Date,
            default: null,
            select: false
        },

        processingCompletedAt: {
            type: Date,
            default: null,
            select: false
        },

        sourceVideoUrl: {
            type: String,
            default: null,
            validate: {
                validator: (value) => value === null || isHttpsUrl(value),
                message: "Source video URL must use HTTPS"
            },
            select: false
        },

        sourceVideoPublicId: {
            type: String,
            default: null,
            select: false
        },

        sourceVideoFormat: {
            type: String,
            default: null,
            select: false
        },

        idempotencyKeyHash: {
            type: String,
            default: undefined,
            select: false
        },

        idempotencyRequestHash: {
            type: String,
            default: undefined,
            select: false
        },

        processingIntent: {
            type: processingIntentSchema,
            default: undefined,
            select: false
        },

        processingOwner: {
            type: String,
            default: null,
            select: false
        },

        processingLeaseExpiresAt: {
            type: Date,
            default: null,
            select: false
        },

        owner: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true
        }
    },
    {
        timestamps: true
    }
);

videoSchema.plugin(mongooseAggregatePaginate);
videoSchema.index(
    { isPublished: 1, createdAt: -1, _id: -1 },
    { name: "published_createdAt_id" }
);
videoSchema.index(
    { owner: 1, createdAt: -1, _id: -1 },
    { name: "owner_createdAt_id" }
);
videoSchema.index(
    { owner: 1, isPublished: 1, views: -1, _id: -1 },
    { name: "owner_published_views_id" }
);
videoSchema.index(
    { processingStatus: 1, "processingIntent.status": 1,
      "processingIntent.nextAttemptAt": 1, "processingIntent.createdAt": 1 },
    {
        name: "processing_intent_reconciliation",
        partialFilterExpression: {
            "processingIntent.status": "PENDING"
        }
    }
);
videoSchema.index(
    { processingStatus: 1, processingLeaseExpiresAt: 1 },
    { name: "processing_status_lease" }
);
videoSchema.index(
    { owner: 1, idempotencyKeyHash: 1 },
    {
        unique: true,
        partialFilterExpression: {
            idempotencyKeyHash: { $type: "string" }
        }
    }
);
videoSchema.index(
    { "processingIntent.status": 1, "processingIntent.createdAt": 1, _id: 1 },
    {
        partialFilterExpression: {
            "processingIntent.status": "PENDING"
        }
    }
);

export const Video = mongoose.model("Video", videoSchema);
