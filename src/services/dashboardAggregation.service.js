import { Comment } from "../models/comment.model.js";
import { Like } from "../models/like.model.js";
import { Video } from "../models/video.model.js";

const dashboardVideoFields =
    "_id title description thumbnail videoFile duration views " +
    "isPublished createdAt updatedAt";

export const getCreatorVideoPage = async ({
    creatorId,
    skip,
    limit
}) => {
    const filter = { owner: creatorId };
    const [videos, totalVideos] = await Promise.all([
        Video.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .select(dashboardVideoFields)
            .lean()
            .exec(),
        Video.countDocuments(filter).exec()
    ]);

    if (videos.length === 0) {
        return { videos, totalVideos };
    }

    const videoIds = videos.map(({ _id }) => _id);
    const [likes, comments] = await Promise.all([
        Like.aggregate([
            {
                $match: {
                    video: {
                        $in: videoIds,
                        $type: "objectId"
                    }
                }
            },
            { $group: { _id: "$video", count: { $sum: 1 } } }
        ]).exec(),
        Comment.aggregate([
            { $match: { video: { $in: videoIds } } },
            { $group: { _id: "$video", count: { $sum: 1 } } }
        ]).exec()
    ]);
    const likeCounts = new Map(
        likes.map(({ _id, count }) => [String(_id), count])
    );
    const commentCounts = new Map(
        comments.map(({ _id, count }) => [String(_id), count])
    );

    return {
        videos: videos.map((video) => ({
            ...video,
            likeCount: likeCounts.get(String(video._id)) ?? 0,
            commentCount: commentCounts.get(String(video._id)) ?? 0
        })),
        totalVideos
    };
};
