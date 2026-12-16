export const asyncHandler = (controller) => {
    return async (req, res, next) => {
        try {
            return await controller(req, res, next);
        } catch (error) {
            return next(error);
        }
    };
};
