import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Tabs } from 'radix-ui';
import { useSession } from '../../services/session.js';
import { useSocialHub } from '../../hooks/useSocialHub.js';
import PublishChecklist, { readChecklist } from '../../components/social/PublishChecklist.jsx';
import ChannelsPanel from '../../components/social/ChannelsPanel.jsx';
import PackageOutput from '../../components/social/PackageOutput.jsx';
import PublishingActivity from '../../components/social/PublishingActivity.jsx';
import { Icon } from '../../components/ui/Identity.jsx';
import { Input } from '../../components/ui/Input.jsx';
import { AnimatedSelect } from '../../components/ui/Select.jsx';
import { AnimatedCombobox } from '../../components/ui/Combobox.jsx';
import { Button } from '../../components/ui/Surfaces.jsx';
import { Loading } from '../../components/ui/Feedback.jsx';
import { Empty } from '../../components/ui/StudioData.jsx';
import { Reveal } from '../../components/ui/Controls.jsx';
import '../../styles/social-hub.css';

export default function SocialHubPage() {
  const token = useSession(state => state.token);
  const [params] = useSearchParams();
  const connection = params.get('connection');

  return (
    <main className="studio-page social-page" aria-label="Social Hub">

      <header className="social-heading">
        <div>
          <h1>Social Hub</h1>
          <p>Connect YouTube channels, run private uploads, and prepare cross-platform export packages.</p>
        </div>
        <nav className="social-shortcuts" aria-label="Related pages">
          <Link to="/shorts"><Icon name="shorts" size={15} />Shorts Manager</Link>
          <Link to="/planner"><Icon name="planner" size={15} />Content Planner</Link>
          <Link to="/analytics"><Icon name="analytics" size={15} />Analytics</Link>
        </nav>
      </header>

      {connection && (
        <p
          className="social-banner"
          data-tone={connection === 'connected' ? 'success' : 'error'}
          role="status"
        >
          <Icon name={connection === 'connected' ? 'check-circle' : 'alert'} size={17} />
          <span>
            {connection === 'connected'
              ? 'YouTube channel connected.'
              : connection === 'denied'
                ? 'YouTube connection was declined.'
                : 'YouTube connection failed or expired.'}
          </span>
        </p>
      )}

      {!token ? <Loading /> : <Hub token={token} selected={params.get('shortId') ?? ''} />}
    </main>
  );
}

function Hub({ token, selected }) {
  const [shortId, setShortId] = useState(selected);
  const hub = useSocialHub(token, shortId);
  const ready = hub.shorts.find(short => short.id === shortId);
  const connectedAccounts = hub.accounts.filter(account => account.status === 'connected');

  function submit(event, action) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const metadata = {
      title: form.get('title'),
      description: form.get('description'),
      hashtags: String(form.get('hashtags'))
        .split(/\s+/)
        .filter(Boolean)
        .map(tag => tag.replace(/^#/, '')),
    };
    if (action === 'upload') {
      void hub.act('upload', {
        ...metadata,
        shortId,
        accountId: form.get('accountId'),
        checklist: readChecklist(form),
        madeForKids: form.get('audienceChoice') === 'yes',
        synthetic: form.get('synthetic') === 'on',
        paidPromotion: form.get('paidPromotion') === 'on',
      });
    } else {
      void hub.act('manifest', shortId, {
        ...metadata,
        seconds: Number(form.get('seconds')),
        template: form.get('template'),
        thumbnailTitle: form.get('thumbnailTitle'),
      });
    }
  }

  return (
    <>
      {hub.error && (
        <p className="social-banner" data-tone="error" role="alert">
          <Icon name="alert" size={17} />
          <span>{hub.error}</span>
        </p>
      )}

      <div className="social-layout">
        {/* Left column: Publishing & Export studio */}
        <div className="social-col">
          <section className="social-panel" aria-label="Publish and export">
            <header>
              <div className="social-panel-title">
                <Icon name="social-hub" size={18} />
                <h2>Publish &amp; Export</h2>
              </div>
              {hub.busy && <span className="social-spinner" aria-label="Working…" />}
            </header>

            <div className="social-panel-body">
              <label className="short-picker">
                <span>Ready Short</span>
                <AnimatedCombobox
                  value={shortId}
                  onValueChange={setShortId}
                  aria-label="Ready Short"
                  placeholder="Choose a Short"
                  searchPlaceholder="Search ready Shorts…"
                  options={[
                    { value: '', label: 'Choose a Short' },
                    ...hub.shorts.map(short => ({ value: short.id, label: short.title })),
                  ]}
                />
              </label>

              {!hub.shorts.length && (
                <Empty icon="shorts" title="No ready Shorts available">
                  <p>Approve and render a Short in <Link to="/shorts" style={{ color: 'var(--accent)', textDecoration: 'underline' }}>Shorts Manager</Link> first.</p>
                </Empty>
              )}

              {hub.shorts.length > 0 && !ready && (
                <Empty icon="upload" title="Select a Short to publish or export">
                  <p>Choose a rendered Short above to upload privately to YouTube or generate a multi-platform export package.</p>
                </Empty>
              )}

              {ready && (
                <Reveal key={shortId}>
                  <div style={{ display: 'grid', gap: '1rem' }}>
                    {hub.preflight?.error && (
                      <p className="preflight-box" data-tone="error" role="alert">
                        <Icon name="alert" size={16} />
                        <span>{hub.preflight.error}</span>
                      </p>
                    )}

                    {hub.preflight?.attribution && (
                      <p className="preflight-box" data-tone="neutral">
                        <Icon name="check-circle" size={16} />
                        <span>{hub.preflight.attribution}</span>
                      </p>
                    )}

                    {hub.preflight?.checks && (
                      <ul className="grid gap-1 text-xs" aria-label="Publishing readiness checklist">
                        {[
                          ['renderedMp4Ready', 'Rendered MP4 verified'],
                          ['permissionAttested', 'Source permission attested'],
                          ['attributionResolved', 'Source attribution resolved'],
                          ['youtubeConnected', 'YouTube channel connected'],
                          ['metadataComplete', 'Title & description valid'],
                        ].map(([key, label]) => (
                          <li key={key} className="flex items-center gap-1">
                            <Icon name={hub.preflight.checks[key] ? 'check-circle' : 'alert'} size={14} />
                            <span>{label}</span>
                          </li>
                        ))}
                      </ul>
                    )}

                    {!hub.preflight && (
                      <p className="preflight-box" data-tone="neutral" role="status">
                        <span className="social-spinner" />
                        <span>Checking source permissions and preflight requirements…</span>
                      </p>
                    )}

                    <Tabs.Root defaultValue="upload">
                      <Tabs.List className="social-tabs" aria-label="Publishing mode">
                        <Tabs.Trigger value="upload">
                          <Icon name="upload" size={15} />
                          Private upload
                        </Tabs.Trigger>
                        <Tabs.Trigger value="package">
                          <Icon name="package" size={15} />
                          Export package
                        </Tabs.Trigger>
                      </Tabs.List>

                      <Tabs.Content value="upload">
                        <form
                          key={shortId + ':upload'}
                          className="social-form"
                          onSubmit={event => submit(event, 'upload')}
                        >
                          <fieldset disabled={hub.busy || !connectedAccounts.length || !hub.preflight || !!hub.preflight.error}>
                            <legend>Private upload</legend>

                            {!connectedAccounts.length && (
                              <p className="preflight-box" data-tone="neutral">
                                <Icon name="youtube" size={16} />
                                <span>Connect a YouTube channel in the channels panel to enable private uploads.</span>
                              </p>
                            )}

                            <label className="social-field">
                              <span>Destination channel</span>
                              <AnimatedCombobox
                                name="accountId"
                                required
                                defaultValue=""
                                aria-label="Destination channel"
                                placeholder="Choose a channel"
                                searchPlaceholder="Search channels…"
                                options={[
                                  { value: '', label: 'Choose a channel' },
                                  ...connectedAccounts.map(account => ({
                                    value: account.id,
                                    label: account.displayName,
                                  })),
                                ]}
                              />
                            </label>

                            <Metadata title={ready.title} description={ready.description} hashtags={ready.hashtags} />

                            <label className="social-field">
                              <span>Made for kids</span>
                              <AnimatedSelect
                                name="audienceChoice"
                                required
                                defaultValue=""
                                placeholder="Choose audience"
                                aria-label="Made for kids"
                                options={[
                                  { value: '', label: 'Choose audience' },
                                  { value: 'yes', label: 'Yes' },
                                  { value: 'no', label: 'No' },
                                ]}
                              />
                            </label>

                            <label className="social-check">
                              <input type="checkbox" name="paidPromotion" />
                              <span>Contains paid promotion</span>
                            </label>

                            <label className="social-check">
                              <input type="checkbox" name="synthetic" />
                              <span>Contains altered or synthetic content that requires disclosure</span>
                            </label>

                            <PublishChecklist />

                            <div>
                              <Button type="submit" variant="primary" className="social-btn-primary">
                                <Icon name="upload" size={15} />
                                Upload as private
                              </Button>
                              <p className="mt-1 text-xs" style={{ color: 'var(--muted)' }}>
                                Uploads privately to YouTube so you can review before publishing publicly.
                              </p>
                            </div>
                          </fieldset>
                        </form>
                      </Tabs.Content>

                      <Tabs.Content value="package">
                        <form
                          key={shortId + ':package'}
                          className="social-form"
                          onSubmit={event => submit(event, 'package')}
                        >
                          <fieldset disabled={hub.busy || !hub.preflight || !!hub.preflight.error}>
                            <legend>Export package</legend>

                            <Metadata title={ready.title} description={ready.description} hashtags={ready.hashtags} />

                            <div className="social-form-row">
                              <label className="social-field">
                                <span>Source frame time (seconds)</span>
                                <Input
                                  name="seconds"
                                  type="number"
                                  min="0"
                                  step="any"
                                  defaultValue="0"
                                  required
                                />
                              </label>

                              <label className="social-field">
                                <span>Template</span>
                                <AnimatedSelect
                                  name="template"
                                  defaultValue="clutch"
                                  aria-label="Template"
                                  options={[
                                    { value: 'clutch', label: 'Clutch' },
                                    { value: 'highlight', label: 'HIGHLIGHT' },
                                    { value: 'versus', label: 'Versus' },
                                  ]}
                                />
                              </label>
                            </div>

                            <label className="social-field">
                              <span>Thumbnail headline</span>
                              <Input name="thumbnailTitle" maxLength={38} required />
                            </label>

                            <div>
                              <Button type="submit" variant="primary" className="social-btn-primary">
                                <Icon name="package" size={15} />
                                Prepare export package
                              </Button>
                            </div>
                          </fieldset>
                        </form>
                      </Tabs.Content>
                    </Tabs.Root>
                  </div>
                </Reveal>
              )}
            </div>
          </section>

          {hub.manifest && hub.manifest.id === shortId && (
            <PackageOutput
              manifest={hub.manifest}
              busy={hub.busy}
              onDownloadFile={part => void hub.act('file', part)}
            />
          )}
        </div>

        {/* Right column: Channels & Publishing activity */}
        <div className="social-col">
          <ChannelsPanel
            accounts={hub.accounts}
            busy={hub.busy}
            onConnect={() => void hub.act('connect')}
            onDisconnect={id => void hub.act('disconnect', id)}
          />

          <PublishingActivity
            posts={hub.posts}
            busy={hub.busy}
            onRetry={id => void hub.act('retry', id)}
            onReconcile={id => void hub.act('reconcile', id)}
            onVisibility={(id, body) => void hub.act('visibility', id, body)}
          />
        </div>
      </div>
    </>
  );
}

function Metadata({ title, description = '', hashtags = [] }) {
  return (
    <>
      <label className="social-field">
        <span>Title</span>
        <Input name="title" defaultValue={title} maxLength={100} required />
      </label>
      <label className="social-field">
        <span>Description</span>
        <textarea name="description" defaultValue={description} maxLength={5000} />
      </label>
      <label className="social-field">
        <span>Hashtags</span>
        <Input name="hashtags" defaultValue={hashtags.map((t) => `#${t}`).join(' ')} placeholder="#gta6 #gaming #shorts" />
      </label>
    </>
  );
}
