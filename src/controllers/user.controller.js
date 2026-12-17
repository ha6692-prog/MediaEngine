import { unlink } from "node:fs/promises";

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
            !avatarUpload.secure_url.startsWith("https://")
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
                !coverImageUpload.secure_url.startsWith("https://")
            ) {
                throw new ApiError(502, "Cloudinary did not return a valid cover image");
            }
        }

        const userData = {
            fullName: fullName.trim(),
            username: normalizedUsername,
            email: normalizedEmail,
            password,
            avatar: avatarUpload.secure_url
        };

        if (coverImageUpload) {
            userData.coverImage = coverImageUpload.secure_url;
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
