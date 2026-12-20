import { useQuery } from '@tanstack/react-query';
import ServiceStatus from '../../components/common/ServiceStatus.jsx';
import { Button } from '../../components/ui/Surfaces.jsx';
import { Icon } from '../../components/ui/Identity.jsx';
import { Loading } from '../../components/ui/Feedback.jsx';
import { Panel, Status } from '../../components/ui/StudioData.jsx';
import { useHealth } from '../../hooks/useHealth.js';
import { useSession } from '../../services/session.js';
import { aiStudioApi } from '../../services/aiStudio.js';

export default function HealthPage() {
  const { data, error, isPending, refetch } = useHealth();
  const token = useSession((s) => s.token);
  const capabilities = useQuery({
    queryKey: ['ai-capabilities', token],
    enabled: Boolean(token),
    queryFn: ({ signal }) => aiStudioApi.capabilities(token, signal),
    staleTime: 30_000,
    retry: 1,
  });

  const capData = capabilities.data;
  const gpuStatus = capData?.gpu?.status;

  return (
    <main className="studio-page" aria-label="Service health">
      <header className="studio-heading">
        <div>
          <h1>Service Health</h1>
          <p>Live status for local infrastructure, shared GPU execution lock, and configured AI providers.</p>
        </div>
        <Button variant="secondary" onClick={() => { void refetch(); if (token) void capabilities.refetch(); }} type="button">
          <Icon name="refresh" size={15} />Refresh
        </Button>
      </header>

      {isPending && <Loading />}
      {error && (
        <div className="ai-alert-banner" data-tone="error" role="alert">
          <Icon name="alert" size={16} />
          <div>
            <strong>Health check failed</strong>
            <p className="mt-0.5 text-xs">{error.message}</p>
          </div>
          <Button variant="secondary" onClick={() => refetch()} type="button">Retry</Button>
        </div>
      )}

      <div className="dashboard-grid">
        <div>
          {data && (
            <Panel
              title="Core services"
              action={<Status value={data.status === 'ok' ? 'available' : data.status} />}
            >
              <p className="sr-only" role="status">Overall status: {data.status}</p>
              <ServiceStatus services={data.services} />
            </Panel>
          )}
        </div>

        <div>
          {token && (
            <Panel title="AI providers & GPU lock" action={gpuStatus ? <Status value={gpuStatus} /> : null}>
              {capabilities.isPending && <p role="status">Checking AI capabilities…</p>}
              {capabilities.error && <p className="studio-error" role="status">Capabilities unavailable.</p>}
              {capData && (
                <ul className="provider-readiness-list">
                  <li>
                    <div>
                      <strong>Shared GPU Lock</strong>
                      <small>
                        {gpuStatus === 'recovery_required'
                          ? 'Requires guarded offline recovery'
                          : gpuStatus === 'busy'
                            ? 'Running local job'
                            : gpuStatus === 'idle'
                              ? 'Ready for local inference'
                              : 'Status unavailable'}
                      </small>
                    </div>
                    <Status value={gpuStatus || (capData.enhancedAvailable ? 'idle' : 'unavailable')} />
                  </li>
                  <li>
                    <div>
                      <strong>Ollama Vision</strong>
                      <small>{capData.capabilities?.vision?.model || 'Not configured'}</small>
                    </div>
                    <Status value={capData.capabilities?.vision?.status || (capData.capabilities?.vision?.available ? 'available' : 'unavailable')} />
                  </li>
                  <li>
                    <div>
                      <strong>Ollama Rerank</strong>
                      <small>{capData.capabilities?.rerank?.model || 'Not configured'}</small>
                    </div>
                    <Status value={capData.capabilities?.rerank?.status || (capData.capabilities?.rerank?.available ? 'available' : 'unavailable')} />
                  </li>
                  <li>
                    <div>
                      <strong>Gemini Cloud</strong>
                      <small>{capData.gemini?.model || capData.gemini?.configuredModels?.model || 'Optional cloud provider'}</small>
                    </div>
                    <Status value={capData.gemini?.status || (capData.gemini?.available ? 'available' : 'unavailable')} />
                  </li>
                </ul>
              )}
            </Panel>
          )}
        </div>
      </div>
    </main>
  );
}
