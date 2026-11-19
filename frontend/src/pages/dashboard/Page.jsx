import { Link } from 'react-router-dom';
import { useDashboard } from '../../hooks/useDashboard.js';

function unavailable(value) {
  return value?.status === 'unavailable' ? 'Unavailable' : value;
}

export default function DashboardPage() {
  const { token, signIn, signInError, summary, activity, jobs, streamError } = useDashboard();
  return <main className="mx-auto max-w-5xl px-6 py-10">
    <h1 className="text-3xl font-semibold">Dashboard</h1>
    <p><Link to="/videos">Video Library</Link></p>
    {!token && <form className="mt-6 flex gap-2" onSubmit={(event) => {
      event.preventDefault(); const data = new FormData(event.currentTarget);
      void signIn(data.get('email'), data.get('password'));
    }}>
      <label>Email <input name="email" type="email" required /></label>
      <label>Password <input name="password" type="password" required /></label>
      <button type="submit">Sign in</button>
    </form>}
    {signInError && <p role="alert">{signInError}</p>}
    {token && <>
      {summary.isPending && <p role="status">Loading dashboard…</p>}
      {summary.error && <p role="alert">{summary.error.message}</p>}
      {summary.data && <>
        <section className="mt-8" aria-label="Totals">
          <h2 className="text-xl">Totals</h2>
          <p>Videos: {summary.data.totals.videos}</p>
          <p>Shorts: {unavailable(summary.data.totals.shorts)}</p>
          <p>Approved clips: {unavailable(summary.data.totals.approvedClips)}</p>
          <p>Weekly views: {unavailable(summary.data.weeklyViews)}</p>
        </section>
        <section className="mt-8" aria-label="Recent projects">
          <h2 className="text-xl">Recent projects</h2>
          {summary.data.recentProjects.length === 0 && <p>No projects yet.</p>}
          <ul>{summary.data.recentProjects.map((video) => <li key={video._id}>
            {video.title} · {video.status}</li>)}</ul>
        </section>
      </>}
      <section className="mt-8" aria-label="Processing queue">
        <h2 className="text-xl">Processing queue</h2>
        {streamError && <p role="status">{streamError}</p>}
        {jobs.length === 0 && <p>Checking processing status…</p>}
        <ul>{jobs.map((job) => <li key={job._id} className="mt-3 rounded-lg border p-3">
          <label htmlFor={`job-${job._id}`}>{job.type}: {job.state}</label>
          {job.percentageAvailable ? <>
            <progress className="ml-3" id={`job-${job._id}`} value={job.progress} max="100" />
            <span className="ml-2">{job.progress}%</span>
          </> : <span className="ml-2">Percentage unavailable</span>}
        </li>)}</ul>
      </section>
      <section className="mt-8" aria-label="Recent activity">
        <h2 className="text-xl">Recent activity</h2>
        {activity.error && <p role="alert">{activity.error.message}</p>}
        {activity.data?.activity.length === 0 && <p>No recent activity.</p>}
        <ul>{activity.data?.activity.map((item, index) =>
          <li key={`${item.kind}-${item.refId}-${index}`}>
            {item.kind === 'video' ? item.title : `${item.type}: ${item.state}`}
          </li>)}</ul>
      </section>
    </>}
  </main>;
}
