import express from "express";
import { errorMiddleware } from "./middlewares/error.middleware.js";
import userRouter from "./routes/user.routes.js";

export const app = express();

app.use(express.json());

app.get("/", (req, res) => {
    res.json({
        message: "Backend is running"
    });
});

app.use("/api/v1/users", userRouter);

app.use(errorMiddleware);

export default app;