import mongoose from "mongoose";

import { Playlist } from "../models/playlist.model.js";
import { Video } from "../models/video.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const maximumPageSize = 100;
const maximumVideosPerPlaylist = 500;
const publicOwnerFields = "username fullName avatar";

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

const validateName = (name) => {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
        throw new ApiError(400, "Playlist name must be between 1 and 100 characters");
    }
    return name.trim();
};

const validateDescription = (description) => {
    if (description === undefined) {
        return undefined;
    }
    if (typeof description !== "string" || description.length > 1000) {
        throw new ApiError(400, "Playlist description cannot exceed 1000 characters");
    }
    return description.trim();
};

const populatePlaylistVideos = (query) =>
    query.populate({
        path: "videos",
        match: { isPublished: true },
        select: "title description thumbnail videoFile duration views createdAt owner",
        populate: {
            path: "owner",
            select: publicOwnerFields
        }
    });

export const createPlaylist = asyncHandler(async (req, res) => {
    const body = req.body ?? {};
    if (
        Object.keys(body).some((field) => !["name", "description"].includes(field))
        || !Object.hasOwn(body, "name")
    ) {
        throw new ApiError(400, "Only name and description are accepted");
    }

    const playlistData = {
        name: validateName(body.name),
        owner: req.user._id
    };
    const description = validateDescription(body.description);
    if (description !== undefined) {
        playlistData.description = description;
    }

    const playlist = await Playlist.create(playlistData);
    return res.status(201).json(
        new ApiResponse(201, playlist, "Playlist created successfully")
    );
});

export const getUserPlaylists = asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { owner: req.user._id };
    const [playlists, totalPlaylists] = await Promise.all([
        Playlist.find(filter)
            .select("name description createdAt updatedAt")
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .lean()
            .exec(),
        Playlist.countDocuments(filter).exec()
    ]);

    const totalPages = Math.ceil(totalPlaylists / limit);
    return res.status(200).json(
        new ApiResponse(
            200,
            {
                playlists,
                pagination: {
                    page,
                    limit,
                    totalItems: totalPlaylists,
                    totalPages,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1 && totalPages > 0
                }
            },
            "Playlists retrieved successfully"
        )
    );
});

export const getPlaylistById = asyncHandler(async (req, res) => {
    const { playlistId } = req.params;
    if (!isObjectId(playlistId)) {
        throw new ApiError(400, "Invalid playlist ID");
    }

    const playlist = await populatePlaylistVideos(
        Playlist.findOne({ _id: playlistId, owner: req.user._id })
    ).lean().exec();

    if (!playlist) {
        throw new ApiError(404, "Playlist not found");
    }

    return res.status(200).json(
        new ApiResponse(200, playlist, "Playlist retrieved successfully")
    );
});

export const updatePlaylist = asyncHandler(async (req, res) => {
    const { playlistId } = req.params;
    if (!isObjectId(playlistId)) {
        throw new ApiError(400, "Invalid playlist ID");
    }

    const body = req.body ?? {};
    const fields = Object.keys(body);
    if (
        fields.length === 0
        || fields.some((field) => !["name", "description"].includes(field))
    ) {
        throw new ApiError(400, "Only name and description can be updated");
    }

    const updates = {};
    if (Object.hasOwn(body, "name")) {
        updates.name = validateName(body.name);
    }
    if (Object.hasOwn(body, "description")) {
        updates.description = validateDescription(body.description);
    }

    const playlist = await Playlist.findOneAndUpdate(
        { _id: playlistId, owner: req.user._id },
        { $set: updates },
        { returnDocument: "after", runValidators: true }
    ).lean().exec();

    if (!playlist) {
        throw new ApiError(404, "Playlist not found");
    }

    return res.status(200).json(
        new ApiResponse(200, playlist, "Playlist updated successfully")
    );
});

export const deletePlaylist = asyncHandler(async (req, res) => {
    const { playlistId } = req.params;
    if (!isObjectId(playlistId)) {
        throw new ApiError(400, "Invalid playlist ID");
    }

    const playlist = await Playlist.findOneAndDelete({
        _id: playlistId,
        owner: req.user._id
    }).lean().exec();

    if (!playlist) {
        throw new ApiError(404, "Playlist not found");
    }

    return res.status(200).json(
        new ApiResponse(200, { playlistId: playlist._id }, "Playlist deleted successfully")
    );
});

export const addVideoToPlaylist = asyncHandler(async (req, res) => {
    const { playlistId, videoId } = req.params;
    if (!isObjectId(playlistId) || !isObjectId(videoId)) {
        throw new ApiError(400, "Invalid playlist or video ID");
    }

    const videoObjectId = new mongoose.Types.ObjectId(videoId);
    if (!await Video.exists({ _id: videoObjectId, isPublished: true })) {
        throw new ApiError(404, "Published video not found");
    }

    const playlistFilter = {
        _id: playlistId,
        owner: req.user._id,
        $or: [
            { videos: videoObjectId },
            {
                $expr: {
                    $lt: [
                        { $size: { $ifNull: ["$videos", []] } },
                        maximumVideosPerPlaylist
                    ]
                }
            }
        ]
    };

    const playlist = await populatePlaylistVideos(
        Playlist.findOneAndUpdate(
            playlistFilter,
            { $addToSet: { videos: videoObjectId } },
            { returnDocument: "after", runValidators: true }
        )
    ).lean().exec();

    if (!playlist) {
        if (!await Playlist.exists({ _id: playlistId, owner: req.user._id })) {
            throw new ApiError(404, "Playlist not found");
        }
        throw new ApiError(409, "Playlist cannot contain more than 500 videos");
    }

    return res.status(200).json(
        new ApiResponse(200, playlist, "Video added to playlist")
    );
});

export const removeVideoFromPlaylist = asyncHandler(async (req, res) => {
    const { playlistId, videoId } = req.params;
    if (!isObjectId(playlistId) || !isObjectId(videoId)) {
        throw new ApiError(400, "Invalid playlist or video ID");
    }

    const playlist = await populatePlaylistVideos(
        Playlist.findOneAndUpdate(
            { _id: playlistId, owner: req.user._id },
            { $pull: { videos: new mongoose.Types.ObjectId(videoId) } },
            { returnDocument: "after", runValidators: true }
        )
    ).lean().exec();

    if (!playlist) {
        throw new ApiError(404, "Playlist not found");
    }

    return res.status(200).json(
        new ApiResponse(200, playlist, "Video removed from playlist")
    );
});
