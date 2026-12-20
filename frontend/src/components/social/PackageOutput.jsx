import { useState } from 'react';
import { toast } from 'sonner';
import { Reveal } from '../ui/Controls.jsx';
import { Icon } from '../ui/Identity.jsx';
import { AnimatedSelect } from '../ui/Select.jsx';
import { Button } from '../ui/Surfaces.jsx';

export default function PackageOutput({ manifest, busy, onDownloadFile }) {
  const copyKeys = Object.keys(manifest.copies || {});
  const [copyPlatform, setCopyPlatform] = useState(() => copyKeys[0] ?? 'youtube.txt');
  const [copyMessage, setCopyMessage] = useState('');

  const activePlatform = copyKeys.includes(copyPlatform) ? copyPlatform : (copyKeys[0] ?? '');
  const activeCopy = activePlatform ? manifest.copies[activePlatform] : '';

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(activeCopy);
      setCopyMessage('Copied.');
      toast.success('Platform text copied');
    } catch {
      setCopyMessage('Select the text to copy it manually.');
      toast.error('Clipboard unavailable — select text manually');
    }
  }

  return (
    <Reveal>
      <section className="social-panel" aria-label="Package files">
        <header>
          <div className="social-panel-title">
            <Icon name="package" size={18} />
            <h2>Package files</h2>
          </div>
          <a
            href="https://studio.youtube.com/"
            rel="noreferrer"
            target="_blank"
            className="studio-external-link"
          >
            Open YouTube Studio
            <Icon name="external" size={14} />
          </a>
        </header>

        <div className="social-panel-body">
          <div>
            <p className="social-field" style={{ marginBottom: '.5rem' }}>
              <span>Downloadable package assets</span>
            </p>
            <div className="package-files">
              {manifest.files.map(part => (
                <Button
                  type="button"
                  variant="secondary"
                  key={part}
                  className="package-file-btn"
                  disabled={busy}
                  onClick={() => onDownloadFile(part)}
                >
                  <Icon name="download" size={14} />
                  {part}
                </Button>
              ))}
            </div>
          </div>

          {copyKeys.length > 0 && (
            <div className="package-copy-box">
              <div className="package-copy-head">
                <label className="social-field" style={{ flex: '1 1 12rem' }}>
                  <span>Platform copy</span>
                  <AnimatedSelect
                    value={activePlatform}
                    aria-label="Platform copy"
                    onValueChange={val => {
                      setCopyPlatform(val);
                      setCopyMessage('');
                    }}
                    options={copyKeys.map(name => ({ value: name, label: name }))}
                  />
                </label>
              </div>

              <textarea
                aria-label="Platform copy text"
                readOnly
                value={activeCopy}
              />

              <div className="package-copy-actions">
                <Button
                  type="button"
                  variant="secondary"
                  className="social-btn-secondary"
                  onClick={handleCopy}
                >
                  <Icon name="copy" size={15} />
                  Copy platform text
                </Button>
                {copyMessage && (
                  <p role="status" style={{ fontSize: '.82rem', color: 'var(--muted)' }}>
                    {copyMessage}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    </Reveal>
  );
}
