export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
export const MAX_AVATAR_EDGE = 512;
export const ALLOWED_AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export function validateAvatarFile(file) {
  if (!file) return 'Choose a valid JPEG, PNG or WebP image';
  if (!ALLOWED_AVATAR_TYPES.includes(file.type)) {
    return 'Choose a valid JPEG, PNG or WebP image';
  }
  if (file.size > MAX_AVATAR_BYTES) {
    return 'Profile picture exceeds 5 MiB';
  }
  return '';
}

export function computeOutputEdge(cropWidth, cropHeight, maxEdge = MAX_AVATAR_EDGE) {
  const raw = Math.round(Math.min(cropWidth, cropHeight));
  return Math.max(1, Math.min(maxEdge, raw));
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load selected image'));
    img.src = src;
  });
}

function rotatedBounds(width, height, rotation) {
  const rad = (rotation * Math.PI) / 180;
  return {
    width: Math.abs(Math.cos(rad) * width) + Math.abs(Math.sin(rad) * height),
    height: Math.abs(Math.sin(rad) * width) + Math.abs(Math.cos(rad) * height),
  };
}

/**
 * Crops and rotates an image using Canvas and returns a square PNG Blob capped at 512x512 px.
 */
export async function cropAvatarToBlob(imageSrc, pixelCrop, rotation = 0, maxEdge = MAX_AVATAR_EDGE) {
  if (!pixelCrop || pixelCrop.width < 1 || pixelCrop.height < 1) {
    throw new Error('Select a valid crop area');
  }
  const image = await loadImage(imageSrc);
  const { width: boxW, height: boxH } = rotatedBounds(image.width, image.height, rotation);

  const stage = document.createElement('canvas');
  stage.width = Math.ceil(boxW);
  stage.height = Math.ceil(boxH);
  const stageCtx = stage.getContext('2d');
  if (!stageCtx) throw new Error('Canvas 2D context unavailable');

  stageCtx.translate(stage.width / 2, stage.height / 2);
  stageCtx.rotate((rotation * Math.PI) / 180);
  stageCtx.translate(-image.width / 2, -image.height / 2);
  stageCtx.drawImage(image, 0, 0);

  const edge = computeOutputEdge(pixelCrop.width, pixelCrop.height, maxEdge);
  const out = document.createElement('canvas');
  out.width = edge;
  out.height = edge;
  const outCtx = out.getContext('2d');
  if (!outCtx) throw new Error('Canvas 2D context unavailable');

  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';
  outCtx.drawImage(
    stage,
    pixelCrop.x,
    pixelCrop.y,
    pixelCrop.width,
    pixelCrop.height,
    0,
    0,
    edge,
    edge
  );

  return new Promise((resolve, reject) => {
    out.toBlob(blob => {
      if (!blob) reject(new Error('Could not export cropped image'));
      else resolve(blob);
    }, 'image/png');
  });
}
