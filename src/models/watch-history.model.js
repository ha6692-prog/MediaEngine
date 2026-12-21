import mongoose from "mongoose";

const watchHistorySchema = new mongoose.Schema(
    {
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        },

        video: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Video",
            required: true
        },

        progress: {
            type: Number,
            required: true,
            min: 0
        },

        lastWatchedAt: {
            type: Date,
            required: true,
            default: Date.now
        }
    },
    {
        timestamps: true
    }
);

watchHistorySchema.index({ user: 1, video: 1 }, { unique: true });
watchHistorySchema.index(
    { user: 1, lastWatchedAt: -1, _id: -1 },
    { name: "user_lastWatchedAt_id" }
);

export const WatchHistory = mongoose.model("WatchHistory", watchHistorySchema);
