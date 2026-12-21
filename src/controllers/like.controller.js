import mongoose from "mongoose";

import { Comment } from "../models/comment.model.js";
import { Like } from "../models/like.model.js";
import { Tweet } from "../models/tweet.model.js";
import { User } from "../models/user.model.js";
import { Video } from "../models/video.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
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

const targetDefinitions = Object.freeze({
    video: {
        field: "video",
        exists: async (targetId) =>
            Boolean(await Video.exists({ _id: targetId, isPublished: true }))
    },
    comment: {
        field: "comment",
        exists: async (targetId) => {
            const comment = await Comment.findById(targetId)
                .select("video")
                .lean()
                .exec();
            if (!comment) {
                return false;
            }
            return Boolean(
                await Video.exists({ _id: comment.video, isPublished: true })
            );
        }
    },
    tweet: {
        field: "tweet",
        exists: async (targetId) =>
            Boolean(await Tweet.exists({ _id: targetId }))
    }
});

export const setLikeState = asyncHandler(async (req, res) => {
    const { targetType, targetId } = req.params;
    const definition = targetDefinitions[targetType];
    if (!definition) {
        throw new ApiError(400, "Unsupported like target type");
    }
    if (!isObjectId(targetId)) {
        throw new ApiError(400, "Invalid target ID");
    }

    const body = req.body ?? {};
    if (
        Object.keys(body).length !== 1
        || typeof body.isLiked !== "boolean"
    ) {
        throw new ApiError(400, "isLiked must be an explicit boolean");
    }

    const targetObjectId = new mongoose.Types.ObjectId(targetId);
    if (!await definition.exists(targetObjectId)) {
        throw new ApiError(404, "Like target not found or not publicly visible");
    }

    const filter = {
        [definition.field]: targetObjectId,
        likedBy: req.user._id
    };

    if (body.isLiked) {
        try {
            await Like.findOneAndUpdate(
                filter,
                { $setOnInsert: filter },
                { upsert: true, setDefaultsOnInsert: true }
            );
        } catch (error) {
            if (error?.code !== 11000) {
                throw error;
            }

            if (!await Like.exists(filter)) {
                throw new ApiError(409, "Like changed concurrently; please retry");
            }
        }
    } else {
        await Like.deleteOne(filter);
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            { targetType, targetId: targetObjectId, isLiked: body.isLiked },
            body.isLiked ? "Target liked" : "Target unliked"
        )
    );
});

export const getLikedVideos = asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const basePipeline = [
        {
            $match: {
                likedBy: new mongoose.Types.ObjectId(req.user._id),
                video: { $type: "objectId" }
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

    if (req.query.cursor !== undefined) {
        const cursor = decodeCursor(req.query.cursor);
        const rows = await Like.aggregate([
            ...basePipeline.slice(0, 1),
            {
                $match: {
                    $or: [
                        { createdAt: { $lt: cursor.createdAt } },
                        { createdAt: cursor.createdAt, _id: { $lt: cursor._id } }
                    ]
                }
            },
            ...basePipeline.slice(1),
            { $sort: { createdAt: -1, _id: -1 } },
            { $limit: limit + 1 },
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
                    createdAt: 1,
                    video: {
                        _id: "$video._id",
                        videoFile: "$video.videoFile",
                        thumbnail: "$video.thumbnail",
                        title: "$video.title",
                        description: "$video.description",
                        duration: "$video.duration",
                        views: "$video.views",
                        createdAt: "$video.createdAt",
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
        const videos = rows.slice(0, limit);
        const nextCursor = hasNextPage
            ? encodeCursor({
                createdAt: videos.at(-1).createdAt,
                _id: videos.at(-1)._id
            })
            : null;
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    videos,
                    pagination: {
                        limit,
                        mode: "cursor",
                        hasNextPage,
                        nextCursor
                    }
                },
                "Liked videos retrieved successfully"
            )
        );
    }

    const [likedVideos, countResult] = await Promise.all([
        Like.aggregate([
            ...basePipeline,
            { $sort: { createdAt: -1, _id: -1 } },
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
                    createdAt: 1,
                    video: {
                        _id: "$video._id",
                        videoFile: "$video.videoFile",
                        thumbnail: "$video.thumbnail",
                        title: "$video.title",
                        description: "$video.description",
                        duration: "$video.duration",
                        views: "$video.views",
                        createdAt: "$video.createdAt",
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
        Like.aggregate([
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
                videos: likedVideos,
                pagination: {
                    page,
                    limit,
                    totalItems,
                    totalPages,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1 && totalPages > 0
                }
            },
            "Liked videos retrieved successfully"
        )
    );
});
