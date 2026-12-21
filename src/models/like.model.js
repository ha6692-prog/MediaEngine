import mongoose from "mongoose";

const likeSchema = new mongoose.Schema(
    {
        video: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Video"
        },

        comment: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Comment"
        },

        tweet: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Tweet"
        },

        likedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        }
    },
    {
        timestamps: true
    }
);

likeSchema.pre("validate", function () {
    const targetCount = ["video", "comment", "tweet"]
        .filter((target) => this[target] != null)
        .length;

    if (targetCount !== 1) {
        this.invalidate("target", "A like must target exactly one video, comment, or tweet");
    }
});

likeSchema.index(
    { video: 1, likedBy: 1 },
    { unique: true, partialFilterExpression: { video: { $type: "objectId" } } }
);
likeSchema.index(
    { comment: 1, likedBy: 1 },
    { unique: true, partialFilterExpression: { comment: { $type: "objectId" } } }
);
likeSchema.index(
    { tweet: 1, likedBy: 1 },
    { unique: true, partialFilterExpression: { tweet: { $type: "objectId" } } }
);
likeSchema.index(
    { likedBy: 1, video: 1, createdAt: -1, _id: -1 },
    {
        name: "likedBy_video_createdAt_id",
        partialFilterExpression: { video: { $type: "objectId" } }
    }
);

export const Like = mongoose.model("Like", likeSchema);
