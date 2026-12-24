import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";

const freePort = async () => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
};

const waitForHealth = async (url, child) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`Fault proxy exited early with code ${child.exitCode}.`);
        }
        try {
            const response = await fetch(url, {
                signal: AbortSignal.timeout(250)
            });
            if (response.ok) return;
        } catch {
            await delay(50);
        }
    }
    throw new Error("Fault proxy did not become ready.");
};

const upstreamPort = await freePort();
const proxyPort = await freePort();
const controlPort = await freePort();
const upstream = net.createServer((socket) => {
    socket.on("data", (chunk) => socket.write(chunk));
    socket.on("error", () => {});
});
upstream.listen(upstreamPort, "127.0.0.1");
await once(upstream, "listening");

const token = "test-only-fault-token-0123456789abcdef";
const child = spawn(
    process.execPath,
    ["scripts/k6/redis-fault-proxy.js"],
    {
        cwd: process.cwd(),
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
        env: {
            ...process.env,
            K6_REDIS_UPSTREAM_URL: `redis://127.0.0.1:${upstreamPort}`,
            K6_FAULT_TOKEN: token,
            K6_REDIS_PROXY_PORT: String(proxyPort),
            K6_FAULT_CONTROL_PORT: String(controlPort)
        }
    }
);
let childError = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { childError += chunk; });
const controlUrl = `http://127.0.0.1:${controlPort}/state`;

const setAvailable = async (available) => {
    const response = await fetch(controlUrl, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json"
        },
        body: JSON.stringify({ available })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).available, available);
};

try {
    await waitForHealth(`http://127.0.0.1:${controlPort}/health`, child);

    const unauthorized = await fetch(controlUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ available: false })
    });
    assert.equal(unauthorized.status, 401);

    await setAvailable(false);
    const blockedSocket = net.createConnection(proxyPort, "127.0.0.1");
    await once(blockedSocket, "connect");
    await once(blockedSocket, "close");
    assert.equal(blockedSocket.destroyed, true);

    await setAvailable(true);
    const forwardedSocket = net.createConnection(proxyPort, "127.0.0.1");
    await once(forwardedSocket, "connect");
    const responsePromise = once(forwardedSocket, "data");
    const ping = Buffer.from("*1\r\n$4\r\nPING\r\n");
    forwardedSocket.write(ping);
    const [response] = await responsePromise;
    assert.deepEqual(response, ping);
    forwardedSocket.destroy();

    console.log("PASS Redis fault proxy authentication, outage and recovery forwarding");
} finally {
    child.kill("SIGTERM");
    await Promise.race([
        once(child, "exit"),
        delay(3_000).then(() => {
            throw new Error("Fault proxy did not stop after SIGTERM.");
        })
    ]);
    await new Promise((resolve) => upstream.close(resolve));
    if (childError) console.error(childError);
}
