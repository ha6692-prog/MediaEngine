import mongoose from "mongoose";

import {
    VIDEO_PROCESSING_STATUS,
    Video
} from "../models/video.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
    getCache,
    getCacheVersion,
    invalidateVideoCaches,
    setCache,
    getOrSetCache
} from "../services/cache.service.js";
import {
    compoundBeforeCursor,
    createCursorScope,
    decodeCursor,
    encodeCursor
} from "../utils/cursorPagination.js";
import {
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoDetailCacheKey,
    videoListCacheKey
} from "../utils/cacheKeys.js";
import {
    createAuthenticatedCloudinaryUrl,
    deleteFromCloudinary
} from "../utils/cloudinary.js";
import { recordCacheOperation } from "../utils/metrics.js";

const publicOwnerFields = "username fullName avatar";
const VIDEO_LIST_CACHE_TTL_SECONDS = 30;
const allowedSortFields = new Set([
    "createdAt",
    "duration",
    "title",
    "views"
]);
const staleWhileRevalidateSeconds = 30;

const cacheHeaderValue = (cacheStatus) => {
    if (["HIT", "HIT_AFTER_WAIT", "COALESCED", "NEGATIVE_HIT"].includes(cacheStatus)) {
        return "HIT";
    }
    if (cacheStatus === "STALE") return "STALE";
    if (cacheStatus === "BYPASS") return "BYPASS";
    return "MISS";
};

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

const presentPublishedVideo = (video) => {
    const response = { ...video };
    if (video.videoFilePublicId) {
        response.videoFile = createAuthenticatedCloudinaryUrl(
            video.videoFilePublicId,
            "video",
            video.videoFileFormat || "mp4"
        );
    }
    if (video.thumbnailPublicId) {
        response.thumbnail = createAuthenticatedCloudinaryUrl(
            video.thumbnailPublicId,
            "image",
            video.thumbnailFormat || "jpg"
        );
    }
    return response;
};

export const getAllVideos = asyncHandler(async (req, res) => {
    const {
        page: pageParam = "1",
        limit: limitParam = "10",
        query: searchParam,
        sortBy: sortByParam = "createdAt",
        sortType: sortTypeParam = "desc",
        userId,
        cursor: cursorParam,
        pagination: paginationParam = "offset"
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

    if (
        typeof paginationParam !== "string"
        || !["offset", "cursor"].includes(paginationParam)
    ) {
        throw new ApiError(400, "pagination must be offset or cursor");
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

    const useCursor = paginationParam === "cursor" || cursorParam !== undefined;
    if (cursorParam !== undefined && typeof cursorParam !== "string") {
        throw new ApiError(400, "cursor must be a valid pagination cursor");
    }
    if (useCursor && page !== 1) {
        throw new ApiError(400, "Cursor pagination cannot be combined with page");
    }
    if (
        useCursor
        && (
            sortByParam !== "createdAt"
            || !["desc", "-1"].includes(sortType)
        )
    ) {
        throw new ApiError(
            400,
            "Cursor pagination requires createdAt descending sorting"
        );
    }

    const normalizedSearch = searchParam?.trim() || null;
    const filter = { isPublished: true };
    if (normalizedSearch) {
        const searchExpression = new RegExp(escapeRegex(normalizedSearch), "i");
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
    const cursorScope = createCursorScope({
        resource: "public-videos",
        filter: {
            isPublished: true,
            query: normalizedSearch,
            owner: userId?.toLowerCase() ?? null
        },
        sort: { createdAt: -1, _id: -1 }
    });
    let cursor = null;
    if (cursorParam !== undefined) {
        cursor = decodeCursor(cursorParam, cursorScope);
        filter.$and = [
            ...(filter.$and ?? []),
            compoundBeforeCursor(cursor)
        ];
    }

    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) {
        throw new ApiError(400, "Requested page is too large");
    }

    const cacheableDefaultFeed =
        page === 1
        && limit === 10
        && !useCursor
        && !normalizedSearch
        && sortByParam === "createdAt"
        && sortDirection === -1
        && userId === undefined;
    let responseData;

    const loadCursorPage = async () => {
        const rows = await populatePublicOwner(
            Video.find(filter)
                .select(
                    "_id title description videoFile videoFilePublicId " +
                    "videoFileFormat thumbnail thumbnailPublicId thumbnailFormat " +
                    "duration views isPublished owner createdAt"
                )
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit + 1)
        ).lean().exec();
        const hasNextPage = rows.length > limit;
        const videos = rows.slice(0, limit);
        const nextCursor = hasNextPage
            ? encodeCursor({
                createdAt: videos.at(-1).createdAt,
                _id: videos.at(-1)._id
            }, cursorScope)
            : null;
        return {
            videos: videos.map(presentPublishedVideo),
            pagination: {
                limit,
                mode: "cursor",
                hasNextPage,
                nextCursor
            }
        };
    };

    if (useCursor) {
        const cacheableCursorFeed =
            !normalizedSearch
            && userId === undefined
            && sortByParam === "createdAt"
            && sortDirection === -1;
        if (cacheableCursorFeed) {
            const cacheVersion = await getCacheVersion(
                VIDEO_LIST_CACHE_VERSION_KEY
            );
            if (cacheVersion !== null) {
                const cacheKey = videoListCacheKey({
                    mode: "cursor",
                    limit,
                    cursor: cursorParam ?? null,
                    scope: cursorScope
                }, cacheVersion);
                const cached = await getOrSetCache(
                    cacheKey,
                    loadCursorPage,
                    VIDEO_LIST_CACHE_TTL_SECONDS,
                    { staleWhileRevalidateSeconds }
                );
                responseData = cached.value;
                res.setHeader("X-Cache", cacheHeaderValue(cached.cacheStatus));
            }
        }
        if (!responseData) {
            recordCacheOperation("db_fallback");
            responseData = await loadCursorPage();
            res.setHeader("X-Cache", "BYPASS");
        }
    } else if (cacheableDefaultFeed) {
        const cacheVersion = await getCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY);
        if (cacheVersion !== null) {
            const cacheKey = videoListCacheKey(
                { page, limit, sortBy: sortByParam, sortDirection },
                cacheVersion
            );
            const cached = await getOrSetCache(
                cacheKey,
                async () => {
                    const [videos, totalVideos] = await Promise.all([
                        populatePublicOwner(
                            Video.find(filter)
                                .select(
                                    "_id title description videoFile videoFilePublicId " +
                                    "videoFileFormat thumbnail thumbnailPublicId thumbnailFormat " +
                                    "duration views isPublished owner createdAt"
                                )
                                .sort(sort)
                                .limit(limit)
                        ).lean().exec(),
                        Video.countDocuments(filter).exec()
                    ]);
                    const totalPages = Math.ceil(totalVideos / limit);
                    return {
                        videos: videos.map(presentPublishedVideo),
                        pagination: {
                            page,
                            limit,
                            totalVideos,
                            totalPages,
                            hasNextPage: page < totalPages,
                            hasPreviousPage: page > 1 && totalPages > 0
                        }
                    };
                },
                VIDEO_LIST_CACHE_TTL_SECONDS,
                { staleWhileRevalidateSeconds }
            );
            responseData = cached.value;
            res.setHeader("X-Cache", cacheHeaderValue(cached.cacheStatus));
        } else {
            recordCacheOperation("db_fallback");
        }
    }

    if (!responseData) {
        if (!cacheableDefaultFeed) {
            recordCacheOperation("db_fallback");
        }
        const [videos, totalVideos] = await Promise.all([
            populatePublicOwner(
                Video.find(filter)
                    .select(
                        "_id title description videoFile videoFilePublicId " +
                        "videoFileFormat thumbnail thumbnailPublicId thumbnailFormat " +
                        "duration views isPublished owner createdAt"
                    )
                    .sort(sort)
                    .skip(skip)
                    .limit(limit)
            ).lean().exec(),
            Video.countDocuments(filter).exec()
        ]);
        const totalPages = Math.ceil(totalVideos / limit);
        responseData = {
            videos: videos.map(presentPublishedVideo),
            pagination: {
                page,
                limit,
                totalVideos,
                totalPages,
                hasNextPage: page < totalPages,
                hasPreviousPage: page > 1 && totalPages > 0
            }
        };
        res.setHeader("X-Cache", "BYPASS");
    }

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

    const loadPublishedVideo = () => populatePublicOwner(
        Video.findOne({ _id: videoId, isPublished: true })
    ).lean().exec();
    const cacheVersion = await getCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY);
    let video;
    if (cacheVersion === null) {
        recordCacheOperation("db_fallback");
        video = await loadPublishedVideo();
        res.setHeader("X-Cache", "BYPASS");
    } else {
        const cached = await getOrSetCache(
            videoDetailCacheKey(videoId, cacheVersion),
            loadPublishedVideo,
            60,
            {
                cacheNullSeconds: 2,
                staleWhileRevalidateSeconds
            }
        );
        video = cached.value;
        res.setHeader("X-Cache", cacheHeaderValue(cached.cacheStatus));
    }

    if (!video) {
        throw new ApiError(404, "Published video not found");
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            presentPublishedVideo(video),
            "Video retrieved successfully"
        )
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
    })
        .select("+sourceVideoPublicId +videoVariants +hlsStorageId")
        .lean()
        .exec();

    if (!video) {
        throw new ApiError(404, "Video not found");
    }

    await invalidateVideoCaches(videoId);

    const assets = [
        {
            name: "source video",
            publicId: video.sourceVideoPublicId,
            resourceType: "video",
            accessMode: "authenticated"
        },
        {
            name: "video",
            publicId: video.videoFilePublicId
                || getCloudinaryPublicId(video.videoFile, "video"),
            resourceType: "video",
            accessMode: video.videoFilePublicId ? "authenticated" : "upload"
        },
        {
            name: "thumbnail",
            publicId: video.thumbnailPublicId
                || getCloudinaryPublicId(video.thumbnail, "image"),
            resourceType: "image",
            accessMode: video.thumbnailPublicId ? "authenticated" : "upload"
        },
        ...(video.videoVariants ?? []).map((variant) => ({
            name: `${variant.resolution} video variant`,
            publicId: variant.storageId,
            resourceType: "video",
            accessMode: "authenticated"
        }))
    ];

    const uniqueAssets = [
        ...new Map(
            assets
                .filter((asset) => asset.publicId)
                .map((asset) => [
                    `${asset.resourceType}:${asset.publicId}`,
                    asset
                ])
        ).values()
    ];

    const cleanupResults = await Promise.allSettled(
        uniqueAssets.map((asset) =>
            deleteFromCloudinary(asset.publicId, asset.resourceType, {
                accessMode: asset.accessMode
            })
        )
    );

    const failedCleanup = cleanupResults.flatMap((result, index) => {
        const successfulDeletion =
            result.status === "fulfilled" && result.value?.result === "ok";
        return successfulDeletion ? [] : [uniqueAssets[index].name];
    });

    if (video.hlsStorageId) {
        try {
            const { deleteLocalHls } =
                await import("../services/hlsStorage.service.js");
            await deleteLocalHls(video.hlsStorageId);
        } catch (error) {
            console.error(
                "HLS cleanup failed after video deletion:",
                error?.code || error?.name || "UnknownError"
            );
            failedCleanup.push("HLS playlists and segments");
        }
    }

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

    const existing = await Video.findOne({
        _id: videoId,
        owner: req.user._id
    })
        .select("+processingStatus +processingVersion")
        .lean()
        .exec();

    if (!existing) {
        throw new ApiError(404, "Video not found");
    }
    const processingVersion = Number.isSafeInteger(existing.processingVersion)
        ? existing.processingVersion
        : 0;
    if (
        body.isPublished
        && processingVersion > 0
        && ![
            VIDEO_PROCESSING_STATUS.READY,
            VIDEO_PROCESSING_STATUS.SIMULATED
        ].includes(existing.processingStatus)
    ) {
        throw new ApiError(409, "Video must finish processing before publication");
    }

    const video = await populatePublicOwner(
        Video.findOneAndUpdate(
            {
                _id: videoId,
                owner: req.user._id,
                ...(existing.processingVersion === undefined
                    ? { processingVersion: { $exists: false } }
                    : { processingVersion })
            },
            { $set: { isPublished: body.isPublished } },
            { returnDocument: "after", runValidators: true }
        )
    ).lean().exec();
    if (!video) {
        throw new ApiError(409, "Video processing state changed; try again");
    }

    await invalidateVideoCaches(videoId);

    return res.status(200).json(
        new ApiResponse(200, video, "Video publication status updated")
    );
});
