import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Dialog } from 'radix-ui';
import { toast } from 'sonner';
import { editApi } from '../../services/edits.js';
import { shortActions } from '../../services/shorts.js';
import { useShortFile } from '../../hooks/useShorts.js';
import { Status, dateLabel } from '../ui/StudioData.jsx';
import { Icon } from '../ui/Identity.jsx';
import { Menu, MenuItem, Confirm } from '../ui/Controls.jsx';
import { Button } from '../ui/Surfaces.jsx';
import { MediaFrame } from '../ui/MediaFrame.jsx';
import ClipForgePlayer from '../ui/ClipForgePlayer.jsx';

export default function ShortCard({
  short,
  posts,
  token,
  busy,
  change,
  selected,
  select,
  checked = false,
  onToggleCheck,
  onCustomize,
  onSelectVariant,
}) {
  const [action, setAction] = useState('');
  const queryClient = useQueryClient();
  const reEdit = useMutation({
    mutationFn: () => editApi(short.editId, token).reEdit(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['shorts'] });
      toast.success(res.reused ? 'Opened editable variant.' : 'Created editable draft variant.');
      if (onSelectVariant && res.shortId) {
        onSelectVariant(res.shortId);
      }
    },
    onError: (err) => toast.error(err.message),
  });
  const file = useShortFile(token, selected ? short.id : null);
  const progress = useQuery({
    queryKey: ['render-progress', token, short.editId, short.delivery, short.attempt],
    enabled: short.status === 'rendering' && Boolean(short.editId),
    queryFn: ({ signal }) => editApi(short.editId, token, signal).status(),
    refetchInterval: short.status === 'rendering' ? 2000 : false,
  });
  const current = progress.data;
  const percent = current?.shortId === short.id
    && current.delivery === short.delivery
    && current.attempt === short.attempt
    && current.status === 'rendering'
    ? current.percent
    : null;
  const editor = '/editor/' + encodeURIComponent(short.editId);
  const ready = short.status === 'ready';
  const showSourcePreview = !ready && Boolean(short.videoId);
  const visualStatus = short.canRetry || (short.status !== 'ready' && Boolean(short.renderError))
    ? 'failed'
    : short.status;

  return (
    <article className="short-tile">
      <div className="short-poster" data-source-preview={showSourcePreview ? 'true' : undefined}>
        <MediaFrame
          kind={ready ? 'short' : 'video'}
          id={ready ? short.id : short.videoId}
          enabled={ready || showSourcePreview}
        />
        {onToggleCheck && (
          <label
            style={{ position: 'absolute', top: '0.58rem', right: '0.58rem', zIndex: 2 }}
            aria-label={`Select ${short.title}`}
          >
            <input type="checkbox" checked={checked} onChange={() => onToggleCheck(short.id)} />
          </label>
        )}
        <Status value={visualStatus} />
        {showSourcePreview && <span className="short-source-tag">Source frame</span>}
        <span className="short-length">{short.duration.toFixed(1)} s</span>
        {ready ? (
          <Dialog.Root open={selected} onOpenChange={(open) => select(open ? short.id : null)}>
            <Dialog.Trigger className="poster-action" aria-label={'Preview ' + short.title}>
              <Icon name="show" size={16} />Preview
            </Dialog.Trigger>
            <Dialog.Portal>
              <Dialog.Overlay className="cf-overlay" />
              <Dialog.Content className="short-preview cf-dialog" aria-describedby={undefined}>
                <header>
                  <Dialog.Title>{short.title}</Dialog.Title>
                  <Dialog.Close className="cf-icon" aria-label="Close preview"><Icon name="close" size={17} /></Dialog.Close>
                </header>
                {file.error ? (
                  <p role="alert" className="form-error">{file.error.message}</p>
                ) : file.url ? (
                  <>
                    <ClipForgePlayer src={file.url} aspect="9/16" ariaLabel={'Short preview: ' + short.title} />
                    <div className="short-preview-actions">
                      <a className="cf-button primary" href={file.url} download={short.id + '.mp4'}>
                        <Icon name="download" size={15} />Download MP4
                      </a>
                      <Link className="cf-button secondary" to={'/planner?shortIds=' + encodeURIComponent(short.id)}>
                        <Icon name="planner" size={15} />Schedule
                      </Link>
                    </div>
                  </>
                ) : (
                  <p role="status">Loading preview…</p>
                )}
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        ) : (
          <span className="poster-caption">
            {short.stageLabel || (short.status === 'rendering' ? 'Rendering…' : short.canRetry ? 'Render failed' : 'Awaiting render')}
          </span>
        )}
      </div>

      <div className="short-info">
        <div>
          <h2 title={short.title}>{short.title}</h2>
          <Menu trigger={<Button type="button" variant="icon" aria-label={'Actions for ' + short.title}><Icon name="more" size={16} /></Button>}>
            <MenuItem disabled={busy} onSelect={() => setAction('delete')}>Delete Short</MenuItem>
            <MenuItem onSelect={() => onCustomize?.(short.id)}>Customize Short</MenuItem>
            {shortActions(short).map((a) => (
              <MenuItem key={a} disabled={busy} onSelect={() => setAction(a)}>
                {a === 'approve' ? 'Render MP4' : a === 'retry' ? 'Retry render' : 'Reject Short'}
              </MenuItem>
            ))}
            {['ready', 'rejected'].includes(short.status) && short.editId && (
              <MenuItem disabled={reEdit.isPending} onSelect={() => reEdit.mutate()}>Create customizable variant</MenuItem>
            )}
            {ready && (
              <>
                <MenuItem asChild><Link to={'/social-hub?shortId=' + encodeURIComponent(short.id)}>Publish to YouTube</Link></MenuItem>
                <MenuItem asChild><Link to={'/planner?shortIds=' + encodeURIComponent(short.id)}>Schedule in Planner</Link></MenuItem>
              </>
            )}
            {short.editId && (
              <MenuItem asChild>
                <Link to={editor}><Icon name="editor" />Open Legacy Editor</Link>
              </MenuItem>
            )}
          </Menu>
        </div>

        <p>
          {short.layout === 'gameplay_full' ? 'Center crop' : short.layout === 'blur_fill' ? 'Blur fill' : short.layout} · 9:16
          {short.captionStatus === 'available' ? ' · Captions on' : short.captionStatus === 'unavailable' ? ' · No transcript' : ''}
        </p>
        {posts.filter((p) => ['scheduled', 'published'].includes(p.status) || p.uploadAt).map((p) => (
          <p key={p.id}>
            YouTube · {p.status.replaceAll('_', ' ')}
            {p.status === 'scheduled' && p.scheduledAt
              ? ' · Public release ' + dateLabel(p.scheduledAt, true)
              : p.uploadAt
                ? ' · Private upload ' + dateLabel(p.uploadAt, true)
                : ''}
          </p>
        ))}
        {short.status === 'rendering' && (
          <div className="short-render-bar">
            <div className="short-batch-track">
              <div
                className="short-batch-fill"
                style={{ width: Number.isFinite(percent) ? `${percent}%` : '35%' }}
              />
            </div>
            <span>{Number.isFinite(percent) ? `${percent}%` : 'Working…'}</span>
          </div>
        )}
        {short.status !== 'ready' && short.waitingReason && !short.renderError && (
          <p className="text-xs">{short.waitingReason}</p>
        )}
        {short.renderError && <p className="form-error">{short.renderError}</p>}

        <div className="short-card-actions">
          <Button type="button" variant="secondary" onClick={() => onCustomize?.(short.id)}>
            Customize
          </Button>
          {short.status === 'draft' && (
            <Button type="button" variant="primary" disabled={busy} onClick={() => setAction('approve')}>
              Render MP4
            </Button>
          )}
          {short.canRetry && (
            <Button type="button" variant="primary" disabled={busy} onClick={() => setAction('retry')}>
              Retry render
            </Button>
          )}
          {ready && (
            <Link className="cf-button primary" to={'/planner?shortIds=' + encodeURIComponent(short.id)}>
              Schedule
            </Link>
          )}
        </div>
      </div>

      <Confirm
        open={Boolean(action)}
        onOpenChange={(open) => { if (!open) setAction(''); }}
        title={action === 'delete' ? 'Delete this Short permanently?' : action === 'reject' ? 'Reject this Short?' : action === 'retry' ? 'Retry this render?' : 'Queue MP4 render?'}
        description={action === 'delete' ? 'Removes managed render files and its unshared timeline. Source videos, independent exports and YouTube videos are preserved. Active or unresolved work prevents deletion.' : short.title}
        action="Confirm"
        onConfirm={() => change({ short, action }, { onSuccess: () => toast.success('Short updated.') })}
      />
    </article>
  );
}
