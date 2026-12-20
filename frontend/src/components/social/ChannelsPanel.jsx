import { useState } from 'react';
import { Confirm, Reveal } from '../ui/Controls.jsx';
import { Icon } from '../ui/Identity.jsx';
import { Button } from '../ui/Surfaces.jsx';
import { Empty } from '../ui/StudioData.jsx';

export default function ChannelsPanel({ accounts, busy, onConnect, onDisconnect }) {
  const [disconnectTarget, setDisconnectTarget] = useState(null);

  return (
    <section className="social-panel" aria-label="YouTube channels">
      <header>
        <div className="social-panel-title">
          <Icon name="youtube" size={18} />
          <h2>YouTube channels</h2>
        </div>
        <Button
          type="button"
          variant="primary"
          className="social-btn-primary"
          disabled={busy}
          onClick={onConnect}
        >
          <Icon name="link" size={15} />
          Connect YouTube
        </Button>
      </header>

      <div className="social-panel-body">
        {accounts.length === 0 ? (
          <Empty icon="youtube" title="No channels connected">
            <p>Connect a YouTube channel via OAuth to enable private uploads and scheduling.</p>
          </Empty>
        ) : (
          <Reveal>
            <div className="channel-list">
              {accounts.map(account => {
                const connected = account.status === 'connected';
                return (
                  <div className="channel-row" key={account.id}>
                    <div className="channel-meta">
                      <span className="channel-icon" aria-hidden="true">
                        <Icon name="youtube" size={17} />
                      </span>
                      <div>
                        <strong>{account.displayName}</strong>
                        <span
                          className="studio-status"
                          data-tone={connected ? 'success' : 'error'}
                          style={{ marginTop: '.2rem' }}
                        >
                          <i />{account.status}
                        </span>
                      </div>
                    </div>

                    {connected && (
                      <Button
                        type="button"
                        variant="danger"
                        className="social-btn-danger"
                        disabled={busy}
                        onClick={() => setDisconnectTarget(account)}
                      >
                        <Icon name="unlink" size={14} />
                        Disconnect
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </Reveal>
        )}

        <div className="platform-note">
          <Icon name="globe" size={16} />
          <span>
            Direct OAuth publishing and scheduling are supported for <strong>YouTube</strong>. Use <strong>Export package</strong> to prepare ready-to-post files and copy for YouTube, TikTok, Instagram and Facebook.
          </span>
        </div>
      </div>

      <Confirm
        open={Boolean(disconnectTarget)}
        onOpenChange={open => { if (!open) setDisconnectTarget(null); }}
        title="Disconnect YouTube channel?"
        description={
          disconnectTarget
            ? `Disconnect "${disconnectTarget.displayName}" from ClipForge? Existing scheduled uploads will require an active connection.`
            : ''
        }
        action="Disconnect"
        onConfirm={() => {
          if (disconnectTarget) {
            const targetId = disconnectTarget.id;
            setDisconnectTarget(null);
            onDisconnect(targetId);
          }
        }}
      />
    </section>
  );
}
