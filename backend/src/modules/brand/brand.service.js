import { BrandKit } from '../../models/brand.js';
import { templateInput } from '../../models/brandTemplate.js';
import { BRAND_TEMPLATES, createTemplateState } from '../../../../shared/brandTemplates.mjs';
import { HttpError } from '../../utils/httpError.js';

export const watermarkPositions = ['top-left','top-right','bottom-left','bottom-right'];
export const brandMissing = () => new HttpError(404,'NOT_FOUND','Brand kit unavailable');
export function kitView({ id,name,colors,hasLogo,watermark,template }) {
  return { id,name,colors,hasLogo,watermark,template };
}

export function validWatermark({ pos,opacity,scale } = {}) {
  return watermarkPositions.includes(pos) && Number.isFinite(opacity) && opacity >= 0 && opacity <= 1 &&
    Number.isFinite(scale) && scale >= .05 && scale <= .25;
}

export function resolveKitTemplate(kit) {
  if (kit?.template) {
    const parsed = templateInput.safeParse(kit.template);
    if (parsed.success) return parsed.data;
  }
  const base = createTemplateState(BRAND_TEMPLATES[0]);
  if (kit?.colors?.[0] && /^#[a-f\d]{6}$/i.test(kit.colors[0])) {
    base.colors.accent = kit.colors[0];
  }
  if (kit?.colors?.[1] && /^#[a-f\d]{6}$/i.test(kit.colors[1])) {
    base.colors.background = kit.colors[1];
  }
  if (kit?.name) {
    base.content.creatorName = String(kit.name).slice(0, 100);
  }
  return base;
}

export async function brandSnapshotForKit(userId, kitId, { requireTemplate = false } = {}) {
  const kit = await BrandKit.findOne({ userId, _id: kitId }).select('name colors hasLogo watermark template +logoPng');
  if (!kit) throw brandMissing();
  if (requireTemplate && !kit.template) {
    throw new HttpError(422, 'TEMPLATE_REQUIRED', 'Save a Brand Template in the selected Brand Kit first');
  }
  const template = resolveKitTemplate(kit);
  let watermark;
  if (kit.hasLogo && kit.logoPng?.length && kit.logoPng.length <= 512 * 1024 && validWatermark(kit.watermark)) {
    const { pos, opacity, scale } = kit.watermark;
    watermark = { kitId: kit._id, png: kit.logoPng, pos, opacity, scale };
  }
  return {
    brandSnapshot: {
      kitId: String(kit._id),
      kitName: kit.name,
      template,
    },
    watermark,
  };
}

export function brandRenderView(row, extras = {}) {
  const stageMeta = extras.stageMeta ?? null;
  const canRetry = row.status === 'approved' && (row.attempt ?? 1) > 3;
  const stage = stageMeta?.stage ?? (row.status === 'ready'
    ? 'ready'
    : canRetry || row.status === 'failed'
      ? 'failed'
      : row.status === 'rendering'
        ? 'rendering'
        : row.status === 'approved'
          ? 'accepted'
          : row.status);
  const percentAvailable = stageMeta
    ? Boolean(stageMeta.percentAvailable)
    : (row.status === 'ready' || row.status === 'rendering');
  const percent = stageMeta
    ? stageMeta.percent
    : (row.status === 'ready' ? 100 : row.status === 'rendering' ? (row.renderPercent ?? 0) : null);

  return {
    id: row._id,
    videoId: row.videoId,
    videoTitle: extras.videoTitle ?? null,
    brandKitId: row.brandKitId ?? row.brandSnapshot?.kitId ?? null,
    templateId: row.brandSnapshot?.template?.templateId ?? null,
    kitName: row.brandSnapshot?.kitName ?? null,
    title: row.title,
    duration: row.duration,
    status: row.status,
    stage,
    stageLabel: stageMeta?.stageLabel ?? (row.status === 'approved' ? 'Accepted · awaiting dispatch' : row.status),
    queueState: stageMeta?.queueState ?? null,
    workerOnline: stageMeta?.workerOnline ?? null,
    waitingReason: stageMeta?.waitingReason ?? null,
    delivery: row.delivery,
    attempt: row.attempt,
    percent,
    percentAvailable,
    error: row.renderError ?? null,
    canRetry,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? row.createdAt,
  };
}

export async function watermarkSnapshot(userId,kitId) {
  const kit = await BrandKit.findOne({ userId,_id:kitId }).select('watermark +logoPng');
  if (!kit) throw brandMissing();
  const png = kit.logoPng;
  if (!png?.length || png.length > 512*1024 || !validWatermark(kit.watermark)) {
    throw new HttpError(422,'INVALID_WATERMARK','The selected brand kit needs a valid PNG logo and watermark settings');
  }
  const { pos,opacity,scale } = kit.watermark;
  return { kitId, png,pos,opacity,scale };
}
