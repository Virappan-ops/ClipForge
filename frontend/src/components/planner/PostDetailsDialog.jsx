import { useState } from 'react';
import { Dialog } from 'radix-ui';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { postTimes } from '../../services/social.js';
import { Icon } from '../ui/Identity.jsx';
import { Input } from '../ui/Input.jsx';
import { Button } from '../ui/Surfaces.jsx';
import { MediaFrame } from '../ui/MediaFrame.jsx';

function statusTone(status) {
  if (['published', 'private_review', 'completed'].includes(status)) return 'success';
  if (['failed', 'error', 'rejected', 'cancelled'].includes(status)) return 'error';
  return 'neutral';
}

export function isReconnectError(error) {
  if (!error) return false;
  return ['RECONNECT_REQUIRED', 'AUTH_EXPIRED', 'INVALID_GRANT', 'TOKEN_EXPIRED'].includes(error)
    || /reconnect|token.*revoked|invalid.*grant/i.test(String(error));
}

export function postErrorMessage(error) {
  if (!error) return '';
  if (error === 'PRIVATE_UPLOAD_INTENT_REQUIRED') {
    return 'Upload refused because the saved intent did not authorize a private upload.';
  }
  if (isReconnectError(error)) {
    return 'Your YouTube channel authorization expired or was revoked. Reconnect your account in Social Accounts before scheduling or retrying uploads.';
  }
  return String(error).replaceAll('_', ' ');
}

function toLocalDatetimeValue(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(+d)) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function PostDetailsDialog({
  post,
  timezone,
  onClose,
  onReschedule,
  onCancelUpload,
  mutating = false,
}) {
  const [title, setTitle] = useState(post?.title || '');
  const [uploadAt, setUploadAt] = useState(toLocalDatetimeValue(post?.uploadAt));
  const [editing, setEditing] = useState(false);

  const canModifyQueued = Boolean(
    post && post.status === 'queued' && post.visibility === 'private' && !post.remoteId && onReschedule && onCancelUpload,
  );

  return (
    <Dialog.Root
      open={Boolean(post)}
      onOpenChange={(open) => {
        if (!open) {
          setEditing(false);
          onClose();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="cf-overlay" />
        <Dialog.Content className="cf-dialog planner-dialog" aria-describedby={undefined}>
          {post && (
            <>
              <header>
                <Dialog.Title>{post.title}</Dialog.Title>
                <Dialog.Close className="cf-icon" aria-label="Close post details">
                  <Icon name="close" size={18} />
                </Dialog.Close>
              </header>

              <div style={{ display: 'flex', alignItems: 'center', gap: '.85rem' }}>
                {post.shortId && (
                  <div className="planner-short-thumb" style={{ width: '3rem', height: '4.4rem' }}>
                    <MediaFrame kind="short" id={post.shortId} enabled />
                  </div>
                )}
                <div style={{ display: 'grid', gap: '.35rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '.45rem', flexWrap: 'wrap' }}>
                    <span className="studio-status" data-tone={statusTone(post.status)}>
                      <i />{post.status.replaceAll('_', ' ')}
                    </span>
                    <span className="studio-status" data-tone="neutral">
                      <Icon name="youtube" size={13} />
                      {post.platform || 'YouTube'} · {post.visibility === 'public' ? 'Public' : 'Private draft'}
                    </span>
                  </div>
                  {Number.isFinite(post.progress) && (
                    <small style={{ color: 'var(--muted)' }}>Progress: {post.progress}%</small>
                  )}
                </div>
              </div>

              <div className="planner-dialog-meta">
                {postTimes(post).map(({ label, time }) => (
                  <p key={label}>
                    <Icon name={label === 'Private upload time' ? 'clock' : 'planner'} size={14} />
                    <strong>{label}:</strong>
                    <time dateTime={time}>{new Date(time).toLocaleString()}</time>
                  </p>
                ))}
                {timezone && (
                  <p>
                    <Icon name="globe" size={14} />
                    <span>Local timezone: {timezone}</span>
                  </p>
                )}
                {post.attribution && (
                  <p>
                    <Icon name="check-circle" size={14} />
                    <span>{post.attribution}</span>
                  </p>
                )}
              </div>

              {canModifyQueued && editing && (
                <form
                  className="planner-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const d = new Date(uploadAt);
                    if (!Number.isFinite(+d)) {
                      toast.error('Choose a valid future time');
                      return;
                    }
                    onReschedule(
                      { id: post.id, title: title.trim() || post.title, uploadAt: d.toISOString() },
                      {
                        onSuccess: () => {
                          toast.success('Scheduled upload updated.');
                          setEditing(false);
                          onClose();
                        },
                        onError: (err) => toast.error(err?.message || 'Could not reschedule upload'),
                      },
                    );
                  }}
                >
                  <label className="planner-field">
                    <span>New title</span>
                    <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} required />
                  </label>
                  <label className="planner-field">
                    <span>New private upload time</span>
                    <Input type="datetime-local" value={uploadAt} onChange={(e) => setUploadAt(e.target.value)} required />
                  </label>
                  <div style={{ display: 'flex', gap: '.5rem' }}>
                    <Button type="submit" variant="primary" disabled={mutating}>Save schedule</Button>
                    <Button type="button" variant="secondary" onClick={() => setEditing(false)}>Cancel edit</Button>
                  </div>
                </form>
              )}

              {post.error && (
                <div className="planner-banner" data-tone={isReconnectError(post.error) ? 'warning' : 'error'} role="alert">
                  <div className="planner-banner-copy">
                    <Icon name="alert" size={16} />
                    <span>{postErrorMessage(post.error)}</span>
                  </div>
                  {isReconnectError(post.error) && (
                    <Link to="/social-hub" className="cf-button primary" onClick={onClose}>
                      Reconnect YouTube
                    </Link>
                  )}
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: '.75rem', flexWrap: 'wrap', paddingTop: '.25rem' }}>
                {canModifyQueued && !editing && (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={mutating}
                      onClick={() => {
                        setTitle(post.title || '');
                        setUploadAt(toLocalDatetimeValue(post.uploadAt));
                        setEditing(true);
                      }}
                    >
                      Reschedule
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={mutating}
                      onClick={() => {
                        onCancelUpload(post.id, {
                          onSuccess: () => {
                            toast.success('Scheduled upload cancelled.');
                            onClose();
                          },
                          onError: (err) => toast.error(err?.message || 'Could not cancel scheduled upload'),
                        });
                      }}
                    >
                      Cancel Scheduled Upload
                    </Button>
                  </>
                )}
                {post.remoteId && (
                  <a
                    href={`https://studio.youtube.com/video/${encodeURIComponent(post.remoteId)}/edit`}
                    target="_blank"
                    rel="noreferrer"
                    className="studio-external-link"
                  >
                    Review in YouTube Studio
                    <Icon name="external" size={14} />
                  </a>
                )}
                {post.shortId && (
                  <Link
                    to={`/social-hub?shortId=${encodeURIComponent(post.shortId)}`}
                    className="studio-external-link"
                    onClick={onClose}
                  >
                    Open in Social Accounts
                  </Link>
                )}
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
