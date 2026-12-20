import { Button, Heading } from '../../components/ui/Surfaces.jsx';
import { Link } from 'react-router-dom';
import { Brand, Icon } from '../../components/ui/Identity.jsx';
import { Reveal, ThemeMenu } from '../../components/ui/Controls.jsx';
import FilmstripTransform from '../../components/marketing/FilmstripTransform.jsx';

export function PublicHeader({ appearance, user }) {
  return (
    <header className="public-bar">
      <Brand />
      <nav aria-label="Public navigation">
        <a className="workflow-link" href="/#workflow">Workflow</a>
        <ThemeMenu {...appearance} />
        {user ? (
          <Link className="cf-button" to="/dashboard">Open workspace <Icon name="arrow" size={16} /></Link>
        ) : (
          <>
            <Link to="/login">Sign in</Link>
            <Link className="cf-button" to="/register">Get started <Icon name="arrow" size={16} /></Link>
          </>
        )}
      </nav>
    </header>
  );
}

export function Footer() {
  return (
    <footer className="public-foot">
      <Brand />
      <nav aria-label="Legal">
        <Link to="/privacy">Privacy policy</Link>
        <Link to="/terms">Terms of service</Link>
      </nav>
    </footer>
  );
}

const stages = [
  ['upload', 'Upload footage', 'Bring your recordings into the Video Library and document source permissions.'],
  ['ai-studio', 'Find the moments', 'Review AI-suggested highlights alongside transcripts, scenes, and the hype curve.'],
  ['shorts', 'Batch-create Shorts', 'Generate multiple captioned, watermarked 9:16 vertical Shorts in one automated pass.'],
  ['planner', 'Schedule & track', 'Plan private YouTube uploads, review releases, and monitor actual performance snapshots.'],
];

export default function Home({ appearance, user }) {
  return (
    <div className="public-wrap">
      <PublicHeader appearance={appearance} user={user} />
      <main>
        <div className="hero">
          <Reveal>
            <div className="hero-copy">
              <p className="eyebrow"><i />AI Shorts Automation</p>
              <h1>Long sessions.<br /><em>Short cuts.</em></h1>
              <p className="hero-deck">
                Turn long gaming and creator videos into captioned, branded vertical Shorts — and schedule them to YouTube from one calm workspace.
              </p>
              <div className="actions">
                <Button asChild variant="primary">
                  <Link to={user ? '/dashboard' : '/register'}>
                    {user ? 'Open workspace' : 'Create your workspace'}
                    <Icon name="arrow" size={16} />
                  </Link>
                </Button>
                <a href="#workflow">Explore workflow ↓</a>
              </div>
            </div>
          </Reveal>
          <FilmstripTransform />
        </div>
        <section className="workflow" id="workflow">
          <Heading label="The workflow" title="From long video to scheduled Shorts." />
          <div className="stage-grid">
            {stages.map(([icon, name, desc]) => (
              <article key={name}>
                <Icon name={icon} size={24} />
                <h3>{name}</h3>
                <p>{desc}</p>
              </article>
            ))}
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
