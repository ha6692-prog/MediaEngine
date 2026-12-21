import assert from "node:assert/strict";
import mongoose from "mongoose";

import { Like } from "../src/models/like.model.js";
import { Playlist } from "../src/models/playlist.model.js";
import { Tweet } from "../src/models/tweet.model.js";

const owner = new mongoose.Types.ObjectId();
const video = new mongoose.Types.ObjectId();
const comment = new mongoose.Types.ObjectId();
const tweet = new mongoose.Types.ObjectId();

const makeLike = (target) => new Like({ likedBy: owner, ...target });

for (const target of [{ video }, { comment }, { tweet }]) {
    await makeLike(target).validate();
}

await assert.rejects(makeLike({}).validate(), /target/);
await assert.rejects(makeLike({ video, comment }).validate(), /target/);
await assert.rejects(makeLike({ video, comment, tweet }).validate(), /target/);

const likeIndexes = Like.schema.indexes();
for (const target of ["video", "comment", "tweet"]) {
    assert.ok(likeIndexes.some(([keys, options]) =>
        keys[target] === 1 &&
        keys.likedBy === 1 &&
        options.unique === true &&
        options.partialFilterExpression?.[target]?.$type === "objectId"
    ), `Missing partial unique index for ${target} likes`);
}

const validPlaylist = new Playlist({
    name: "  Favorites  ",
    description: "A collection",
    videos: [video],
    owner
});
await validPlaylist.validate();
assert.equal(validPlaylist.name, "Favorites");
assert.equal(validPlaylist.videos[0].toString(), video.toString());

const longPlaylistName = new Playlist({ name: "x".repeat(101), owner });
await assert.rejects(longPlaylistName.validate(), /name/);
const longPlaylistDescription = new Playlist({
    name: "Valid",
    description: "x".repeat(1001),
    owner
});
await assert.rejects(longPlaylistDescription.validate(), /description/);
assert.equal(Playlist.schema.path("owner").options.index, true);
assert.equal(Playlist.schema.path("videos.0").options.ref, "Video");

const validTweet = new Tweet({ content: "  Hello  ", owner });
await validTweet.validate();
assert.equal(validTweet.content, "Hello");
const longTweet = new Tweet({ content: "x".repeat(2001), owner });
await assert.rejects(longTweet.validate(), /content/);
assert.ok(Tweet.schema.indexes().some(([keys]) =>
    keys.owner === 1 && keys.createdAt === -1
));

for (const model of [Like, Playlist, Tweet]) {
    assert.equal(model.schema.options.timestamps, true);
}

console.log("Like, Playlist, and Tweet schema checks passed");
