import { useState } from 'react';
import { postTimes } from '../../services/social.js';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function eventTone(status) {
  if (['published', 'private_review', 'completed'].includes(status)) return 'success';
  if (['failed', 'error', 'rejected'].includes(status)) return 'error';
  return 'neutral';
}

export default function PlannerCalendar({ days, posts, anchorMonth, mode, onDropShort, onSelectPost }) {
  const [dragDay, setDragDay] = useState('');
  const todayStr = new Date().toDateString();

  return (
    <div>
      <div className="calendar-weekdays" aria-hidden="true">
        {WEEKDAYS.map(name => <span key={name}>{name}</span>)}
      </div>

      <div className="calendar-grid">
        {days.map(day => {
          const dayIso = day.toISOString();
          const dayStr = day.toDateString();
          const isToday = dayStr === todayStr;
          const isOutside = mode === 'month' && typeof anchorMonth === 'number' && day.getMonth() !== anchorMonth;

          const dayEvents = posts.flatMap(post =>
            postTimes(post)
              .filter(({ time }) => new Date(time).toDateString() === dayStr)
              .map(({ label, time }) => ({ post, label, time }))
          );

          return (
            <section
              key={dayIso}
              className="calendar-day"
              data-today={isToday || undefined}
              data-outside={isOutside || undefined}
              data-drag-over={dragDay === dayIso || undefined}
              onDragOver={event => {
                event.preventDefault();
                if (dragDay !== dayIso) setDragDay(dayIso);
              }}
              onDragLeave={() => {
                if (dragDay === dayIso) setDragDay('');
              }}
              onDrop={event => {
                event.preventDefault();
                setDragDay('');
                onDropShort(event.dataTransfer.getData('text/plain'), day);
              }}
            >
              <div className="calendar-day-head">
                <h3>{day.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })}</h3>
                {dayEvents.length > 0 && (
                  <span style={{ fontSize: '.68rem', color: 'var(--muted)' }}>{dayEvents.length}</span>
                )}
              </div>

              <div className="calendar-events">
                {dayEvents.map(({ post, label, time }) => (
                  <button
                    type="button"
                    key={post.id + label}
                    className="calendar-event"
                    data-tone={eventTone(post.status)}
                    onClick={() => onSelectPost?.(post)}
                    title={`${post.title} · ${label} · ${post.status.replaceAll('_', ' ')}`}
                  >
                    <strong>{post.title}</strong>
                    <span>
                      {label === 'Private upload time' ? 'Upload' : 'Release'} ·{' '}
                      <time dateTime={time}>
                        {new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                      </time>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
