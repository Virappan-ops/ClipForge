import Panel from './Panel.jsx';

export default function TranscriptPanel({ words, canSeek, seek, error, retry, loading,
  waiting, hasNextPage, nextPage, fetchingNext }) {
  return <Panel title="Transcript" error={error} retry={retry} loading={loading}
    empty={words.length === 0 ? waiting ? 'Waiting for transcription.' : 'No transcript words available.' : null}>
    {words.length > 0 && <p className="my-3 max-h-56 overflow-auto leading-8">
      {words.map(({ w, s, e }, index) => <button key={`${s}-${e}-${index}`} className="mr-1 rounded px-1"
        type="button" disabled={!canSeek} aria-label={`Seek to ${s.toFixed(2)} seconds: ${w}`}
        onClick={() => seek(s)}>{w}</button>)}
    </p>}
    {hasNextPage && <button type="button" onClick={nextPage} disabled={fetchingNext}>
      {fetchingNext ? 'Loading words…' : 'Load more words'}
    </button>}
  </Panel>;
}
