import mongoose from "mongoose";
import { Video } from "../models/video.model.js";
import {
    getCacheVersion,
    getOrSetCache
} from "./cache.service.js";
import {
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoDetailCacheKey
} from "../utils/cacheKeys.js";
import { recordCacheOperation } from "../utils/metrics.js";

const publicOwnerFields = "username fullName avatar";

export const prewarmPopularPublicVideos = async (videoIds) => {
    if (
        !Array.isArray(videoIds)
        || videoIds.length < 1
        || videoIds.length > 100
        || videoIds.some((id) =>
            typeof id !== "string"
            || !/^[a-f\d]{24}$/i.test(id)
            || !mongoose.Types.ObjectId.isValid(id)
        )
    ) {
        throw new TypeError("Pass between 1 and 100 valid popular video IDs");
    }

    const version = await getCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY);
    if (version === null) {
        throw new Error("Cannot prewarm videos while Redis cache is unavailable");
    }

    const uniqueIds = [...new Set(videoIds.map((id) => id.toLowerCase()))];
    const results = await Promise.all(uniqueIds.map((id) =>
        getOrSetCache(
            videoDetailCacheKey(id, version),
            () => Video.findOne({
                _id: new mongoose.Types.ObjectId(id),
                isPublished: true
            })
                .populate({ path: "owner", select: publicOwnerFields })
                .lean()
                .exec(),
            60,
            {
                cacheNullSeconds: 2,
                staleWhileRevalidateSeconds: 30
            }
        )
    ));
    const warmedCount = results.filter(({ value }) => value !== null).length;
    recordCacheOperation("prewarm");
    return { requested: uniqueIds.length, warmed: warmedCount };
};
