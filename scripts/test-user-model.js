import "dotenv/config";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";

import connectDB from "../src/db/index.js";
import { User } from "../src/models/user.model.js";

let user;

try {
    if (!process.env.ACCESS_TOKEN_SECRET || !process.env.REFRESH_TOKEN_SECRET) {
        throw new Error(
            "ACCESS_TOKEN_SECRET and REFRESH_TOKEN_SECRET must be configured"
        );
    }

    await connectDB();

    const testId = randomUUID();
    const password = "TestPassword123!";

    user = await User.create({
        username: `test_${testId}`,
        email: `${testId}@example.com`,
        fullName: "Test User",
        avatar: "https://example.com/avatar.png",
        password
    });

    assert.notEqual(user.password, password, "Password should be hashed");
    assert.match(user.password, /^\$2[aby]\$12\$/, "Expected bcrypt cost 12");
    assert.equal(await user.isPasswordCorrect(password), true);
    assert.equal(await user.isPasswordCorrect("wrongpassword"), false);

    const accessPayload = jwt.verify(
        user.generateAccessToken(),
        process.env.ACCESS_TOKEN_SECRET
    );
    const refreshPayload = jwt.verify(
        user.generateRefreshToken(),
        process.env.REFRESH_TOKEN_SECRET
    );

    assert.equal(accessPayload._id, user.id);
    assert.equal(refreshPayload._id, user.id);

    console.log("Password hashing and comparison: passed");
    console.log("Access and refresh token verification: passed");
} catch (error) {
    console.error("Test failed:", error.message);
    process.exitCode = 1;
} finally {
    try {
        if (user) {
            await User.deleteOne({ _id: user._id });
            console.log("Test user deleted");
        }
    } catch (error) {
        console.error("Test user cleanup failed:", error.message);
        process.exitCode = 1;
    } finally {
        await mongoose.disconnect();
    }
}
