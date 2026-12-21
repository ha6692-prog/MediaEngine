import mongoose from "mongoose";
import mongooseAggregatePaginate from "mongoose-aggregate-paginate-v2";

const commentSchema = new mongoose.Schema(
    {
        content: {
            type: String,
            required: true,
            trim: true,
            maxlength: 2000
        },

        video: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Video",
            required: true
        },

        owner: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        }
    },
    {
        timestamps: true
    }
);

commentSchema.index(
    { video: 1, createdAt: -1, _id: -1 },
    { name: "video_createdAt_id" }
);
commentSchema.index({ owner: 1, _id: -1 }, { name: "owner_id" });

commentSchema.plugin(mongooseAggregatePaginate);

export const Comment = mongoose.model("Comment", commentSchema);
