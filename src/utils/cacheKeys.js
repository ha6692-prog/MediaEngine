import "dotenv/config";

import { createHash } from "node:crypto";
import { DB_NAME } from "../constants.js";

const databaseName = process.env.MONGODB_DB_NAME?.trim() || DB_NAME;
const CACHE_NAMESPACE = `mediaengine:${databaseName}`;
const VIDEO_LIST_CACHE_VERSION_KEY = `${CACHE_NAMESPACE}:videos:list:version`;

const videoListCacheKey = (filters, version) => {
    const filterHash = createHash("sha256")
        .update(JSON.stringify(filters))
        .digest("hex");

    return `${CACHE_NAMESPACE}:videos:list:v${version}:${filterHash}`;
};

const videoDetailCacheKey = (videoId, version) =>
    `${CACHE_NAMESPACE}:videos:detail:${videoId.toLowerCase()}` +
    (version === undefined ? "" : `:v${version}`);

export {
    CACHE_NAMESPACE,
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoListCacheKey,
    videoDetailCacheKey
};