export default function Panel({ title, error, retry, loading, empty, children }) {
  return <section className="rounded-lg border p-4" aria-label={title}>
    <h2 className="text-xl font-medium">{title}</h2>
    {error && <div role="alert" className="status-error mt-2">
      <p>{error.message}</p>{retry && <button type="button" onClick={retry}>Retry</button>}
    </div>}
    {loading && <p role="status">Loading {title.toLowerCase()}…</p>}
    {!error && !loading && empty && <p>{empty}</p>}
    {children}
  </section>;
}
