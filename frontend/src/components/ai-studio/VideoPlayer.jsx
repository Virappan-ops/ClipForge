import Panel from './Panel.jsx';
import ClipForgePlayer from '../ui/ClipForgePlayer.jsx';

export default function VideoPlayer({ playerRef, url, pending, error, onRetry, onReady, onError, available, onTime }) {
  return (
    <Panel
      title="Source preview"
      loading={pending}
      error={error}
      retry={onRetry}
      empty={!available ? 'Generated proxy unavailable.' : null}
    >
      {url && (
        <ClipForgePlayer
          playerRef={playerRef}
          src={url}
          aspect="16/9"
          ariaLabel="Video proxy"
          onTimeUpdate={(e) => onTime(e.currentTarget.currentTime)}
          onSeeked={(e) => onTime(e.currentTarget.currentTime)}
          onLoadedMetadata={onReady}
          onError={onError}
        />
      )}
    </Panel>
  );
}
