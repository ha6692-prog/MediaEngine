import net from "node:net";
import tls from "node:tls";

export class RedisTcpProxy {
    constructor(upstreamUrl) {
        this.upstream = new URL(upstreamUrl);
        if (!["redis:", "rediss:"].includes(this.upstream.protocol)) {
            throw new TypeError("Redis proxy upstream must use redis:// or rediss://");
        }
        this.available = true;
        this.connections = new Set();
        this.server = net.createServer((client) => this.handle(client));
    }

    async start() {
        await new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", resolve);
        });
        this.port = this.server.address().port;

        const proxyUrl = new URL(this.upstream);
        proxyUrl.protocol = "redis:";
        proxyUrl.hostname = "127.0.0.1";
        proxyUrl.port = String(this.port);
        proxyUrl.hash = "";
        this.url = proxyUrl.toString();
    }

    handle(client) {
        if (!this.available) {
            client.destroy();
            return;
        }

        const host = this.upstream.hostname.replace(/^\[|\]$/g, "");
        const port = Number(
            this.upstream.port
            || (this.upstream.protocol === "rediss:" ? 6380 : 6379)
        );
        const backend = this.upstream.protocol === "rediss:"
            ? tls.connect({ host, port, servername: host })
            : net.connect({ host, port });
        const connection = { client, backend };
        this.connections.add(connection);

        const cleanup = () => {
            this.connections.delete(connection);
            client.destroy();
            backend.destroy();
        };

        client.on("error", () => backend.destroy());
        backend.on("error", () => client.destroy());
        client.once("close", cleanup);
        backend.once("close", cleanup);
        client.pipe(backend);
        backend.pipe(client);
    }

    setAvailable(available) {
        this.available = available;
        if (!available) {
            for (const { client, backend } of this.connections) {
                client.destroy();
                backend.destroy();
            }
        }
    }

    async close() {
        this.setAvailable(false);
        if (this.server.listening) {
            await new Promise((resolve) => this.server.close(resolve));
        }
    }
}
