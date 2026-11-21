import { BrandKit } from '../../models/brand.js';
import { HttpError } from '../../utils/httpError.js';

export const watermarkPositions = ['top-left','top-right','bottom-left','bottom-right'];
export const brandMissing = () => new HttpError(404,'NOT_FOUND','Brand kit unavailable');
export function kitView({ id,name,colors,hasLogo,watermark }) {
  return { id,name,colors,hasLogo,watermark };
}

export function validWatermark({ pos,opacity,scale } = {}) {
  return watermarkPositions.includes(pos) && Number.isFinite(opacity) && opacity >= 0 && opacity <= 1 &&
    Number.isFinite(scale) && scale >= .05 && scale <= .25;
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
