import mongoose from "mongoose";

const subscriptionSchema = new mongoose.Schema(
    {
        subscriber: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        },

        channel: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        }
    },
    {
        timestamps: true
    }
);

subscriptionSchema.index({ subscriber: 1, channel: 1 }, { unique: true });
subscriptionSchema.index(
    { channel: 1, createdAt: -1, _id: -1 },
    { name: "channel_createdAt_id" }
);
subscriptionSchema.index(
    { subscriber: 1, createdAt: -1, _id: -1 },
    { name: "subscriber_createdAt_id" }
);

export const Subscription = mongoose.model("Subscription", subscriptionSchema);
