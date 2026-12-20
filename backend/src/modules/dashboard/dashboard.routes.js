import { Router } from 'express';
import { AnalysisRun, Video } from '../../models/media.js';
import { AuditLog } from '../../models/operations.js';
import { Short } from '../../models/shorts.js';
import { Post, SocialAccount } from '../../models/social.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { listIngestProgress } from '../../services/ingestProgressView.js';

export const dashboardRouter = Router();
dashboardRouter.use(requireAuth);

dashboardRouter.get('/summary', async (request, response) => {
  const userId = request.user._id;
  const [
    videoCount,
    recentProjects,
    queue,
    shortsTotal,
    shortsReady,
    shortsRendering,
    shortsDraft,
    shortsFailed,
    failedShorts,
    recentShorts,
    scheduledPosts,
    upcomingPosts,
    publishedPosts,
    connectedChannels,
    latestRuns,
  ] = await Promise.all([
    Video.countDocuments({ userId, status: { $ne: 'deleting' } }),
    Video.find({ userId, status: { $ne: 'deleting' } }).sort({ createdAt: -1 }).limit(5)
      .select('_id title status proxyPath audioPath meta.duration createdAt').lean(),
    listIngestProgress(userId, 20),
    Short.countDocuments({ userId, renderKind: { $ne: 'brand' }, delivery: { $exists: true } }),
    Short.countDocuments({ userId, renderKind: { $ne: 'brand' }, status: 'ready' }),
    Short.countDocuments({ userId, renderKind: { $ne: 'brand' }, status: { $in: ['approved', 'rendering', 'cancelling'] } }),
    Short.countDocuments({ userId, renderKind: { $ne: 'brand' }, status: 'draft' }),
    Short.countDocuments({ userId, renderKind: { $ne: 'brand' }, $or: [{ status: 'failed' }, { status: 'approved', attempt: { $gt: 3 } }] }),
    Short.find({ userId, renderKind: { $ne: 'brand' }, $or: [{ status: 'failed' }, { status: 'approved', attempt: { $gt: 3 } }] })
      .sort({ updatedAt: -1 }).limit(5).select('_id videoId title renderError updatedAt').lean(),
    Short.find({ userId, renderKind: { $ne: 'brand' }, delivery: { $exists: true } })
      .sort({ updatedAt: -1, createdAt: -1 }).limit(5)
      .select('_id videoId title status duration layout createdAt updatedAt').lean(),
    Post.countDocuments({ userId, platform: 'youtube', status: { $in: ['queued', 'scheduled'] } }),
    Post.find({ userId, platform: 'youtube', status: { $in: ['queued', 'scheduled'] } })
      .sort({ scheduledAt: 1, uploadAt: 1, createdAt: -1 }).limit(5)
      .select('_id shortId status metadata.title scheduledAt uploadAt visibility').lean(),
    Post.countDocuments({ userId, platform: 'youtube', status: 'published' }),
    SocialAccount.countDocuments({ userId, platform: 'youtube', status: 'connected' }),
    AnalysisRun.find({ userId }).sort({ updatedAt: -1, createdAt: -1 }).limit(1)
      .select('_id videoId status mode weightsProfile updatedAt').lean(),
  ]);
  const latestRun = latestRuns[0] ?? null;
  const latestRunVideo = latestRun ? await Video.findOne({ _id: latestRun.videoId, userId }).select('_id title').lean() : null;
  response.json({
    totals: {
      videos: videoCount,
      shorts: { status: 'unavailable' },
      approvedClips: { status: 'unavailable' },
    },
    realTotals: {
      videos: videoCount,
      shortsTotal,
      shortsReady,
      shortsRendering,
      shortsDraft,
      shortsFailed,
      scheduledPosts,
      publishedPosts,
      connectedChannels,
    },
    recentProjects,
    recentShorts,
    failedShorts,
    upcomingPosts,
    continueGeneration: latestRun ? {
      runId: String(latestRun._id),
      videoId: String(latestRun.videoId),
      videoTitle: latestRunVideo?.title ?? 'Source video',
      status: latestRun.status,
      mode: latestRun.mode,
    } : null,
    queue,
    weeklyViews: { status: 'unavailable' },
  });
});

dashboardRouter.get('/activity', async (request, response) => {
  const userId = request.user._id;
  const [videos, jobs, shorts, publishes] = await Promise.all([
    Video.find({ userId }).sort({ createdAt: -1 }).limit(10)
      .select('_id title createdAt').lean(),
    listIngestProgress(userId, 10),
    Short.find({ userId, renderKind: { $ne: 'brand' }, delivery: { $exists: true } })
      .sort({ updatedAt: -1 }).limit(8).select('_id title status updatedAt').lean(),
    AuditLog.find({userId,entity:'youtube'}).sort({at:-1}).limit(10).select('action entityId at').lean(),
  ]);
  const activity = [
    ...videos.map((video) => ({ kind: 'video', refId: video._id, title: video.title,
      at: video.createdAt })),
    ...jobs.map((job) => ({ kind: 'job', refId: job.refId, type: job.type,
      state: job.state, at: job.updatedAt })),
    ...shorts.map((short) => ({ kind: 'short', refId: short._id, title: short.title,
      state: short.status, at: short.updatedAt })),
    ...publishes.map(row => ({kind:'publish',type:'YouTube',refId:row.entityId,state:row.action,at:row.at})),
  ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 12);
  response.json({ activity });
});
