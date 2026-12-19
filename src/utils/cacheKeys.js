import { createHash } from "node:crypto";

const VIDEO_LIST_CACHE_VERSION_KEY = "videos:list:version";

const videoListCacheKey = (filters, version) => {
    const filterHash = createHash("sha256")
        .update(JSON.stringify(filters))
        .digest("hex");

    return `videos:list:v${version}:${filterHash}`;
};

const videoDetailCacheKey = (videoId) =>
    `videos:detail:${videoId.toLowerCase()}`;

export {
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoListCacheKey,
    videoDetailCacheKey
};