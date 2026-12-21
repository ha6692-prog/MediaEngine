import assert from "node:assert/strict";
import express from "express";

import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import { ApiError } from "../src/utils/ApiError.js";

const app = express();
app.use(express.json());

app.get("/success", (req, res) => {
    res.json({ message: "Request succeeded" });
});

app.get("/expected-error", () => {
    throw new ApiError(422, "Invalid request", [{ field: "name" }]);
});

app.get("/unexpected-error", () => {
    throw new Error("Sensitive internal detail");
});

app.get("/internal-api-error", () => {
    throw new ApiError(500, "Sensitive API error detail");
});

app.get("/invalid-status", () => {
    throw new ApiError(200, "Invalid status detail");
});

app.get("/mongoose-validation", () => {
    const error = new Error("Sensitive validation details");
    error.name = "ValidationError";
    error.errors = { username: new Error("Sensitive field value") };
    throw error;
});

app.get("/mongoose-cast", () => {
    const error = new Error("Sensitive cast value");
    error.name = "CastError";
    error.path = "owner";
    throw error;
});

app.get("/duplicate-key", () => {
    const error = new Error("Sensitive duplicate value");
    error.code = 11000;
    error.keyPattern = { username: 1 };
    throw error;
});

app.post("/malformed-json", (req, res) => {
    res.json(req.body);
});

app.use(errorMiddleware);

const server = app.listen(0);
await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
});

try {
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const successResponse = await fetch(`${baseUrl}/success`);
    assert.equal(successResponse.status, 200);
    assert.deepEqual(await successResponse.json(), { message: "Request succeeded" });

    const expectedResponse = await fetch(`${baseUrl}/expected-error`);
    assert.equal(expectedResponse.status, 422);
    assert.deepEqual(await expectedResponse.json(), {
        statusCode: 422,
        success: false,
        message: "Invalid request",
        data: null,
        errors: [{ field: "name" }]
    });

    const unexpectedResponse = await fetch(`${baseUrl}/unexpected-error`);
    const unexpectedBody = await unexpectedResponse.json();
    assert.equal(unexpectedResponse.status, 500);
    assert.equal(unexpectedBody.message, "Internal Server Error");
    assert.equal(unexpectedBody.data, null);
    assert.deepEqual(unexpectedBody.errors, []);
    assert.equal(JSON.stringify(unexpectedBody).includes("Sensitive internal detail"), false);
    assert.equal(JSON.stringify(unexpectedBody).includes("stack"), false);

    for (const path of ["/internal-api-error", "/invalid-status"]) {
        const response = await fetch(`${baseUrl}${path}`);
        const body = await response.json();
        assert.equal(response.status, 500);
        assert.equal(body.message, "Internal Server Error");
        assert.equal(JSON.stringify(body).includes("Sensitive"), false);
    }

    const validationResponse = await fetch(`${baseUrl}/mongoose-validation`);
    const validationBody = await validationResponse.json();
    assert.equal(validationResponse.status, 400);
    assert.equal(validationBody.message, "Validation failed");
    assert.deepEqual(validationBody.errors, [{ field: "username", message: "Invalid value" }]);
    assert.equal(JSON.stringify(validationBody).includes("Sensitive"), false);

    const castResponse = await fetch(`${baseUrl}/mongoose-cast`);
    const castBody = await castResponse.json();
    assert.equal(castResponse.status, 400);
    assert.deepEqual(castBody.errors, [{ field: "owner", message: "Invalid value" }]);

    const duplicateResponse = await fetch(`${baseUrl}/duplicate-key`);
    const duplicateBody = await duplicateResponse.json();
    assert.equal(duplicateResponse.status, 409);
    assert.deepEqual(duplicateBody.errors, [{ field: "username", message: "Already exists" }]);
    assert.equal(JSON.stringify(duplicateBody).includes("Sensitive"), false);

    const malformedResponse = await fetch(`${baseUrl}/malformed-json`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{invalid"
    });
    assert.equal(malformedResponse.status, 400);
    assert.equal((await malformedResponse.json()).message, "Malformed JSON request");

    let forwardedError;
    const responseWithHeadersSent = {
        headersSent: true
    };
    errorMiddleware(new Error("Already sent"), {}, responseWithHeadersSent, (error) => {
        forwardedError = error;
    });
    assert.equal(forwardedError.message, "Already sent");

    console.log("Error middleware HTTP tests passed");
} finally {
    await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
    });
}
