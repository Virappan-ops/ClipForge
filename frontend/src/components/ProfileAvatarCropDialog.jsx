import { useCallback, useState } from 'react';
import { Dialog } from 'radix-ui';
import Cropper from 'react-easy-crop';
import { Icon } from './ui/Identity.jsx';
import { Button } from './ui/Surfaces.jsx';
import { cropAvatarToBlob } from '../utils/cropAvatar.js';
import '../styles/avatar-crop.css';

export default function ProfileAvatarCropDialog({
  open,
  imageSrc,
  busy,
  onCancel,
  onSave,
}) {
  const [crop, setCrop] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [croppedAreaPixels, setCroppedAreaPixels] = useState(null);
  const [localError, setLocalError] = useState('');

  const onCropComplete = useCallback((_croppedArea, pixels) => {
    setCroppedAreaPixels(pixels);
  }, []);

  function handleReset() {
    setCrop({ x: 0, y: 0 });
    setZoom(1);
    setRotation(0);
    setLocalError('');
  }

  function handleRotate() {
    setRotation(prev => (prev + 90) % 360);
  }

  async function handleApply() {
    if (busy || !imageSrc || !croppedAreaPixels) return;
    setLocalError('');
    try {
      const blob = await cropAvatarToBlob(imageSrc, croppedAreaPixels, rotation);
      await onSave(blob);
    } catch (err) {
      setLocalError(err.message || 'Could not crop image');
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={next => {
        if (!next && !busy) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="cf-overlay" />
        <Dialog.Content className="cf-dialog avatar-crop-dialog">
          <div className="avatar-crop-head">
            <Dialog.Title>Crop profile picture</Dialog.Title>
            <Button
              type="button"
              variant="icon"
              disabled={busy}
              aria-label="Close crop dialog"
              onClick={onCancel}
            >
              <Icon name="close" size={18} />
            </Button>
          </div>

          <Dialog.Description className="avatar-crop-desc">
            Drag to reposition, pinch or slide to zoom, or rotate before saving.
          </Dialog.Description>

          {imageSrc && (
            <div className="avatar-crop-stage">
              <Cropper
                image={imageSrc}
                crop={crop}
                zoom={zoom}
                rotation={rotation}
                aspect={1}
                cropShape="round"
                showGrid={false}
                onCropChange={setCrop}
                onZoomChange={setZoom}
                onRotationChange={setRotation}
                onCropComplete={onCropComplete}
              />
            </div>
          )}

          <div className="avatar-crop-controls">
            <label className="avatar-crop-zoom">
              <span>
                <span>Zoom</span>
                <span>{zoom.toFixed(2)}×</span>
              </span>
              <input
                type="range"
                min={1}
                max={3}
                step={0.05}
                value={zoom}
                disabled={busy}
                aria-label="Zoom"
                onChange={e => setZoom(Number(e.target.value))}
              />
            </label>

            <div className="avatar-crop-tools">
              <div className="avatar-crop-tool-group">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={handleRotate}
                >
                  <Icon name="refresh" size={15} />
                  Rotate 90°
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={handleReset}
                >
                  Reset
                </Button>
              </div>
              <small style={{ color: 'var(--muted)' }}>Output: up to 512 × 512 px</small>
            </div>
          </div>

          {localError && <p role="alert" className="form-error">{localError}</p>}

          <div className="avatar-crop-actions">
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={busy || !croppedAreaPixels}
              onClick={handleApply}
            >
              <Icon name="check" size={15} />
              {busy ? 'Saving…' : 'Apply & Save'}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
