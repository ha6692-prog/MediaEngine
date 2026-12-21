import mongoose from "mongoose";

import { Comment } from "../models/comment.model.js";
import { Like } from "../models/like.model.js";
import { Video } from "../models/video.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
    compoundBeforeCursor,
    decodeCursor,
    encodeCursor
} from "../utils/cursorPagination.js";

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
        throw new ApiError(400, "Comment content is required");
    }

    const normalizedContent = content.trim();
    if (!normalizedContent || normalizedContent.length > maximumContentLength) {
        throw new ApiError(
            400,
            `Comment content must be between 1 and ${maximumContentLength} characters`
        );
    }

    return normalizedContent;
};

export const addComment = asyncHandler(async (req, res) => {
    const { videoId } = req.params;
    if (!isObjectId(videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const videoObjectId = new mongoose.Types.ObjectId(videoId);
    if (!await Video.exists({ _id: videoObjectId, isPublished: true })) {
        throw new ApiError(404, "Published video not found");
    }

    const content = validateContent(req.body?.content);
    const comment = await Comment.create({
        content,
        video: videoObjectId,
        owner: req.user._id
    });

    const populatedComment = await Comment.findById(comment._id)
        .populate("owner", publicOwnerFields)
        .lean()
        .exec();

    return res.status(201).json(
        new ApiResponse(201, populatedComment, "Comment added successfully")
    );
});

export const getVideoComments = asyncHandler(async (req, res) => {
    const { videoId } = req.params;
    if (!isObjectId(videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const videoObjectId = new mongoose.Types.ObjectId(videoId);
    if (!await Video.exists({ _id: videoObjectId, isPublished: true })) {
        throw new ApiError(404, "Published video not found");
    }

    const { page, limit, skip } = parsePagination(req.query);
    const filter = { video: videoObjectId };
    if (req.query.cursor !== undefined) {
        if (typeof req.query.cursor !== "string") {
            throw new ApiError(400, "cursor must be a valid pagination cursor");
        }
        const cursor = decodeCursor(req.query.cursor);
        filter.$and = [compoundBeforeCursor(cursor)];
        const rows = await Comment.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit + 1)
            .populate("owner", publicOwnerFields)
            .lean()
            .exec();
        const hasNextPage = rows.length > limit;
        const comments = rows.slice(0, limit);
        const nextCursor = hasNextPage
            ? encodeCursor({
                createdAt: comments.at(-1).createdAt,
                _id: comments.at(-1)._id
            })
            : null;
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    comments,
                    pagination: {
                        limit,
                        mode: "cursor",
                        hasNextPage,
                        nextCursor
                    }
                },
                "Comments retrieved successfully"
            )
        );
    }
    const [comments, totalComments] = await Promise.all([
        Comment.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .populate("owner", publicOwnerFields)
            .lean()
            .exec(),
        Comment.countDocuments(filter).exec()
    ]);

    const totalPages = Math.ceil(totalComments / limit);
    return res.status(200).json(
        new ApiResponse(
            200,
            {
                comments,
                pagination: {
                    page,
                    limit,
                    totalItems: totalComments,
                    totalPages,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1 && totalPages > 0
                }
            },
            "Comments retrieved successfully"
        )
    );
});

export const updateComment = asyncHandler(async (req, res) => {
    const { commentId } = req.params;
    if (!isObjectId(commentId)) {
        throw new ApiError(400, "Invalid comment ID");
    }

    const content = validateContent(req.body?.content);
    if (Object.keys(req.body ?? {}).length !== 1) {
        throw new ApiError(400, "Only comment content can be updated");
    }

    const comment = await Comment.findOneAndUpdate(
        { _id: commentId, owner: req.user._id },
        { $set: { content } },
        { returnDocument: "after", runValidators: true }
    )
        .populate("owner", publicOwnerFields)
        .lean()
        .exec();

    if (!comment) {
        throw new ApiError(404, "Comment not found");
    }

    return res.status(200).json(
        new ApiResponse(200, comment, "Comment updated successfully")
    );
});

export const deleteComment = asyncHandler(async (req, res) => {
    const { commentId } = req.params;
    if (!isObjectId(commentId)) {
        throw new ApiError(400, "Invalid comment ID");
    }

    const comment = await Comment.findOneAndDelete({
        _id: commentId,
        owner: req.user._id
    }).lean().exec();

    if (!comment) {
        throw new ApiError(404, "Comment not found");
    }

    let cleanupWarning = false;
    try {
        await Like.deleteMany({ comment: comment._id }).exec();
    } catch (error) {
        cleanupWarning = true;
        console.error(
            "Associated comment-like cleanup failed:",
            error?.name || "UnknownError"
        );
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                commentId: comment._id,
                ...(cleanupWarning ? { cleanupWarning: true } : {})
            },
            cleanupWarning
                ? "Comment deleted; associated like cleanup needs attention"
                : "Comment and associated likes deleted successfully"
        )
    );
});
