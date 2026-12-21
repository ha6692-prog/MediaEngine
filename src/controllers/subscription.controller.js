import mongoose from "mongoose";

import { Subscription } from "../models/subscription.model.js";
import { User } from "../models/user.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
    compoundBeforeCursor,
    decodeCursor,
    encodeCursor
} from "../utils/cursorPagination.js";

const publicUserFields = "username fullName avatar";
const maximumPageSize = 100;

const isObjectId = (value) =>
    typeof value === "string"
    && /^[a-f\d]{24}$/i.test(value)
    && mongoose.Types.ObjectId.isValid(value);

const parsePagination = (query) => {
    const pageValue = query.page ?? "1";
    const limitValue = query.limit ?? "20";
    const page = typeof pageValue === "string" && /^\d+$/.test(pageValue)
        ? Number(pageValue)
        : NaN;
    const limit = typeof limitValue === "string" && /^\d+$/.test(limitValue)
        ? Number(limitValue)
        : NaN;

    if (
        !Number.isSafeInteger(page)
        || page < 1
        || !Number.isSafeInteger(limit)
        || limit < 1
        || limit > maximumPageSize
        || !Number.isSafeInteger((page - 1) * limit)
    ) {
        throw new ApiError(400, "Invalid pagination values");
    }

    return { page, limit, skip: (page - 1) * limit };
};

export const updateSubscriptionState = asyncHandler(async (req, res) => {
    const { channelId } = req.params;
    const { isSubscribed } = req.body ?? {};

    if (!isObjectId(channelId)) {
        throw new ApiError(400, "Invalid channel ID");
    }
    if (typeof isSubscribed !== "boolean") {
        throw new ApiError(400, "isSubscribed must be an explicit boolean");
    }

    const subscriberId = req.user._id;
    const targetChannelId = new mongoose.Types.ObjectId(channelId);

    if (subscriberId.equals(targetChannelId)) {
        throw new ApiError(400, "You cannot subscribe to your own channel");
    }

    if (!await User.exists({ _id: targetChannelId })) {
        throw new ApiError(404, "Channel not found");
    }

    if (isSubscribed) {
        const filter = {
            subscriber: subscriberId,
            channel: targetChannelId
        };

        try {
            await Subscription.findOneAndUpdate(
                filter,
                { $setOnInsert: filter },
                { upsert: true, setDefaultsOnInsert: true }
            );
        } catch (error) {
            if (error?.code !== 11000) {
                throw error;
            }

            if (!await Subscription.exists(filter)) {
                throw new ApiError(
                    409,
                    "Subscription changed concurrently; please retry"
                );
            }
        }
    } else {
        await Subscription.deleteOne({
            subscriber: subscriberId,
            channel: targetChannelId
        });
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            { channelId: targetChannelId, isSubscribed },
            isSubscribed ? "Subscribed to channel" : "Unsubscribed from channel"
        )
    );
});

export const getChannelSubscribers = asyncHandler(async (req, res) => {
    const { channelId } = req.params;
    if (!isObjectId(channelId)) {
        throw new ApiError(400, "Invalid channel ID");
    }

    const channelObjectId = new mongoose.Types.ObjectId(channelId);
    if (!await User.exists({ _id: channelObjectId })) {
        throw new ApiError(404, "Channel not found");
    }

    const { page, limit, skip } = parsePagination(req.query);
    const filter = { channel: channelObjectId };
    if (req.query.cursor !== undefined) {
        const cursor = decodeCursor(req.query.cursor);
        const rows = await Subscription.find({
            channel: channelObjectId,
            $and: [compoundBeforeCursor(cursor)]
        })
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit + 1)
            .populate("subscriber", publicUserFields)
            .lean()
            .exec();
        const hasNextPage = rows.length > limit;
        const subscriptions = rows.slice(0, limit);
        const nextCursor = hasNextPage
            ? encodeCursor({
                createdAt: subscriptions.at(-1).createdAt,
                _id: subscriptions.at(-1)._id
            })
            : null;
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    subscribers: subscriptions.map(
                        (subscription) => subscription.subscriber
                    ),
                    pagination: {
                        limit,
                        mode: "cursor",
                        hasNextPage,
                        nextCursor
                    }
                },
                "Channel subscribers retrieved successfully"
            )
        );
    }
    const [subscriptions, totalSubscribers] = await Promise.all([
        Subscription.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .populate("subscriber", publicUserFields)
            .lean()
            .exec(),
        Subscription.countDocuments(filter).exec()
    ]);

    const totalPages = Math.ceil(totalSubscribers / limit);
    return res.status(200).json(
        new ApiResponse(
            200,
            {
                subscribers: subscriptions.map((subscription) => subscription.subscriber),
                pagination: {
                    page,
                    limit,
                    totalItems: totalSubscribers,
                    totalPages,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1 && totalPages > 0
                }
            },
            "Channel subscribers retrieved successfully"
        )
    );
});

export const getSubscribedChannels = asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { subscriber: req.user._id };
    if (req.query.cursor !== undefined) {
        const cursor = decodeCursor(req.query.cursor);
        const rows = await Subscription.find({
            subscriber: req.user._id,
            $and: [compoundBeforeCursor(cursor)]
        })
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit + 1)
            .populate("channel", publicUserFields)
            .lean()
            .exec();
        const hasNextPage = rows.length > limit;
        const subscriptions = rows.slice(0, limit);
        const nextCursor = hasNextPage
            ? encodeCursor({
                createdAt: subscriptions.at(-1).createdAt,
                _id: subscriptions.at(-1)._id
            })
            : null;
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    channels: subscriptions.map(
                        (subscription) => subscription.channel
                    ),
                    pagination: {
                        limit,
                        mode: "cursor",
                        hasNextPage,
                        nextCursor
                    }
                },
                "Subscribed channels retrieved successfully"
            )
        );
    }
    const [subscriptions, totalChannels] = await Promise.all([
        Subscription.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .populate("channel", publicUserFields)
            .lean()
            .exec(),
        Subscription.countDocuments(filter).exec()
    ]);

    const totalPages = Math.ceil(totalChannels / limit);
    return res.status(200).json(
        new ApiResponse(
            200,
            {
                channels: subscriptions.map((subscription) => subscription.channel),
                pagination: {
                    page,
                    limit,
                    totalItems: totalChannels,
                    totalPages,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1 && totalPages > 0
                }
            },
            "Subscribed channels retrieved successfully"
        )
    );
});
