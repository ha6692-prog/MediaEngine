import assert from "node:assert/strict";
import mongoose from "mongoose";

const {
    compoundBeforeCursor,
    decodeCursor,
    encodeCursor
} = await import("../src/utils/cursorPagination.js");

const createdAt = new Date("2026-12-21T12:00:00.000Z");
const _id = new mongoose.Types.ObjectId();
const encoded = encodeCursor({ createdAt, _id });
const decoded = decodeCursor(encoded);

assert.equal(decoded.createdAt.toISOString(), createdAt.toISOString());
assert.equal(String(decoded._id), String(_id));
assert.deepEqual(compoundBeforeCursor(decoded), {
    $or: [
        { createdAt: { $lt: createdAt } },
        { createdAt, _id: { $lt: _id } }
    ]
});
assert.throws(
    () => decodeCursor("not-a-valid-cursor"),
    /cursor must be/
);

const scope = "public-video-feed-v1";
const scopedCursor = encodeCursor({ createdAt, _id }, scope);
const scopedDecoded = decodeCursor(scopedCursor, scope);
assert.equal(String(scopedDecoded._id), String(_id));
assert.throws(
    () => decodeCursor(scopedCursor, "different-filter"),
    /cursor must be/
);
assert.throws(
    () => decodeCursor(`${scopedCursor}!`, scope),
    /cursor must be/
);

console.log("PASS - cursor encoding, scope binding and compound sort filters");
