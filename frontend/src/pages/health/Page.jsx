import ServiceStatus from '../../components/common/ServiceStatus.jsx';
import { useHealth } from '../../hooks/useHealth.js';

export default function HealthPage() {
  const { data, error, isPending, refetch } = useHealth();
  return (
    <main className="mx-auto max-w-xl px-6 py-12">
      <h1 className="text-3xl font-semibold">ClipForge AI</h1>
      <p className="mt-2">Local service health</p>
      {isPending && <p className="mt-6" role="status">Checking services…</p>}
      {error && (
        <div className="status-error mt-6 rounded-lg p-4" role="alert">
          <p>{error.message}</p>
          <button className="mt-3 rounded-lg px-3 py-2" onClick={() => refetch()} type="button">
            Retry
          </button>
        </div>
      )}
      {data && (
        <section aria-label="Health details">
          <p className="mt-6" role="status">Overall status: {data.status}</p>
          <ServiceStatus services={data.services} />
        </section>
      )}
    </main>
  );
}
