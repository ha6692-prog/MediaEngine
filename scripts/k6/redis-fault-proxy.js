import "dotenv/config";

import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";

const upstreamUrl = process.env.K6_REDIS_UPSTREAM_URL?.trim();
const faultToken = process.env.K6_FAULT_TOKEN?.trim();
const proxyHost = process.env.K6_REDIS_PROXY_HOST?.trim() || "127.0.0.1";
const controlHost = process.env.K6_FAULT_CONTROL_HOST?.trim() || "127.0.0.1";
const proxyPort = Number(process.env.K6_REDIS_PROXY_PORT || 6383);
const controlPort = Number(process.env.K6_FAULT_CONTROL_PORT || 8399);

if (!upstreamUrl) {
    throw new Error("K6_REDIS_UPSTREAM_URL must point to an isolated cache Redis.");
}
const upstream = new URL(upstreamUrl);
if (
    upstream.protocol !== "redis:"
    || !["127.0.0.1", "::1", "localhost"].includes(upstream.hostname)
) {
    throw new Error(
        "The k6 fault proxy requires a loopback redis:// upstream URL."
    );
}
if (!faultToken || Buffer.byteLength(faultToken) < 32) {
    throw new Error("K6_FAULT_TOKEN must contain at least 32 bytes.");
}
if (!["127.0.0.1", "::1"].includes(proxyHost)) {
    throw new Error("K6_REDIS_PROXY_HOST must bind to loopback only.");
}
if (!["127.0.0.1", "::1"].includes(controlHost)) {
    throw new Error("K6_FAULT_CONTROL_HOST must bind to loopback only.");
}
for (const [name, value] of [
    ["K6_REDIS_PROXY_PORT", proxyPort],
    ["K6_FAULT_CONTROL_PORT", controlPort]
]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
        throw new RangeError(`${name} must be a valid TCP port.`);
    }
}

let available = true;
let closing = false;
const connections = new Set();

const proxyServer = net.createServer((client) => {
    if (!available) {
        client.destroy();
        return;
    }
    const server = net.createConnection({
        host: upstream.hostname,
        port: Number(upstream.port || 6379)
    });
    const connection = { client, server };
    connections.add(connection);
    const destroyPair = () => {
        connections.delete(connection);
        client.destroy();
        server.destroy();
    };
    client.on("error", destroyPair);
    server.on("error", destroyPair);
    client.on("close", destroyPair);
    server.on("close", destroyPair);
    server.once("connect", () => {
        client.pipe(server);
        server.pipe(client);
    });
});

const authorized = (request) => {
    const value = request.headers.authorization;
    if (typeof value !== "string") return false;
    const expected = Buffer.from(`Bearer ${faultToken}`);
    const actual = Buffer.from(value);
    return expected.length === actual.length
        && timingSafeEqual(expected, actual);
};

const sendJson = (response, status, body) => {
    response.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store"
    });
    response.end(JSON.stringify(body));
};

const controlServer = http.createServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
        return sendJson(response, 200, { status: "alive" });
    }
    if (request.method !== "POST" || request.url !== "/state") {
        return sendJson(response, 404, { error: "Not found" });
    }
    if (!authorized(request)) {
        return sendJson(response, 401, { error: "Unauthorized" });
    }

    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1_024) request.destroy();
    });
    request.once("end", () => {
        let payload;
        try {
            payload = JSON.parse(body);
        } catch {
            sendJson(response, 400, { error: "Expected a JSON body" });
            return;
        }
        if (typeof payload.available !== "boolean") {
            sendJson(response, 400, { error: "available must be a boolean" });
            return;
        }
        available = payload.available;
        if (!available) {
            for (const { client, server } of connections) {
                client.destroy();
                server.destroy();
            }
            connections.clear();
        }
        const event = {
            timestamp: new Date().toISOString(),
            available
        };
        console.log(JSON.stringify({ event: "redis_fault_state_changed", ...event }));
        sendJson(response, 200, event);
    });
});

const listen = (server, port, host, name) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
        console.log(JSON.stringify({
            event: `${name}_listening`,
            host,
            port
        }));
        resolve();
    });
});

await listen(proxyServer, proxyPort, proxyHost, "redis_proxy");
try {
    await listen(controlServer, controlPort, controlHost, "fault_control");
} catch (error) {
    await new Promise((resolve) => proxyServer.close(resolve));
    throw error;
}

const close = async () => {
    if (closing) return;
    closing = true;
    available = false;
    for (const { client, server } of connections) {
        client.destroy();
        server.destroy();
    }
    connections.clear();
    await Promise.all([
        new Promise((resolve) => proxyServer.close(resolve)),
        new Promise((resolve) => controlServer.close(resolve))
    ]);
};
process.once("SIGINT", () => {
    close().then(() => { process.exitCode = 0; });
});
process.once("SIGTERM", () => {
    close().then(() => { process.exitCode = 0; });
});
