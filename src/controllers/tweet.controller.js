import mongoose from "mongoose";

import { Like } from "../models/like.model.js";
import { Tweet } from "../models/tweet.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const publicOwnerFields = "username fullName avatar";
const maximumPageSize = 100;
const maximumContentLength = 2000;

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

const validateContent = (content) => {
    if (typeof content !== "string") {
        throw new ApiError(400, "Tweet content is required");
    }

    const normalizedContent = content.trim();
    if (!normalizedContent || normalizedContent.length > maximumContentLength) {
        throw new ApiError(
            400,
            `Tweet content must be between 1 and ${maximumContentLength} characters`
        );
    }

    return normalizedContent;
};

export const createTweet = asyncHandler(async (req, res) => {
    const content = validateContent(req.body?.content);
    const tweet = await Tweet.create({
        content,
        owner: req.user._id
    });

    const populatedTweet = await Tweet.findById(tweet._id)
        .populate("owner", publicOwnerFields)
        .lean()
        .exec();

    return res.status(201).json(
        new ApiResponse(201, populatedTweet, "Tweet created successfully")
    );
});

export const getTweets = asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const [tweets, totalTweets] = await Promise.all([
        Tweet.find()
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .populate("owner", publicOwnerFields)
            .lean()
            .exec(),
        Tweet.countDocuments().exec()
    ]);

    const totalPages = Math.ceil(totalTweets / limit);
    return res.status(200).json(
        new ApiResponse(
            200,
            {
                tweets,
                pagination: {
                    page,
                    limit,
                    totalItems: totalTweets,
                    totalPages,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1 && totalPages > 0
                }
            },
            "Tweets retrieved successfully"
        )
    );
});

export const getTweetById = asyncHandler(async (req, res) => {
    const { tweetId } = req.params;
    if (!isObjectId(tweetId)) {
        throw new ApiError(400, "Invalid tweet ID");
    }

    const tweet = await Tweet.findById(tweetId)
        .populate("owner", publicOwnerFields)
        .lean()
        .exec();

    if (!tweet) {
        throw new ApiError(404, "Tweet not found");
    }

    return res.status(200).json(
        new ApiResponse(200, tweet, "Tweet retrieved successfully")
    );
});

export const updateTweet = asyncHandler(async (req, res) => {
    const { tweetId } = req.params;
    if (!isObjectId(tweetId)) {
        throw new ApiError(400, "Invalid tweet ID");
    }

    const body = req.body ?? {};
    if (
        Object.keys(body).length !== 1
        || !Object.hasOwn(body, "content")
    ) {
        throw new ApiError(400, "Only tweet content can be updated");
    }
    const content = validateContent(body.content);

    const tweet = await Tweet.findOneAndUpdate(
        { _id: tweetId, owner: req.user._id },
        { $set: { content } },
        { returnDocument: "after", runValidators: true }
    )
        .populate("owner", publicOwnerFields)
        .lean()
        .exec();

    if (!tweet) {
        throw new ApiError(404, "Tweet not found");
    }

    return res.status(200).json(
        new ApiResponse(200, tweet, "Tweet updated successfully")
    );
});

export const deleteTweet = asyncHandler(async (req, res) => {
    const { tweetId } = req.params;
    if (!isObjectId(tweetId)) {
        throw new ApiError(400, "Invalid tweet ID");
    }

    const tweet = await Tweet.findOneAndDelete({
        _id: tweetId,
        owner: req.user._id
    }).lean().exec();

    if (!tweet) {
        throw new ApiError(404, "Tweet not found");
    }

    let cleanupWarning = false;
    try {
        await Like.deleteMany({ tweet: tweet._id }).exec();
    } catch (error) {
        cleanupWarning = true;
        console.error(
            "Associated tweet-like cleanup failed:",
            error?.name || "UnknownError"
        );
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                tweetId: tweet._id,
                ...(cleanupWarning ? { cleanupWarning: true } : {})
            },
            cleanupWarning
                ? "Tweet deleted; associated like cleanup needs attention"
                : "Tweet and associated likes deleted successfully"
        )
    );
});
