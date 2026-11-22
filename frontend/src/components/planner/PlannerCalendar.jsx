import { postTimes } from '../../services/social.js';

export default function PlannerCalendar({ days, posts, onDropShort }) {
  return <div className="grid grid-cols-7 gap-1">
    {days.map(day => <section key={day.toISOString()} className="min-h-20 rounded border p-2"
      onDragOver={event => event.preventDefault()} onDrop={event => {
        event.preventDefault();
        onDropShort(event.dataTransfer.getData('text/plain'),day);
      }}>
      <h3>{day.toLocaleDateString(undefined,{weekday:'short',day:'numeric'})}</h3>
      {posts.flatMap(post => postTimes(post).filter(({time}) =>
        new Date(time).toDateString()===day.toDateString()).map(({label,time}) =>
        <p key={post.id+label}>{post.title} · {label} · <time dateTime={time}>
          {new Date(time).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'})}</time></p>))}
    </section>)}
  </div>;
}
