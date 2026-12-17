import "dotenv/config";
import assert from "node:assert/strict";
import { access, copyFile, mkdir } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { uploadOnCloudinary } from "../src/utils/cloudinary.js";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const tempDirectory = resolve(scriptDirectory, "../uploads/temp");
const sourceFilePath = process.argv[2]
    ? resolve(process.argv[2])
    : undefined;

if (!sourceFilePath) {
    throw new Error(
        "Provide a sample image path: node scripts/test-cloudinary.js <image-path>"
    );
}

await access(sourceFilePath);
await mkdir(tempDirectory, { recursive: true });

const temporaryFilePath = resolve(
    tempDirectory,
    `cloudinary-test-${randomUUID()}${extname(sourceFilePath)}`
);

await copyFile(sourceFilePath, temporaryFilePath);

const uploadResult = await uploadOnCloudinary(temporaryFilePath);

assert.match(uploadResult.secure_url, /^https:\/\//);
assert.ok(uploadResult.public_id, "Expected Cloudinary to return a public ID");
console.log("Cloudinary upload returned a secure URL and public ID");

await assert.rejects(access(temporaryFilePath), { code: "ENOENT" });
await access(sourceFilePath);
console.log("Temporary copy was deleted; the original image remains");
