import { useState } from 'react';
import { Link } from 'react-router-dom';
import * as PopoverPrimitive from '@animate-ui/react/primitives/radix-ui/popover';
import { useBackgroundTasks } from '../hooks/useBackgroundTasks.js';
import { taskProgressMeta, taskTone } from '../services/tasks.js';
import { Icon } from './ui/Identity.jsx';
import { Button } from './ui/Surfaces.jsx';
import { dateLabel } from './ui/StudioData.jsx';

function TaskRow({ task, onNavigate }) {
  const tone = taskTone(task);
  const progress = taskProgressMeta(task);

  return (
    <li className="cf-task-item">
      <Link to={task.route} className="cf-task-link" onClick={onNavigate}>
        <div className="cf-task-top">
          <span className="cf-task-kind">{task.kindLabel}</span>
          <span className="studio-status" data-tone={tone}>
            <i />
            {task.stageLabel}
            {progress.percent !== null && progress.showBar ? ` · ${progress.percent}%` : ''}
          </span>
        </div>
        <strong className="cf-task-title">{task.title}</strong>
        <small className="cf-task-meta">
          {[task.resourceName, task.detail, dateLabel(task.updatedAt, true)].filter(Boolean).join(' · ')}
        </small>
        {progress.showBar && (
          <div className="cf-task-bar-track" aria-hidden="true">
            <div
              className={`cf-task-bar-fill${progress.indeterminate ? ' is-indeterminate' : ''}`}
              style={progress.indeterminate ? undefined : { width: `${Math.min(100, Math.max(2, progress.percent ?? 0))}%` }}
            />
          </div>
        )}
        {(task.error || task.waitingReason) && (
          <small className={tone === 'error' ? 'cf-task-error' : 'cf-task-reason'}>
            {task.error || task.waitingReason}
          </small>
        )}
      </Link>
    </li>
  );
}

export default function BackgroundTasksMenu() {
  const [open, setOpen] = useState(false);
  const query = useBackgroundTasks();
  const data = query.data;
  const active = data?.active ?? [];
  const recent = data?.recent ?? [];
  const activeCount = data?.activeCount ?? 0;
  const renderWorkerDown = data?.workerStatus?.render === false &&
    active.some(task => ['brand_render', 'short_export'].includes(task.kind));

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="cf-tasks-trigger"
          aria-label={`Background tasks (${activeCount} active)`}
        >
          <Icon name="layers" size={18} />
          <span className="cf-tasks-trigger-label">Tasks</span>
          {activeCount > 0 && (
            <span className="cf-tasks-badge" aria-hidden="true">{activeCount}</span>
          )}
        </Button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content className="cf-pop cf-tasks-pop" sideOffset={8} align="end" collisionPadding={12}>
          <header className="cf-tasks-head">
            <div>
              <strong>Background Tasks</strong>
              <small>
                {query.isPending && !data
                  ? 'Checking status…'
                  : `${activeCount} active · ${recent.length} recent`}
              </small>
            </div>
            <Button
              type="button"
              variant="icon"
              aria-label="Refresh background tasks"
              disabled={query.isFetching}
              onClick={() => query.refetch()}
            >
              <Icon name="refresh" size={16} />
            </Button>
          </header>

          {query.error && (
            <p className="cf-task-error cf-tasks-banner" role="alert">
              {query.error.message}
            </p>
          )}

          {renderWorkerDown && (
            <p className="cf-task-error cf-tasks-banner" role="status">
              Render worker is offline. Start the worker process to process queued renders.
            </p>
          )}

          <div className="cf-tasks-body">
            {active.length === 0 && recent.length === 0 && !query.isPending ? (
              <p className="cf-tasks-empty">No background tasks recorded yet.</p>
            ) : (
              <>
                {active.length > 0 && (
                  <section aria-label="Active background tasks">
                    <h3 className="cf-tasks-section-title">Active</h3>
                    <ul className="cf-tasks-list">
                      {active.map(task => (
                        <TaskRow key={task.id} task={task} onNavigate={() => setOpen(false)} />
                      ))}
                    </ul>
                  </section>
                )}
                {recent.length > 0 && (
                  <section aria-label="Recent background tasks">
                    <h3 className="cf-tasks-section-title">Recent</h3>
                    <ul className="cf-tasks-list">
                      {recent.map(task => (
                        <TaskRow key={task.id} task={task} onNavigate={() => setOpen(false)} />
                      ))}
                    </ul>
                  </section>
                )}
              </>
            )}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
