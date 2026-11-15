const labels = { db: 'MongoDB', redis: 'Redis', 'ai-engine': 'AI engine' };

/** @param {{ services: import('../../types.js').HealthServices }} props */
export default function ServiceStatus({ services }) {
  return (
    <ul className="mt-6 grid gap-3" aria-label="Service status">
      {Object.entries(services).map(([name, status]) => (
        <li className="status-row flex items-center justify-between rounded-lg p-4" key={name}>
          <span>{labels[name] || name}</span>
          <span className={status === 'up' ? 'status-up' : 'status-down'}>{status}</span>
        </li>
      ))}
    </ul>
  );
}
