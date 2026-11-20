import Panel from './Panel.jsx';

const labels = { transcribe: 'Transcription', scenes: 'Scene detection',
  signals: 'Signals and candidates', score: 'Scoring', vision: 'Vision', rerank: 'Rerank' };
const stages = ['transcribe', 'scenes', 'signals', 'score'];

export default function AnalysisProgress({ run, active, ready, loading, error, retryPoll, mutation, start }) {
  return <Panel title="Analysis" loading={loading} error={error} retry={retryPoll}>
    {run && <p role="status" className="mt-2">Run status: {run.status}</p>}
    {active && <p>Analysis is in progress.</p>}
    {run && <ul className="my-3 grid gap-2">
      {run.stages.map((stage) => <li key={stage.name}>
        <strong>{labels[stage.name] || stage.name}</strong> · {stage.status}
        {stage.error && <p>{stage.error}</p>}
      </li>)}
    </ul>}
    {mutation.error && <p role="alert" className="status-error">{mutation.error.message}</p>}
    <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={(event) => {
      event.preventDefault();
      const stage = new FormData(event.currentTarget).get('stage');
      start(stage ? { stages: [stage] } : {});
    }}>
      <label>Stages <select name="stage" disabled={!ready || active || mutation.isPending || Boolean(error)}>
        <option value="">Full analysis</option>
        {stages.map((stage) => <option key={stage} value={stage}>{labels[stage]}</option>)}
      </select></label>
      <button type="submit" className="px-2" disabled={!ready || active || mutation.isPending || Boolean(error)}>
        Start analysis
      </button>
      {run?.canRetry && <button type="button" className="px-2" disabled={!ready || active || mutation.isPending}
        onClick={() => start({ retryRunId: run.id })}>Retry failed stage</button>}
    </form>
    {!ready && <p className="mt-2">Analysis requires the generated audio and proxy.</p>}
    {!loading && !run && !mutation.isPending && !error && <p>No analysis run for this video.</p>}
  </Panel>;
}
