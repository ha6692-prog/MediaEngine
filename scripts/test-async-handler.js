import assert from "node:assert/strict";

import { asyncHandler } from "../src/utils/asyncHandler.js";

const req = {};
const res = {};
const errors = [];
const next = (error) => {
    if (error) {
        errors.push(error);
    }
};

let controllerExecuted = false;
const successfulHandler = asyncHandler(async () => {
    controllerExecuted = true;
});

await successfulHandler(req, res, next);
assert.equal(controllerExecuted, true);
assert.deepEqual(errors, []);

const controllerError = new Error("Controller failed");
const failingHandler = asyncHandler(async () => {
    throw controllerError;
});

await failingHandler(req, res, next);
assert.equal(errors.length, 1);
assert.equal(errors[0], controllerError);

console.log("asyncHandler success and error-forwarding tests passed");
