import { Router } from 'express';
import { Video } from '../../models/media.js';
import { AuditLog } from '../../models/operations.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { listIngestProgress } from '../../services/ingestProgressView.js';

export const dashboardRouter = Router();
dashboardRouter.use(requireAuth);

dashboardRouter.get('/summary', async (request, response) => {
  const userId = request.user._id;
  const [videoCount, recentProjects, queue] = await Promise.all([
    Video.countDocuments({ userId, status: { $ne: 'deleting' } }),
    Video.find({ userId, status: { $ne: 'deleting' } }).sort({ createdAt: -1 }).limit(5)
      .select('_id title status createdAt').lean(),
    listIngestProgress(userId, 20),
  ]);
  response.json({ totals: { videos: videoCount,
    shorts: { status: 'unavailable' }, approvedClips: { status: 'unavailable' } },
  recentProjects, queue, weeklyViews: { status: 'unavailable' } });
});

dashboardRouter.get('/activity', async (request, response) => {
  const userId = request.user._id;
  const [videos, jobs, publishes] = await Promise.all([
    Video.find({ userId }).sort({ createdAt: -1 }).limit(10)
      .select('_id title createdAt').lean(),
    listIngestProgress(userId, 10),
    AuditLog.find({userId,entity:'youtube'}).sort({at:-1}).limit(10).select('action entityId at').lean(),
  ]);
  const activity = [
    ...videos.map((video) => ({ kind: 'video', refId: video._id, title: video.title,
      at: video.createdAt })),
    ...jobs.map((job) => ({ kind: 'job', refId: job.refId, type: job.type,
      state: job.state, at: job.updatedAt })),
    ...publishes.map(row => ({kind:'publish',type:'YouTube',refId:row.entityId,state:row.action,at:row.at})),
  ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 10);
  response.json({ activity });
});
