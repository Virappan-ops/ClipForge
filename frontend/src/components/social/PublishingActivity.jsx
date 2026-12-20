import { useState } from 'react';
import { Progress } from 'radix-ui';
import { Reveal } from '../ui/Controls.jsx';
import { Icon } from '../ui/Identity.jsx';
import { Input } from '../ui/Input.jsx';
import { AnimatedSelect } from '../ui/Select.jsx';
import { Button } from '../ui/Surfaces.jsx';
import { Empty } from '../ui/StudioData.jsx';
import PublishChecklist, { readChecklist } from './PublishChecklist.jsx';

function statusTone(status) {
  if (['published', 'private_review', 'completed'].includes(status)) return 'success';
  if (['failed', 'error', 'rejected'].includes(status)) return 'error';
  return 'neutral';
}

export default function PublishingActivity({ posts, busy, onRetry, onReconcile, onVisibility }) {
  return (
    <section className="social-panel" aria-label="Publishing activity">
      <header>
        <div className="social-panel-title">
          <Icon name="layers" size={18} />
          <h2>Publishing activity</h2>
        </div>
        {posts.length > 0 && (
          <span className="studio-status" data-tone="neutral">{posts.length}</span>
        )}
      </header>

      <div className="social-panel-body">
        {posts.length === 0 ? (
          <Empty icon="social-hub" title="No publishing activity yet">
            <p>Select a ready Short to upload privately to YouTube or prepare an export package.</p>
          </Empty>
        ) : (
          <Reveal>
            <div className="post-list">
              {posts.map(post => (
                <article key={post.id} className="post-card">
                  <div className="post-card-head">
                    <h3>{post.title}</h3>
                    <span className="studio-status" data-tone={statusTone(post.status)}>
                      <i />{post.status.replaceAll('_', ' ')}
                    </span>
                  </div>

                  <div className="post-progress">
                    <Progress.Root
                      className="meter"
                      value={Number.isFinite(post.progress) ? post.progress : 0}
                      aria-label={`${post.title} progress`}
                    >
                      <Progress.Indicator style={{ width: `${post.progress ?? 0}%` }} />
                    </Progress.Root>
                    <small>{post.progress ?? 0}%</small>
                  </div>

                  {(post.uploadAt || post.scheduledAt) && (
                    <div className="post-times">
                      {post.uploadAt && (
                        <p>
                          <Icon name="clock" size={14} />
                          Private upload time:{' '}
                          <time dateTime={post.uploadAt}>
                            {new Date(post.uploadAt).toLocaleString()}
                          </time>
                        </p>
                      )}
                      {post.scheduledAt && (
                        <p>
                          <Icon name="planner" size={14} />
                          Public release time:{' '}
                          <time dateTime={post.scheduledAt}>
                            {new Date(post.scheduledAt).toLocaleString()}
                          </time>
                        </p>
                      )}
                    </div>
                  )}

                  {post.error && (
                    <p className="preflight-box" data-tone="error" role="alert">
                      <Icon name="alert" size={15} />
                      <span>{post.error.replaceAll('_', ' ')}</span>
                    </p>
                  )}

                  {(post.remoteId || post.canRetry || post.canReconcile) && (
                    <div className="post-actions">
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
                      {post.canRetry && (
                        <Button
                          type="button"
                          variant="secondary"
                          className="social-btn-secondary"
                          disabled={busy}
                          onClick={() => onRetry(post.id)}
                        >
                          <Icon name="refresh" size={14} />
                          Retry private upload
                        </Button>
                      )}
                      {post.canReconcile && (
                        <Button
                          type="button"
                          variant="secondary"
                          className="social-btn-secondary"
                          disabled={busy}
                          onClick={() => onReconcile(post.id)}
                        >
                          <Icon name="check-circle" size={14} />
                          Check YouTube outcome
                        </Button>
                      )}
                    </div>
                  )}

                  {post.status === 'private_review' && (
                    <Visibility post={post} busy={busy} onVisibility={onVisibility} />
                  )}
                </article>
              ))}
            </div>
          </Reveal>
        )}
      </div>
    </section>
  );
}

function Visibility({ post, busy, onVisibility }) {
  const [action, setAction] = useState('');

  return (
    <form
      className="visibility-box social-form"
      onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const time = action === 'schedule' && new Date(form.get('time'));
        if (time && !Number.isFinite(+time)) return;
        onVisibility(post.id, {
          confirm: form.get('confirm') === 'on',
          action,
          checklist: readChecklist(form),
          ...(time && { publishAt: time.toISOString() }),
        });
      }}
    >
      <div className="visibility-title">
        <Icon name="planner" size={15} />
        <span>Change visibility after private review</span>
      </div>

      <fieldset disabled={busy}>
        <legend>Change visibility after private review</legend>

        <label className="social-field">
          <span>Action</span>
          <AnimatedSelect
            required
            value={action}
            onValueChange={setAction}
            placeholder="Choose an action"
            aria-label="Action"
            options={[
              { value: '', label: 'Choose an action' },
              { value: 'public', label: 'Publish publicly now' },
              { value: 'schedule', label: 'Schedule public release' },
            ]}
          />
        </label>

        {action === 'schedule' && (
          <label className="social-field">
            <span>Publish time (local time)</span>
            <Input name="time" type="datetime-local" required />
          </label>
        )}

        <PublishChecklist />

        <label className="social-check">
          <input name="confirm" required type="checkbox" />
          <span>Confirm this visibility change</span>
        </label>

        <Button type="submit" variant="primary" className="social-btn-primary">
          <Icon name="check-circle" size={15} />
          Send confirmed change
        </Button>
      </fieldset>
    </form>
  );
}
