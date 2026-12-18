import mongoose from "mongoose";

import { Comment } from "../models/comment.model.js";
import { Like } from "../models/like.model.js";
import { Subscription } from "../models/subscription.model.js";
import { User } from "../models/user.model.js";
import { Video } from "../models/video.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const dashboardVideoProjection = {
    _id: 1,
    title: 1,
    description: 1,
    thumbnail: 1,
    videoFile: 1,
    duration: 1,
    views: 1,
    isPublished: 1,
    createdAt: 1,
    updatedAt: 1,
    likeCount: 1,
    commentCount: 1
};

const engagementLookupStages = () => [
    {
        $lookup: {
            from: Like.collection.name,
            let: { videoId: "$_id" },
            pipeline: [
                {
                    $match: {
                        video: { $type: "objectId" },
                        $expr: { $eq: ["$video", "$$videoId"] }
                    }
                },
                { $count: "count" }
            ],
            as: "_dashboardLikeCount"
        }
    },
    {
        $lookup: {
            from: Comment.collection.name,
            let: { videoId: "$_id" },
            pipeline: [
                { $match: { $expr: { $eq: ["$video", "$$videoId"] } } },
                { $count: "count" }
            ],
            as: "_dashboardCommentCount"
        }
    }
];

const addEngagementCountFields = () => [
    {
        $addFields: {
            likeCount: {
                $ifNull: [
                    { $arrayElemAt: ["$_dashboardLikeCount.count", 0] },
                    0
                ]
            },
            commentCount: {
                $ifNull: [
                    { $arrayElemAt: ["$_dashboardCommentCount.count", 0] },
                    0
                ]
            }
        }
    }
];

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
        || limit > 100
        || !Number.isSafeInteger((page - 1) * limit)
    ) {
        throw new ApiError(400, "Invalid pagination values");
    }

    return { page, limit, skip: (page - 1) * limit };
};

export const getCreatorStats = asyncHandler(async (req, res) => {
    const creatorId = new mongoose.Types.ObjectId(req.user._id);
    const [stats] = await User.aggregate([
        { $match: { _id: creatorId } },
        {
            $lookup: {
                from: Video.collection.name,
                let: { creatorId: "$_id" },
                pipeline: [
                    { $match: { $expr: { $eq: ["$owner", "$$creatorId"] } } },
                    ...engagementLookupStages(),
                    ...addEngagementCountFields(),
                    {
                        $group: {
                            _id: null,
                            totalUploadedVideos: { $sum: 1 },
                            totalViews: { $sum: { $ifNull: ["$views", 0] } },
                            totalPublishedVideos: {
                                $sum: {
                                    $cond: [
                                        { $eq: ["$isPublished", true] },
                                        1,
                                        0
                                    ]
                                }
                            },
                            totalVideoLikes: { $sum: "$likeCount" },
                            totalVideoComments: { $sum: "$commentCount" }
                        }
                    }
                ],
                as: "_videoStats"
            }
        },
        {
            $lookup: {
                from: Subscription.collection.name,
                let: { creatorId: "$_id" },
                pipeline: [
                    { $match: { $expr: { $eq: ["$channel", "$$creatorId"] } } },
                    { $count: "totalSubscribers" }
                ],
                as: "_subscriberStats"
            }
        },
        {
            $project: {
                _id: 0,
                totalUploadedVideos: {
                    $ifNull: [{ $arrayElemAt: ["$_videoStats.totalUploadedVideos", 0] }, 0]
                },
                totalViews: {
                    $ifNull: [{ $arrayElemAt: ["$_videoStats.totalViews", 0] }, 0]
                },
                totalSubscribers: {
                    $ifNull: [{ $arrayElemAt: ["$_subscriberStats.totalSubscribers", 0] }, 0]
                },
                totalVideoLikes: {
                    $ifNull: [{ $arrayElemAt: ["$_videoStats.totalVideoLikes", 0] }, 0]
                },
                totalVideoComments: {
                    $ifNull: [{ $arrayElemAt: ["$_videoStats.totalVideoComments", 0] }, 0]
                },
                totalPublishedVideos: {
                    $ifNull: [{ $arrayElemAt: ["$_videoStats.totalPublishedVideos", 0] }, 0]
                }
            }
        }
    ]).exec();

    return res.status(200).json(
        new ApiResponse(
            200,
            stats ?? {
                totalUploadedVideos: 0,
                totalViews: 0,
                totalSubscribers: 0,
                totalVideoLikes: 0,
                totalVideoComments: 0,
                totalPublishedVideos: 0
            },
            "Creator dashboard stats retrieved successfully"
        )
    );
});

export const getCreatorVideos = asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const [dashboard] = await Video.aggregate([
        { $match: { owner: new mongoose.Types.ObjectId(req.user._id) } },
        {
            $facet: {
                videos: [
                    { $sort: { createdAt: -1, _id: -1 } },
                    { $skip: skip },
                    { $limit: limit },
                    ...engagementLookupStages(),
                    ...addEngagementCountFields(),
                    { $project: dashboardVideoProjection }
                ],
                metadata: [{ $count: "totalVideos" }]
            }
        }
    ]).exec();

    const totalVideos = dashboard?.metadata[0]?.totalVideos ?? 0;
    const totalPages = Math.ceil(totalVideos / limit);

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                videos: dashboard?.videos ?? [],
                pagination: {
                    page,
                    limit,
                    totalVideos,
                    totalPages,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1 && totalPages > 0
                }
            },
            "Creator videos retrieved successfully"
        )
    );
});

export const getTopVideos = asyncHandler(async (req, res) => {
    const { metric = "views", limit: limitValue = "10" } = req.query;
    const limit = typeof limitValue === "string" && /^\d+$/.test(limitValue)
        ? Number(limitValue)
        : NaN;

    if (!["views", "likes", "comments"].includes(metric)) {
        throw new ApiError(400, "metric must be views, likes, or comments");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw new ApiError(400, "limit must be between 1 and 50");
    }

    const rankField = metric === "views"
        ? "views"
        : metric === "likes"
            ? "likeCount"
            : "commentCount";
    const pipeline = [
        {
            $match: {
                owner: new mongoose.Types.ObjectId(req.user._id),
                isPublished: true
            }
        }
    ];

    if (metric === "views") {
        pipeline.push(
            { $sort: { views: -1, _id: -1 } },
            { $limit: limit }
        );
    }

    pipeline.push(...engagementLookupStages(), ...addEngagementCountFields());

    if (metric !== "views") {
        pipeline.push(
            { $sort: { [rankField]: -1, _id: -1 } },
            { $limit: limit }
        );
    }

    pipeline.push({ $project: dashboardVideoProjection });
    const videos = await Video.aggregate(pipeline).exec();

    return res.status(200).json(
        new ApiResponse(
            200,
            { metric, videos },
            "Top videos retrieved successfully"
        )
    );
});
