import mongoose from "mongoose";
import mongooseAggregatePaginate from "mongoose-aggregate-paginate-v2";

export const VIDEO_PROCESSING_STATUS = Object.freeze({
    UNPROCESSED: "UNPROCESSED",
    QUEUED: "QUEUED",
    PROCESSING: "PROCESSING",
    SIMULATED: "SIMULATED",
    FAILED: "FAILED"
});

const isHttpsUrl = (value) => {
    try {
        return new URL(value).protocol === "https:";
    } catch {
        return false;
    }
};

const videoSchema = new mongoose.Schema(
    {
        videoFile: {
            type: String,
            required: true
        },

        thumbnail: {
            type: String,
            required: true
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

export const Video = mongoose.model("Video", videoSchema);
