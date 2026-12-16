import express from "express";
import { errorMiddleware } from "./middlewares/error.middleware.js";

export const app = express();

app.use(express.json());

app.get("/", (req, res) => {
    res.json({
        message: "Backend is running"
    });
});

app.use(errorMiddleware);

export default app;