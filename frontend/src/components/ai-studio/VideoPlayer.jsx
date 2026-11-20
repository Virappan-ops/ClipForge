import Panel from './Panel.jsx';

export default function VideoPlayer({ playerRef, url, pending, error, onRetry, onReady, onError, available }) {
  return <Panel title="Video" loading={pending} error={error} retry={onRetry}
    empty={!available ? 'Generated proxy unavailable.' : null}>
    {url && <video aria-label="Video proxy" ref={playerRef} src={url} className="mt-3 aspect-video w-full"
      controls preload="metadata" onLoadedMetadata={onReady} onError={onError} />}
  </Panel>;
}
