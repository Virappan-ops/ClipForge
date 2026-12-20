import { Status } from '../ui/StudioData.jsx';

const labels = { db: 'MongoDB', redis: 'Redis', 'ai-engine': 'AI engine' };

/** @param {{ services: import('../../types.js').HealthServices }} props */
export default function ServiceStatus({ services }) {
  return (
    <ul className="provider-readiness-list" aria-label="Service status">
      {Object.entries(services).map(([name, status]) => (
        <li key={name}>
          <div>
            <strong>{labels[name] || name}</strong>
            <small>{name}</small>
          </div>
          <Status value={status === 'up' ? 'available' : status} />
        </li>
      ))}
    </ul>
  );
}
