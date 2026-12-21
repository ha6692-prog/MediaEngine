import mongoose from "mongoose";

import { User } from "../models/user.model.js";
import { Video } from "../models/video.model.js";
import { WatchHistory } from "../models/watch-history.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { invalidateVideoCaches } from "../services/cache.service.js";
import {
    decodeCursor,
    encodeCursor
} from "../utils/cursorPagination.js";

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

export const recordPlaybackProgress = asyncHandler(async (req, res) => {
    const { videoId } = req.params;
    if (!isObjectId(videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const progress = req.body?.progress;
    if (typeof progress !== "number" || !Number.isFinite(progress) || progress < 0) {
        throw new ApiError(400, "progress must be a non-negative number of seconds");
    }

    const videoObjectId = new mongoose.Types.ObjectId(videoId);
    const video = await Video.findOne({
        _id: videoObjectId,
        isPublished: true
    })
        .select("duration")
        .lean()
        .exec();

    if (!video) {
        throw new ApiError(404, "Published video not found");
    }
    if (progress > video.duration) {
        throw new ApiError(400, "progress cannot exceed the video duration");
    }

    const userObjectId = new mongoose.Types.ObjectId(req.user._id);
    const historyFilter = {
        user: userObjectId,
        video: videoObjectId
    };
    const lastWatchedAt = new Date();
    const progressUpdate = {
        $set: {
            progress,
            lastWatchedAt
        },
        $setOnInsert: historyFilter
    };

    let isInitialView = false;
    try {
        const result = await WatchHistory.updateOne(
            historyFilter,
            progressUpdate,
            { upsert: true, runValidators: true }
        ).exec();
        isInitialView = result.upsertedCount === 1;
    } catch (error) {
        if (error?.code !== 11000) {
            throw error;
        }

        await WatchHistory.updateOne(
            historyFilter,
            {
                $set: {
                    progress,
                    lastWatchedAt
                }
            },
            { runValidators: true }
        ).exec();
    }

    if (isInitialView) {
        const viewUpdate = await Video.updateOne(
            { _id: videoObjectId },
            { $inc: { views: 1 } }
        ).exec();

        if (viewUpdate.modifiedCount > 0) {
            await invalidateVideoCaches(videoObjectId.toString());
        }
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                videoId: videoObjectId,
                progress,
                lastWatchedAt,
                isInitialView
            },
            "Playback progress recorded"
        )
    );
});

export const getWatchHistory = asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    if (req.query.cursor !== undefined) {
        const cursor = decodeCursor(req.query.cursor);
        const rows = await WatchHistory.aggregate([
            {
                $match: {
                    user: new mongoose.Types.ObjectId(req.user._id),
                    $or: [
                        { lastWatchedAt: { $lt: cursor.createdAt } },
                        {
                            lastWatchedAt: cursor.createdAt,
                            _id: { $lt: cursor._id }
                        }
                    ]
                }
            },
            { $sort: { lastWatchedAt: -1, _id: -1 } },
            { $limit: limit + 1 },
            {
                $lookup: {
                    from: Video.collection.name,
                    localField: "video",
                    foreignField: "_id",
                    as: "video"
                }
            },
            { $unwind: "$video" },
            { $match: { "video.isPublished": true } },
            {
                $lookup: {
                    from: User.collection.name,
                    localField: "video.owner",
                    foreignField: "_id",
                    as: "owner"
                }
            },
            { $unwind: { path: "$owner", preserveNullAndEmptyArrays: true } },
            {
                $project: {
                    _id: 1,
                    progress: 1,
                    lastWatchedAt: 1,
                    video: {
                        _id: "$video._id",
                        title: "$video.title",
                        description: "$video.description",
                        videoFile: "$video.videoFile",
                        thumbnail: "$video.thumbnail",
                        duration: "$video.duration",
                        views: "$video.views",
                        owner: {
                            _id: "$owner._id",
                            username: "$owner.username",
                            fullName: "$owner.fullName",
                            avatar: "$owner.avatar"
                        }
                    }
                }
            }
        ]).exec();
        const hasNextPage = rows.length > limit;
        const history = rows.slice(0, limit);
        const nextCursor = hasNextPage
            ? encodeCursor({
                createdAt: history.at(-1).lastWatchedAt,
                _id: history.at(-1)._id
            })
            : null;
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    history,
                    pagination: {
                        limit,
                        mode: "cursor",
                        hasNextPage,
                        nextCursor
                    }
                },
                "Watch history retrieved successfully"
            )
        );
    }
    const basePipeline = [
        {
            $match: {
                user: new mongoose.Types.ObjectId(req.user._id)
            }
        },
        {
            $lookup: {
                from: Video.collection.name,
                localField: "video",
                foreignField: "_id",
                as: "video"
            }
        },
        { $unwind: "$video" },
        { $match: { "video.isPublished": true } }
    ];

    const [history, countResult] = await Promise.all([
        WatchHistory.aggregate([
            ...basePipeline,
            { $sort: { lastWatchedAt: -1, _id: -1 } },
            { $skip: skip },
            { $limit: limit },
            {
                $lookup: {
                    from: User.collection.name,
                    localField: "video.owner",
                    foreignField: "_id",
                    as: "owner"
                }
            },
            {
                $unwind: {
                    path: "$owner",
                    preserveNullAndEmptyArrays: true
                }
            },
            {
                $project: {
                    _id: 1,
                    progress: 1,
                    lastWatchedAt: 1,
                    video: {
                        _id: "$video._id",
                        title: "$video.title",
                        description: "$video.description",
                        videoFile: "$video.videoFile",
                        thumbnail: "$video.thumbnail",
                        duration: "$video.duration",
                        views: "$video.views",
                        owner: {
                            _id: "$owner._id",
                            username: "$owner.username",
                            fullName: "$owner.fullName",
                            avatar: "$owner.avatar"
                        }
                    }
                }
            }
        ]).exec(),
        WatchHistory.aggregate([
            ...basePipeline,
            { $count: "totalItems" }
        ]).exec()
    ]);

    const totalItems = countResult[0]?.totalItems ?? 0;
    const totalPages = Math.ceil(totalItems / limit);

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                history,
                pagination: {
                    page,
                    limit,
                    totalItems,
                    totalPages,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1 && totalPages > 0
                }
            },
            "Watch history retrieved successfully"
        )
    );
});
