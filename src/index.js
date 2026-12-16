import "dotenv/config";

import connectDB from "./db/index.js";
import { app } from "./app.js";

const startServer = async () => {
    try {

        // Read and validate the server port
        const port = Number(process.env.PORT || 8001);

        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error("Invalid server port");
        }

        // Connect to MongoDB before accepting requests
        await connectDB();

        // Start the HTTP server
        const server = app.listen(port, () => {
            console.log(`Server running on port ${port}`);
        });

        // Handle HTTP server errors
        server.on("error", (error) => {
            console.error(
                "HTTP server error:",
                error.code || error.name
            );

            process.exit(1);
        });

    } catch (error) {

        // Handle application startup failures
        console.error("Application startup failed:", error.name);

        process.exit(1);
    }
};

startServer();