import { unlink } from "node:fs/promises";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

import { User } from "../models/user.model.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
    deleteFromCloudinary,
    uploadOnCloudinary
} from "../utils/cloudinary.js";

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const usernamePattern = /^[a-z0-9_]{3,30}$/;
const allowedAccountFields = new Set(["fullName", "email"]);

export const accessTokenCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: 15 * 60 * 1000
};

export const refreshTokenCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: 7 * 24 * 60 * 60 * 1000
};

const clearAuthCookies = (res) => {
    const clearOptions = {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict"
    };

    res.clearCookie("accessToken", clearOptions);
    res.clearCookie("refreshToken", clearOptions);
};

const setAuthCookies = (res, accessToken, refreshToken) => {
    res.cookie("accessToken", accessToken, accessTokenCookieOptions);
    res.cookie("refreshToken", refreshToken, refreshTokenCookieOptions);
};

const getCookieValue = (req, name) => {
    const directValue = req.cookies?.[name];
    if (typeof directValue === "string" && directValue) {
        return directValue;
    }

    const cookieHeader = req.headers?.cookie;
    if (typeof cookieHeader !== "string") {
        return undefined;
    }

    for (const cookie of cookieHeader.split(";")) {
        const separatorIndex = cookie.indexOf("=");
        if (separatorIndex === -1) {
            continue;
        }

        const key = cookie.slice(0, separatorIndex).trim();
        if (key === name) {
            const value = cookie.slice(separatorIndex + 1).trim();
            try {
                return decodeURIComponent(value);
            } catch {
                return value;
            }
        }
    }

    return undefined;
};

const isValidPassword = (password) =>
    typeof password === "string"
    && Array.from(password).length >= 8
    && Buffer.byteLength(password, "utf8") <= 72;

const rollbackCloudinaryUpload = async (publicId) => {
    try {
        await deleteFromCloudinary(publicId, "image");
    } catch (error) {
        console.error(
            "Cloudinary replacement rollback failed:",
            error?.name || "UnknownError"
        );
    }
};

const replaceUserImage = async ({ req, urlField, publicIdField }) => {
    const file = req.file;
    if (!file?.path) {
        throw new ApiError(400, "An image file is required");
    }

    const uploadedImage = await uploadOnCloudinary(file.path);
    if (
        uploadedImage?.resource_type !== "image"
        || typeof uploadedImage.secure_url !== "string"
        || !uploadedImage.secure_url.startsWith("https://")
        || typeof uploadedImage.public_id !== "string"
        || !uploadedImage.public_id
    ) {
        if (typeof uploadedImage?.public_id === "string" && uploadedImage.public_id) {
            await rollbackCloudinaryUpload(uploadedImage.public_id);
        }
        throw new ApiError(502, "Cloudinary did not return a valid image");
    }

    let previousUser;
    try {
        previousUser = await User.findOneAndUpdate(
            { _id: req.user._id },
            {
                $set: {
                    [urlField]: uploadedImage.secure_url,
                    [publicIdField]: uploadedImage.public_id
                }
            },
            {
                new: false,
                runValidators: true
            }
        );

        if (!previousUser) {
            throw new ApiError(404, "User not found");
        }
    } catch (error) {
        await rollbackCloudinaryUpload(uploadedImage.public_id);
        throw error;
    }

    let cleanupWarning = false;
    const previousPublicId = previousUser[publicIdField];
    if (previousPublicId && previousPublicId !== uploadedImage.public_id) {
        try {
            await deleteFromCloudinary(previousPublicId, "image");
        } catch (error) {
            cleanupWarning = true;
            console.error(
                "Previous Cloudinary image cleanup failed:",
                error?.name || "UnknownError"
            );
        }
    }

    return {
        imageUrl: uploadedImage.secure_url,
        cleanupWarning
    };
};

export const registerUser = asyncHandler(async (req, res) => {
    const temporaryFilePaths = Object.values(req.files ?? {})
        .flat()
        .map((file) => file.path)
        .filter((filePath) => typeof filePath === "string");
    const uploadedCloudAssets = [];
    let userCreated = false;
    let responsePayload;

    try {
        const { fullName, username, email, password } = req.body ?? {};
        const requiredFields = [fullName, username, email, password];

        if (requiredFields.some(
            (field) => typeof field !== "string" || !field.trim()
        )) {
            throw new ApiError(400, "All fields are required");
        }

        const normalizedUsername = username.trim().toLowerCase();
        const normalizedEmail = email.trim().toLowerCase();

        if (!emailPattern.test(normalizedEmail)) {
            throw new ApiError(400, "A valid email address is required");
        }

        if (!usernamePattern.test(normalizedUsername)) {
            throw new ApiError(
                400,
                "Username must be 3-30 lowercase letters, numbers, or underscores"
            );
        }

        if (
            Array.from(password).length < 8 ||
            Buffer.byteLength(password, "utf8") > 72
        ) {
            throw new ApiError(
                400,
                "Password must be at least 8 characters and no more than 72 UTF-8 bytes"
            );
        }

        const avatarFilePath = req.files?.avatar?.[0]?.path;
        const coverImageFilePath = req.files?.coverImage?.[0]?.path;

        if (!avatarFilePath) {
            throw new ApiError(400, "An avatar image is required");
        }

        const existingUser = await User.findOne({
            $or: [
                { username: normalizedUsername },
                { email: normalizedEmail }
            ]
        });

        if (existingUser) {
            throw new ApiError(
                409,
                "A user with that username or email already exists"
            );
        }

        const avatarUpload = await uploadOnCloudinary(avatarFilePath);
        if (avatarUpload?.public_id) {
            uploadedCloudAssets.push({
                publicId: avatarUpload.public_id,
                resourceType: avatarUpload.resource_type || "image"
            });
        }

        if (
            avatarUpload?.resource_type !== "image" ||
            typeof avatarUpload.secure_url !== "string" ||
            !avatarUpload.secure_url.startsWith("https://") ||
            typeof avatarUpload.public_id !== "string" ||
            !avatarUpload.public_id
        ) {
            throw new ApiError(502, "Cloudinary did not return a valid avatar image");
        }

        let coverImageUpload;
        if (coverImageFilePath) {
            coverImageUpload = await uploadOnCloudinary(coverImageFilePath);
            if (coverImageUpload?.public_id) {
                uploadedCloudAssets.push({
                    publicId: coverImageUpload.public_id,
                    resourceType: coverImageUpload.resource_type || "image"
                });
            }

            if (
                coverImageUpload?.resource_type !== "image" ||
                typeof coverImageUpload.secure_url !== "string" ||
                !coverImageUpload.secure_url.startsWith("https://") ||
                typeof coverImageUpload.public_id !== "string" ||
                !coverImageUpload.public_id
            ) {
                throw new ApiError(502, "Cloudinary did not return a valid cover image");
            }
        }

        const userData = {
            fullName: fullName.trim(),
            username: normalizedUsername,
            email: normalizedEmail,
            password,
            avatar: avatarUpload.secure_url,
            avatarPublicId: avatarUpload.public_id
        };

        if (coverImageUpload) {
            userData.coverImage = coverImageUpload.secure_url;
            userData.coverImagePublicId = coverImageUpload.public_id;
        }

        const createdUser = await User.create(userData);
        userCreated = true;

        responsePayload = new ApiResponse(
            201,
            {
                _id: createdUser._id,
                fullName: createdUser.fullName,
                username: createdUser.username,
                email: createdUser.email,
                avatar: createdUser.avatar,
                coverImage: createdUser.coverImage,
                createdAt: createdUser.createdAt,
                updatedAt: createdUser.updatedAt
            },
            "User registered successfully"
        );
    } finally {
        for (const filePath of temporaryFilePaths) {
            try {
                await unlink(filePath);
            } catch (error) {
                if (error?.code !== "ENOENT") {
                    console.warn(
                        "Registration temporary-file cleanup failed:",
                        error?.code || error?.name || "UnknownError"
                    );
                }
            }
        }

        if (!userCreated) {
            for (const asset of uploadedCloudAssets) {
                try {
                    await deleteFromCloudinary(asset.publicId, asset.resourceType);
                } catch (error) {
                    console.error(
                        "Registration Cloudinary cleanup failed:",
                        error?.name || "UnknownError"
                    );
                }
            }
        }
    }

    return res.status(201).json(responsePayload);
});

export const getCurrentUser = asyncHandler(async (req, res) => {
    const user = req.user;

    if (!user) {
        throw new ApiError(401, "Authentication required");
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                _id: user._id,
                fullName: user.fullName,
                username: user.username,
                email: user.email,
                avatar: user.avatar,
                coverImage: user.coverImage,
                createdAt: user.createdAt,
                updatedAt: user.updatedAt
            },
            "Current user retrieved successfully"
        )
    );
});

export const changeCurrentPassword = asyncHandler(async (req, res) => {
    const { oldPassword, newPassword } = req.body ?? {};

    if (typeof oldPassword !== "string" || !oldPassword) {
        throw new ApiError(400, "Old password is required");
    }

    if (!isValidPassword(newPassword)) {
        throw new ApiError(
            400,
            "New password must be at least 8 characters and no more than 72 UTF-8 bytes"
        );
    }

    const user = await User.findById(req.user._id)
        .select("+password +refreshToken");

    if (!user || !await user.isPasswordCorrect(oldPassword)) {
        throw new ApiError(400, "Old password is incorrect");
    }

    user.password = newPassword;
    user.refreshToken = undefined;
    await user.save();

    clearAuthCookies(res);

    return res.status(200).json(
        new ApiResponse(200, {}, "Password changed successfully")
    );
});

export const updateAccountDetails = asyncHandler(async (req, res) => {
    const body = req.body ?? {};
    const providedFields = Object.keys(body);

    if (
        providedFields.length === 0
        || providedFields.some((field) => !allowedAccountFields.has(field))
    ) {
        throw new ApiError(400, "Only fullName and email can be updated");
    }

    const updates = {};

    if (Object.hasOwn(body, "fullName")) {
        if (typeof body.fullName !== "string" || !body.fullName.trim()) {
            throw new ApiError(400, "A valid full name is required");
        }
        updates.fullName = body.fullName.trim();
    }

    if (Object.hasOwn(body, "email")) {
        if (typeof body.email !== "string") {
            throw new ApiError(400, "A valid email address is required");
        }
        const normalizedEmail = body.email.trim().toLowerCase();
        if (!emailPattern.test(normalizedEmail)) {
            throw new ApiError(400, "A valid email address is required");
        }
        updates.email = normalizedEmail;
    }

    const user = await User.findByIdAndUpdate(
        req.user._id,
        { $set: updates },
        { new: true, runValidators: true }
    ).select("fullName username email avatar coverImage createdAt updatedAt");

    if (!user) {
        throw new ApiError(404, "User not found");
    }

    return res.status(200).json(
        new ApiResponse(200, user, "Account details updated successfully")
    );
});

export const updateUserAvatar = asyncHandler(async (req, res) => {
    const result = await replaceUserImage({
        req,
        urlField: "avatar",
        publicIdField: "avatarPublicId"
    });

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                avatar: result.imageUrl,
                ...(result.cleanupWarning ? { cleanupWarning: true } : {})
            },
            result.cleanupWarning
                ? "Avatar updated; previous image cleanup needs attention"
                : "Avatar updated successfully"
        )
    );
});

export const updateUserCoverImage = asyncHandler(async (req, res) => {
    const result = await replaceUserImage({
        req,
        urlField: "coverImage",
        publicIdField: "coverImagePublicId"
    });

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                coverImage: result.imageUrl,
                ...(result.cleanupWarning ? { cleanupWarning: true } : {})
            },
            result.cleanupWarning
                ? "Cover image updated; previous image cleanup needs attention"
                : "Cover image updated successfully"
        )
    );
});

export const getUserChannelProfile = asyncHandler(async (req, res) => {
    const username = req.params.username?.trim().toLowerCase();
    if (!usernamePattern.test(username || "")) {
        throw new ApiError(400, "A valid username is required");
    }

    const channel = await User.findOne({ username })
        .select("username fullName avatar coverImage createdAt");

    if (!channel) {
        throw new ApiError(404, "Channel not found");
    }

    return res.status(200).json(
        new ApiResponse(200, channel, "Channel profile retrieved successfully")
    );
});

export const loginUser = asyncHandler(async (req, res) => {
    const { email, username, password } = req.body ?? {};

    if (
        (!email && !username)
        || typeof password !== "string"
        || !password
    ) {
        throw new ApiError(400, "Email or username and password are required");
    }

    const normalizedEmail = typeof email === "string"
        ? email.trim().toLowerCase()
        : undefined;
    const normalizedUsername = typeof username === "string"
        ? username.trim().toLowerCase()
        : undefined;

    const user = await User.findOne({
        $or: [
            ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
            ...(normalizedUsername ? [{ username: normalizedUsername }] : [])
        ]
    }).select("+password");

    if (!user) {
        throw new ApiError(401, "Invalid credentials");
    }

    if (!await user.isPasswordCorrect(password)) {
        throw new ApiError(401, "Invalid credentials");
    }

    const accessToken = user.generateAccessToken();
    const refreshToken = user.generateRefreshToken();

    await User.findByIdAndUpdate(
        user._id,
        { $set: { refreshToken } },
        { runValidators: true }
    );

    setAuthCookies(res, accessToken, refreshToken);

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                _id: user._id,
                fullName: user.fullName,
                username: user.username,
                email: user.email,
                avatar: user.avatar,
                coverImage: user.coverImage
            },
            "User logged in successfully"
        )
    );
});

export const logoutUser = asyncHandler(async (req, res) => {
    if (!req.user?._id) {
        throw new ApiError(401, "Authentication required");
    }

    await User.findByIdAndUpdate(
        req.user._id,
        { $unset: { refreshToken: 1 } },
        { runValidators: true }
    );

    clearAuthCookies(res);

    return res.status(200).json(
        new ApiResponse(200, {}, "User logged out successfully")
    );
});

export const refreshAccessToken = asyncHandler(async (req, res) => {
    const incomingRefreshToken = getCookieValue(req, "refreshToken");

    if (!incomingRefreshToken) {
        throw new ApiError(401, "Refresh token is required");
    }

    const secret = process.env.REFRESH_TOKEN_SECRET;
    if (!secret) {
        throw new ApiError(
            500,
            "REFRESH_TOKEN_SECRET environment variable is required"
        );
    }

    let decoded;
    try {
        decoded = jwt.verify(incomingRefreshToken, secret, {
            algorithms: ["HS256"]
        });
    } catch (error) {
        if (error?.name === "TokenExpiredError") {
            throw new ApiError(401, "Refresh token expired");
        }
        throw new ApiError(401, "Invalid refresh token");
    }

    if (
        typeof decoded !== "object"
        || typeof decoded._id !== "string"
        || typeof decoded.jti !== "string"
        || !mongoose.Types.ObjectId.isValid(decoded._id)
    ) {
        throw new ApiError(401, "Invalid refresh token payload");
    }

    const existingUser = await User.findById(decoded._id);
    if (!existingUser) {
        throw new ApiError(401, "Refresh token user no longer exists");
    }

    const accessToken = existingUser.generateAccessToken();
    const newRefreshToken = existingUser.generateRefreshToken();

    const rotatedUser = await User.findOneAndUpdate(
        {
            _id: decoded._id,
            refreshToken: incomingRefreshToken
        },
        {
            $set: { refreshToken: newRefreshToken }
        },
        {
            new: true,
            runValidators: true
        }
    );

    if (!rotatedUser) {
        throw new ApiError(401, "Refresh token is invalid or has already been used");
    }

    setAuthCookies(res, accessToken, newRefreshToken);

    return res.status(200).json(
        new ApiResponse(
            200,
            {},
            "Access token refreshed successfully"
        )
    );
});
