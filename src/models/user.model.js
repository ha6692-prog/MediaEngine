import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

const isHttpUrl = (value) => {
    try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
    } catch {
        return false;
    }
};

const userSchema = new mongoose.Schema(
    {
        username: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true,
            index: true
        },

        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true
        },

        fullName: {
            type: String,
            required: true,
            trim: true,
            index: true
        },

        avatar: {
            type: String,
            required: true,
            validate: {
                validator: isHttpUrl,
                message: "Avatar must be a valid HTTP(S) URL"
            }
        },

        avatarPublicId: {
            type: String,
            trim: true
        },

        coverImage: {
            type: String,
            validate: {
                validator: isHttpUrl,
                message: "Cover image must be a valid HTTP(S) URL"
            }
        },

        coverImagePublicId: {
            type: String,
            trim: true
        },

        watchHistory: [
            {
                type: mongoose.Schema.Types.ObjectId,
                ref: "Video"
            }
        ],

        password: {
            type: String,
            required: [true, "Password is required"],
            select: false
        },

        refreshToken: {
            type: String,
            select: false
        }
    },
    {
        timestamps: true
    }
);

userSchema.pre("save", async function () {
    if (!this.isModified("password")) {
        return;
    }

    this.password = await bcrypt.hash(this.password, 12);
});

userSchema.methods.isPasswordCorrect = async function (password) {
    return await bcrypt.compare(password, this.password);
};

userSchema.methods.generateAccessToken = function () {
    const secret = process.env.ACCESS_TOKEN_SECRET;
    if (!secret) {
        throw new Error("ACCESS_TOKEN_SECRET environment variable is required");
    }

    return jwt.sign(
        { _id: this._id },
        secret,
        { expiresIn: "15m" }
    );
};

userSchema.methods.generateRefreshToken = function () {
    const secret = process.env.REFRESH_TOKEN_SECRET;
    if (!secret) {
        throw new Error("REFRESH_TOKEN_SECRET environment variable is required");
    }

    return jwt.sign(
        { _id: this._id, jti: randomUUID() },
        secret,
        { expiresIn: "7d" }
    );
};

export const User = mongoose.model("User", userSchema);