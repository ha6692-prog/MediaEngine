export class ApiError extends Error {
    constructor(statusCode, message = "Something went wrong", errors = []) {
        super(message);

        this.name = "ApiError";
        this.statusCode = statusCode;
        this.message = message;
        this.success = false;
        this.data = null;
        this.errors = errors;

        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, this.constructor);
        }
    }
}
