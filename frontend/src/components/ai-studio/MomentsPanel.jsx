import Panel from './Panel.jsx';

const metric = (value) => Number.isFinite(value) ? value.toFixed(2) : 'Unavailable';

export default function MomentsPanel({ moments, mutation, change, create, stageReasons, loading, error, retry, waiting }) {
  return <Panel title="Moments" error={error} retry={retry} loading={loading}
    empty={moments.length === 0 ? waiting ? 'Waiting for scoring.' : 'No suggested Moments available.' : null}>
    {mutation.error && <p role="alert" className="status-error">{mutation.error.message}</p>}
    {create.error && <p role="alert">{create.error.message}</p>}
    {create.isSuccess && <p role="status">Short available in Shorts Manager.</p>}
    <ul className="mt-3 grid gap-3">{moments.map((moment) =>
      <li key={moment._id} className="rounded border p-3">
        <h3 className="font-medium">{moment.category === 'none' ? 'Uncategorized' : moment.category.replaceAll('_', ' ')}</h3>
        <p>{moment.start.toFixed(2)}–{moment.end.toFixed(2)} s · Score {metric(moment.score)} · {moment.state}</p>
        <div className="my-2 flex flex-wrap gap-2">
          {moment.designation && <span className="status-row rounded px-2">{moment.designation}</span>}
          {moment.confidenceLabel && <span className="status-row rounded px-2">{moment.confidenceLabel}</span>}
        </div>
        <p>Vision confidence: {metric(moment.confidence)}</p>
        {stageReasons.map(({ name, error: reason }) => <p key={name}>{name === 'vision' ? 'Vision' : 'Rerank'} unavailable · {reason}</p>)}
        {Object.entries(moment.subScores ?? {}).map(([label, value]) => <p key={label}>{label}: {metric(value)}</p>)}
        {Object.entries(moment.signals ?? {}).map(([label, value]) => <p key={label}>{label}: {metric(value)}</p>)}
        <ul className="ml-4 list-disc">{moment.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
        <div className="mt-2 flex gap-2">
          <button type="button" className="px-2" disabled={mutation.isPending || moment.state === 'confirmed'}
            onClick={() => change({ id: moment._id, state: 'confirmed' })}>Confirm</button>
          <button type="button" className="px-2" disabled={mutation.isPending || moment.state === 'rejected'}
            onClick={() => change({ id: moment._id, state: 'rejected' })}>Reject</button>
        </div>
        {moment.state === 'confirmed' && <form className="mt-2 flex gap-2" onSubmit={event => {
          event.preventDefault();
          create.mutate({ id: moment._id, layout: new FormData(event.currentTarget).get('layout') });
        }}>
          <label>Layout <select name="layout"><option value="gameplay_full">Center crop</option>
            <option value="blur_fill">Blur fill</option></select></label>
          <button disabled={create.isPending}>Create Short</button>
        </form>}
      </li>)}</ul>
  </Panel>;
}
