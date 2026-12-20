import mongoose from "mongoose";

import { Video } from "../models/video.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
    getCache,
    getCacheVersion,
    invalidateVideoCaches,
    setCache
} from "../services/cache.service.js";
import {
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoListCacheKey
} from "../utils/cacheKeys.js";
import { deleteFromCloudinary } from "../utils/cloudinary.js";

const publicOwnerFields = "username fullName avatar";
const VIDEO_LIST_CACHE_TTL_SECONDS = 30;
const allowedSortFields = new Set([
    "createdAt",
    "duration",
    "title",
    "views"
]);

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isObjectId = (value) =>
    typeof value === "string"
    && /^[a-f\d]{24}$/i.test(value)
    && mongoose.Types.ObjectId.isValid(value);

const getCloudinaryPublicId = (assetUrl, resourceType) => {
    if (typeof assetUrl !== "string") {
        return undefined;
    }

    let url;
    try {
        url = new URL(assetUrl);
    } catch {
        return undefined;
    }

    if (url.hostname !== "res.cloudinary.com") {
        return undefined;
    }

    const segments = url.pathname.split("/").filter(Boolean);
    const uploadIndex = segments.findIndex(
        (segment, index) =>
            segment === resourceType && segments[index + 1] === "upload"
    );
    if (uploadIndex === -1) {
        return undefined;
    }

    const versionIndex = segments.findIndex(
        (segment, index) => index > uploadIndex + 1 && /^v\d+$/.test(segment)
    );
    if (versionIndex === -1 || versionIndex === segments.length - 1) {
        return undefined;
    }

    const publicIdSegments = segments.slice(versionIndex + 1);
    try {
        for (let index = 0; index < publicIdSegments.length; index += 1) {
            publicIdSegments[index] = decodeURIComponent(publicIdSegments[index]);
        }
    } catch {
        return undefined;
    }

    const lastSegment = publicIdSegments[publicIdSegments.length - 1];
    const extensionIndex = lastSegment.lastIndexOf(".");
    if (extensionIndex > 0) {
        publicIdSegments[publicIdSegments.length - 1] =
            lastSegment.slice(0, extensionIndex);
    }

    const publicId = publicIdSegments.join("/");
    return publicId || undefined;
};

const populatePublicOwner = (query) =>
    query.populate({
        path: "owner",
        select: publicOwnerFields
    });

export const getAllVideos = asyncHandler(async (req, res) => {
    const {
        page: pageParam = "1",
        limit: limitParam = "10",
        query: searchParam,
        sortBy: sortByParam = "createdAt",
        sortType: sortTypeParam = "desc",
        userId
    } = req.query;

    const page = typeof pageParam === "string" && /^\d+$/.test(pageParam)
        ? Number(pageParam)
        : NaN;
    const limit = typeof limitParam === "string" && /^\d+$/.test(limitParam)
        ? Number(limitParam)
        : NaN;
    if (
        !Number.isSafeInteger(page)
        || page < 1
        || !Number.isSafeInteger(limit)
        || limit < 1
        || limit > 100
    ) {
        throw new ApiError(400, "Page must be positive and limit must be between 1 and 100");
    }

    if (
        typeof sortByParam !== "string"
        || !allowedSortFields.has(sortByParam)
    ) {
        throw new ApiError(400, "Unsupported sortBy field");
    }

    const sortType = typeof sortTypeParam === "string"
        ? sortTypeParam.toLowerCase()
        : "";
    if (!["asc", "desc", "1", "-1"].includes(sortType)) {
        throw new ApiError(400, "sortType must be asc, desc, 1, or -1");
    }

    if (searchParam !== undefined && typeof searchParam !== "string") {
        throw new ApiError(400, "query must be a string");
    }
    if (typeof searchParam === "string" && searchParam.length > 200) {
        throw new ApiError(400, "query cannot exceed 200 characters");
    }

    if (userId !== undefined && !isObjectId(userId)) {
        throw new ApiError(400, "userId must be a valid MongoDB ObjectId");
    }

    const filter = { isPublished: true };
    if (searchParam?.trim()) {
        const searchExpression = new RegExp(escapeRegex(searchParam.trim()), "i");
        filter.$or = [
            { title: searchExpression },
            { description: searchExpression }
        ];
    }
    if (userId) {
        filter.owner = new mongoose.Types.ObjectId(userId);
    }

    const sort = {
        [sortByParam]: sortType === "asc" || sortType === "1" ? 1 : -1,
        _id: -1
    };
    const sortDirection = sort[sortByParam];
    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) {
        throw new ApiError(400, "Requested page is too large");
    }

    const cacheableDefaultFeed =
        page === 1
        && limit === 10
        && !searchParam?.trim()
        && sortByParam === "createdAt"
        && sortDirection === -1
        && userId === undefined;
    let cacheKey = null;
    if (cacheableDefaultFeed) {
        const cacheVersion = await getCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY);
        if (cacheVersion !== null) {
            cacheKey = videoListCacheKey(
                { page, limit, sortBy: sortByParam, sortDirection },
                cacheVersion
            );

            const cachedData = await getCache(cacheKey);
            if (cachedData !== null) {
                res.setHeader("X-Cache", "HIT");
                return res.status(200).json(
                    new ApiResponse(200, cachedData, "Videos retrieved successfully")
                );
            }
        }
    }

    const [videos, totalVideos] = await Promise.all([
        populatePublicOwner(
            Video.find(filter)
                .sort(sort)
                .skip(skip)
                .limit(limit)
        ).lean().exec(),
        Video.countDocuments(filter).exec()
    ]);

    const totalPages = Math.ceil(totalVideos / limit);
    const responseData = {
        videos,
        pagination: {
            page,
            limit,
            totalVideos,
            totalPages,
            hasNextPage: page < totalPages,
            hasPreviousPage: page > 1 && totalPages > 0
        }
    };

    const cacheStored = cacheKey !== null
        && await setCache(
            cacheKey,
            responseData,
            VIDEO_LIST_CACHE_TTL_SECONDS
        );
    res.setHeader("X-Cache", cacheStored ? "MISS" : "BYPASS");

    return res.status(200).json(
        new ApiResponse(
            200,
            responseData,
            "Videos retrieved successfully"
        )
    );
});

export const getVideoById = asyncHandler(async (req, res) => {
    const { videoId } = req.params;
    if (!isObjectId(videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    res.setHeader("X-Cache", "BYPASS");

    const video = await populatePublicOwner(
        Video.findOne({ _id: videoId, isPublished: true })
    ).lean().exec();

    if (!video) {
        throw new ApiError(404, "Published video not found");
    }

    return res.status(200).json(
        new ApiResponse(200, video, "Video retrieved successfully")
    );
});

export const updateVideo = asyncHandler(async (req, res) => {
    const { videoId } = req.params;
    if (!isObjectId(videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const body = req.body ?? {};
    const fields = Object.keys(body);
    if (
        fields.length === 0
        || fields.some((field) => !["title", "description"].includes(field))
    ) {
        throw new ApiError(400, "Only title and description can be updated");
    }

    const updates = {};
    for (const field of fields) {
        if (typeof body[field] !== "string" || !body[field].trim()) {
            throw new ApiError(400, `${field} must be a non-empty string`);
        }
        updates[field] = body[field].trim();
    }

    const video = await populatePublicOwner(
        Video.findOneAndUpdate(
            { _id: videoId, owner: req.user._id },
            { $set: updates },
            { new: true, runValidators: true }
        )
    ).lean().exec();

    if (!video) {
        throw new ApiError(404, "Video not found");
    }

    await invalidateVideoCaches(videoId);

    return res.status(200).json(
        new ApiResponse(200, video, "Video updated successfully")
    );
});

export const deleteVideo = asyncHandler(async (req, res) => {
    const { videoId } = req.params;
    if (!isObjectId(videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const video = await Video.findOneAndDelete({
        _id: videoId,
        owner: req.user._id
    }).lean().exec();

    if (!video) {
        throw new ApiError(404, "Video not found");
    }

    await invalidateVideoCaches(videoId);

    const assets = [
        {
            name: "video",
            publicId: video.videoFilePublicId
                || getCloudinaryPublicId(video.videoFile, "video"),
            resourceType: "video"
        },
        {
            name: "thumbnail",
            publicId: video.thumbnailPublicId
                || getCloudinaryPublicId(video.thumbnail, "image"),
            resourceType: "image"
        }
    ];

    const cleanupResults = await Promise.allSettled(
        assets.map((asset) =>
            asset.publicId
                ? deleteFromCloudinary(asset.publicId, asset.resourceType)
                : Promise.reject(new Error(`${asset.name} public ID is unavailable`))
        )
    );

    const failedCleanup = cleanupResults.flatMap((result, index) => {
        const successfulDeletion =
            result.status === "fulfilled" && result.value?.result === "ok";
        return successfulDeletion ? [] : [assets[index].name];
    });

    if (failedCleanup.length > 0) {
        console.error(
            "Cloudinary cleanup failed after video deletion:",
            failedCleanup.join(", ")
        );
        throw new ApiError(
            502,
            `Video was deleted, but Cloudinary cleanup failed for: ${failedCleanup.join(", ")}`
        );
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            { _id: video._id },
            "Video and Cloudinary assets deleted successfully"
        )
    );
});

export const togglePublishStatus = asyncHandler(async (req, res) => {
    const { videoId } = req.params;
    if (!isObjectId(videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const body = req.body ?? {};
    if (
        Object.keys(body).length !== 1
        || typeof body.isPublished !== "boolean"
    ) {
        throw new ApiError(400, "isPublished must be an explicit boolean");
    }

    const video = await populatePublicOwner(
        Video.findOneAndUpdate(
            { _id: videoId, owner: req.user._id },
            { $set: { isPublished: body.isPublished } },
            { new: true, runValidators: true }
        )
    ).lean().exec();

    if (!video) {
        throw new ApiError(404, "Video not found");
    }

    await invalidateVideoCaches(videoId);

    return res.status(200).json(
        new ApiResponse(200, video, "Video publication status updated")
    );
});
