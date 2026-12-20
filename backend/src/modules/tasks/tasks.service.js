import { IngestOutbox, AnalysisRun, Video, VideoLease } from '../../models/media.js';
import { Job } from '../../models/operations.js';
import { GenerationBatch, Short } from '../../models/shorts.js';
import { Post } from '../../models/social.js';
import { ingestSteps } from '../../jobs/ingestOutbox.js';
import { getRenderWorkerOnline, inspectRenderStates } from '../../jobs/renderQueue.js';

const ACTIVE_STAGES = new Set([
  'accepted',
  'queued',
  'waiting_worker',
  'waiting_resource',
  'running',
  'cancelling',
  'recovery_required',
]);

const ANALYSIS_STAGE_NAMES = {
  transcribe: 'Transcription',
  scenes: 'Scene detection',
  signals: 'Signals',
  vision: 'Vision',
  score: 'Scoring',
  rerank: 'Rerank',
};

function renderStageToTaskStage(stage) {
  if (stage === 'ready') return 'completed';
  if (stage === 'rendering') return 'running';
  return stage;
}

function summarizeIngestTask(outbox, jobs, video, lease) {
  const stepStates = outbox.steps ?? {};
  const completedCount = ingestSteps.filter((step) => stepStates[step] === 'completed').length;
  const failedStep = ingestSteps.find((step) => stepStates[step] === 'needs_review');
  const activeJob = jobs.find((job) => job.state === 'processing');
  const queuedStep = ingestSteps.find((step) => stepStates[step] === 'queued');
  const allCompleted = completedCount === ingestSteps.length;

  let stage = 'accepted';
  let stageLabel = 'Accepted · awaiting ingest';
  let percent = null;
  let percentAvailable = false;
  let error = null;
  let waitingReason = null;

  if (lease && lease.kind === 'delete') {
    stage = lease.leaseUntil <= new Date() ? 'recovery_required' : 'waiting_resource';
    stageLabel = lease.leaseUntil <= new Date() ? 'Recovery required' : 'Deleting video';
    waitingReason = lease.leaseUntil <= new Date()
      ? 'Previous delete lease expired and requires offline recovery'
      : 'Video deletion is currently running';
  } else if (failedStep) {
    stage = 'failed';
    stageLabel = `Failed (${failedStep})`;
    const failedJob = jobs.find((job) => job.type === failedStep && job.error);
    error = failedJob?.error || outbox.lastError || `Step ${failedStep} needs review`;
  } else if (allCompleted) {
    stage = 'completed';
    stageLabel = 'Completed';
    percent = 100;
    percentAvailable = true;
  } else if (activeJob) {
    stage = 'running';
    stageLabel = `Ingesting · ${activeJob.type}`;
    if (Number.isFinite(activeJob.progress) && activeJob.progress >= 0 && activeJob.progress <= 100) {
      percent = Math.round(activeJob.progress);
      percentAvailable = true;
    }
  } else if (queuedStep) {
    stage = 'queued';
    stageLabel = `Queued (${queuedStep})`;
    waitingReason = 'Waiting for ingest worker';
  } else {
    waitingReason = 'Accepted; waiting for ingest dispatch';
  }

  const latestJobTime = jobs.reduce((max, job) => {
    const t = new Date(job.updatedAt || 0).getTime();
    return t > max ? t : max;
  }, 0);
  const updatedAt = new Date(Math.max(latestJobTime, new Date(outbox.updatedAt || outbox.createdAt || 0).getTime()));

  return {
    id: `ingest:${outbox._id}`,
    refId: String(outbox._id),
    kind: 'ingest',
    kindLabel: 'Video Ingest',
    title: video?.title || 'Video ingest',
    resourceName: video?.title || 'Video',
    detail: `${completedCount}/${ingestSteps.length} steps`,
    videoId: String(outbox.videoId),
    status: allCompleted ? 'completed' : failedStep ? 'needs_review' : stage,
    stage,
    stageLabel,
    percent,
    percentAvailable,
    waitingReason,
    error,
    route: stage === 'completed' && video?._id ? `/ai-studio/${encodeURIComponent(video._id)}` : '/videos',
    updatedAt: updatedAt.toISOString(),
  };
}

function summarizeAnalysisTask(run, video) {
  const stages = Array.isArray(run.stages) ? run.stages : [];
  const completedCount = stages.filter((s) => ['completed', 'skipped', 'partial'].includes(s.status)).length;
  const activeStage = stages.find((s) => ['processing', 'running'].includes(s.status))
    || (run.engineStage ? { name: run.engineStage } : null);
  const failedStage = stages.find((s) => s.status === 'failed' || s.error);

  let stage;
  let stageLabel;
  let waitingReason = null;
  let error = null;

  if (run.status === 'completed') {
    stage = 'completed';
    stageLabel = 'Completed';
  } else if (run.status === 'failed') {
    stage = 'failed';
    stageLabel = failedStage
      ? `Failed (${ANALYSIS_STAGE_NAMES[failedStage.name] || failedStage.name})`
      : 'Failed';
    error = failedStage?.error || 'Analysis run failed';
  } else if (run.status === 'processing') {
    stage = 'running';
    const activeName = activeStage ? (ANALYSIS_STAGE_NAMES[activeStage.name] || activeStage.name) : null;
    stageLabel = activeName ? `Analyzing · ${activeName}` : 'Analyzing';
  } else if (run.status === 'queued' || run.status === 'retrying') {
    stage = 'queued';
    stageLabel = run.status === 'retrying' ? 'Retrying analysis' : 'Queued';
    waitingReason = 'Waiting for AI analysis worker';
  } else {
    stage = 'accepted';
    stageLabel = 'Accepted · awaiting dispatch';
    waitingReason = 'Waiting for analysis dispatch';
  }

  return {
    id: `analysis:${run._id}`,
    refId: String(run._id),
    kind: 'analysis',
    kindLabel: 'AI Analysis',
    title: video?.title ? `${video.title} · ${run.mode === 'enhanced' ? 'Enhanced' : 'Standard'}` : 'AI Analysis',
    resourceName: video?.title || 'Video',
    detail: `${run.mode === 'enhanced' ? 'Enhanced' : 'Standard'} · ${completedCount}/${stages.length || 4} stages`,
    videoId: String(run.videoId),
    status: run.status,
    stage,
    stageLabel,
    percent: stage === 'completed' ? 100 : null,
    percentAvailable: stage === 'completed',
    waitingReason,
    error,
    route: `/ai-studio/${encodeURIComponent(run.videoId)}`,
    updatedAt: new Date(run.updatedAt || run.createdAt || Date.now()).toISOString(),
  };
}

function summarizeRenderTask(row, stateMeta, video) {
  const isBrand = row.renderKind === 'brand';
  const stage = renderStageToTaskStage(stateMeta?.stage || row.status);
  return {
    id: `${isBrand ? 'brand_render' : 'short_export'}:${row._id}`,
    refId: String(row._id),
    kind: isBrand ? 'brand_render' : 'short_export',
    kindLabel: isBrand ? 'Branded Render' : 'Shorts Export',
    title: row.title || (isBrand ? 'Branded MP4' : 'Short export'),
    resourceName: video?.title || 'Video',
    detail: isBrand
      ? (row.brandSnapshot?.kitName || row.brandSnapshot?.template?.templateId || 'Brand template')
      : `${row.layout || '9:16'} · ${Number.isFinite(row.duration) ? `${row.duration.toFixed(1)}s` : 'Short'}`,
    videoId: row.videoId ? String(row.videoId) : null,
    brandKitId: row.brandKitId ? String(row.brandKitId) : null,
    editId: row.editId ? String(row.editId) : null,
    status: row.status,
    stage,
    stageLabel: stateMeta?.stageLabel || row.status,
    workerOnline: stateMeta?.workerOnline ?? null,
    percent: stateMeta?.percent ?? null,
    percentAvailable: Boolean(stateMeta?.percentAvailable),
    waitingReason: stateMeta?.waitingReason ?? null,
    error: row.renderError ?? null,
    route: isBrand
      ? `/brand-studio?renderId=${encodeURIComponent(row._id)}`
      : row.generationBatchId
        ? `/shorts?shortId=${encodeURIComponent(row._id)}`
        : (row.editId ? `/editor/${encodeURIComponent(row.editId)}` : '/shorts'),
    updatedAt: new Date(row.updatedAt || row.createdAt || Date.now()).toISOString(),
  };
}

function summarizeBatchTask(batch, shortRowsById, video) {
  const items = Array.isArray(batch.items) ? batch.items : [];
  const total = items.length;
  let ready = 0;
  let failed = 0;
  let active = 0;
  for (const item of items) {
    const shortRow = item.shortId ? shortRowsById.get(String(item.shortId)) : null;
    const status = shortRow?.status ?? item.status;
    if (status === 'ready') ready += 1;
    else if (item.state === 'failed' || (shortRow?.status === 'approved' && (shortRow.attempt ?? 1) > 3)) failed += 1;
    else if (['approved', 'rendering', 'cancelling'].includes(status)) active += 1;
  }
  const stage = batch.status === 'running' || active > 0
    ? 'running'
    : failed > 0 && ready === 0
      ? 'failed'
      : 'completed';
  const percent = total > 0 ? Math.round(((ready + failed) / total) * 100) : 100;
  return {
    id: `shorts_batch:${batch._id}`,
    refId: String(batch._id),
    kind: 'shorts_batch',
    kindLabel: 'Shorts Batch',
    title: video?.title ? `${video.title} · ${total} Shorts` : `Batch of ${total} Shorts`,
    resourceName: video?.title || 'Shorts batch',
    detail: `${ready}/${total} ready${active ? ` · ${active} rendering` : ''}${failed ? ` · ${failed} failed` : ''}`,
    videoId: String(batch.videoId),
    batchId: String(batch._id),
    status: batch.status,
    stage,
    stageLabel: stage === 'running' ? `Generating ${ready}/${total}` : stage === 'failed' ? 'Batch failed' : 'Batch complete',
    percent,
    percentAvailable: total > 0,
    waitingReason: active > 0 ? 'Rendering selected Shorts' : null,
    error: batch.error ?? null,
    route: `/shorts?videoId=${encodeURIComponent(batch.videoId)}&batchId=${encodeURIComponent(batch._id)}`,
    updatedAt: new Date(batch.updatedAt || batch.createdAt || Date.now()).toISOString(),
  };
}

function summarizePublishTask(post, shortRow) {
  let stage = 'queued';
  let stageLabel = 'Queued';
  let percent = null;
  let percentAvailable = false;
  let waitingReason = null;

  if (['private_review', 'scheduled', 'published'].includes(post.status)) {
    stage = 'completed';
    stageLabel = post.status === 'published'
      ? 'Published'
      : post.status === 'scheduled'
        ? 'Scheduled'
        : 'Private upload ready';
    percent = 100;
    percentAvailable = true;
  } else if (['failed', 'needs_review'].includes(post.status)) {
    stage = 'failed';
    stageLabel = post.status === 'needs_review' ? 'Needs review' : 'Failed';
  } else if (['uploading', 'publishing'].includes(post.status)) {
    stage = 'running';
    stageLabel = post.status === 'uploading' ? 'Uploading to YouTube' : 'Publishing';
    if (post.status === 'uploading' && post.renderIdentity?.size > 0) {
      percent = Math.min(100, Math.floor((100 * (post.offset ?? 0)) / post.renderIdentity.size));
      percentAvailable = true;
    }
  } else if (post.status === 'queued') {
    stage = 'queued';
    stageLabel = 'Queued for YouTube';
    waitingReason = post.uploadAt && new Date(post.uploadAt) > new Date()
      ? `Scheduled upload for ${new Date(post.uploadAt).toLocaleString()}`
      : 'Waiting for publish worker';
  }

  return {
    id: `social_publish:${post._id}`,
    refId: String(post._id),
    kind: 'social_publish',
    kindLabel: 'Social Publish',
    title: post.title || 'YouTube Short',
    resourceName: shortRow?.title || post.title || 'YouTube upload',
    detail: `YouTube · ${post.visibility || 'private'}`,
    shortId: post.shortId ? String(post.shortId) : null,
    status: post.status,
    stage,
    stageLabel,
    percent,
    percentAvailable,
    waitingReason,
    error: post.error ?? null,
    route: post.shortId ? `/social-hub?shortId=${encodeURIComponent(post.shortId)}` : '/social-hub',
    updatedAt: new Date(post.updatedAt || post.createdAt || Date.now()).toISOString(),
  };
}

export async function listBackgroundTasks(userId) {
  const [outboxes, ingestJobs, runs, brandShorts, shortExports, batches, posts, renderWorkerOnline] = await Promise.all([
    IngestOutbox.find({ userId }).sort({ updatedAt: -1 }).limit(12).lean(),
    Job.find({ userId, queue: 'ingest' }).sort({ updatedAt: -1 }).limit(50).lean(),
    AnalysisRun.find({ userId }).sort({ updatedAt: -1, createdAt: -1 }).limit(12).lean(),
    Short.find({ userId, renderKind: 'brand', status: { $ne: 'admitting' } })
      .sort({ updatedAt: -1, createdAt: -1 }).limit(15).lean(),
    Short.find({ userId, renderKind: { $ne: 'brand' }, delivery: { $gt: 0 } })
      .sort({ updatedAt: -1, createdAt: -1 }).limit(15).lean(),
    GenerationBatch.find({ userId }).sort({ updatedAt: -1, createdAt: -1 }).limit(10).lean(),
    Post.find({ userId, platform: 'youtube', status: { $ne: 'draft' } })
      .sort({ updatedAt: -1 }).limit(12).lean(),
    getRenderWorkerOnline(),
  ]);

  const allShorts = [...brandShorts, ...shortExports];
  const videoIds = [...new Set([
    ...outboxes.map((o) => o.videoId),
    ...runs.map((r) => r.videoId),
    ...allShorts.map((s) => s.videoId),
    ...batches.map((b) => b.videoId),
  ].filter(Boolean).map(String))];

  const batchShortIds = batches.flatMap((b) => (b.items || []).map((i) => i.shortId).filter(Boolean).map(String));
  const postShortIds = [...new Set([...posts.map((p) => p.shortId).filter(Boolean).map(String), ...batchShortIds])];

  const [videos, leases, postShorts, renderStates] = await Promise.all([
    videoIds.length
      ? Video.find({ userId, _id: { $in: videoIds } }).select('title status').lean()
      : [],
    outboxes.length
      ? VideoLease.find({ userId, videoId: { $in: outboxes.map((o) => o.videoId) } })
        .select('videoId kind leaseUntil').lean()
      : [],
    postShortIds.length
      ? Short.find({ userId, _id: { $in: postShortIds } }).select('title status attempt').lean()
      : [],
    inspectRenderStates(userId, allShorts),
  ]);

  const videoById = new Map(videos.map((v) => [String(v._id), v]));
  const leaseByVideoId = new Map(leases.map((l) => [String(l.videoId), l]));
  const shortById = new Map(postShorts.map((s) => [String(s._id), s]));
  const jobsByOutbox = new Map();
  for (const job of ingestJobs) {
    const key = String(job.outboxId);
    const list = jobsByOutbox.get(key) || [];
    list.push(job);
    jobsByOutbox.set(key, list);
  }

  const allTasks = [
    ...outboxes.map((outbox) => summarizeIngestTask(
      outbox,
      jobsByOutbox.get(String(outbox._id)) || [],
      videoById.get(String(outbox.videoId)),
      leaseByVideoId.get(String(outbox.videoId)),
    )),
    ...runs.map((run) => summarizeAnalysisTask(run, videoById.get(String(run.videoId)))),
    ...allShorts.map((row) => summarizeRenderTask(
      row,
      renderStates.get(String(row._id)),
      videoById.get(String(row.videoId)),
    )),
    ...batches.map((batch) => summarizeBatchTask(
      batch,
      shortById,
      videoById.get(String(batch.videoId)),
    )),
    ...posts.map((post) => summarizePublishTask(post, shortById.get(String(post.shortId)))),
  ];

  const active = allTasks
    .filter((task) => ACTIVE_STAGES.has(task.stage))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  const recent = allTasks
    .filter((task) => !ACTIVE_STAGES.has(task.stage))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, 12);

  return {
    activeCount: active.length,
    workerStatus: {
      render: renderWorkerOnline,
    },
    active,
    recent,
    tasks: [...active, ...recent],
    checkedAt: new Date().toISOString(),
  };
}
