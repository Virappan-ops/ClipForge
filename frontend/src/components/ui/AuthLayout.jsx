import { Brand } from './Identity.jsx';
import { Reveal } from './Controls.jsx';
import FilmstripTransform from '../marketing/FilmstripTransform.jsx';
import { Link } from 'react-router-dom';

export function AuthLayout({ title, detail, children }) {
  return (
    <main className="auth-layout">
      <aside className="auth-art" aria-label="ClipForge workflow preview">
        <Brand />
        <div className="auth-art-copy">
          <p className="eyebrow"><i />Automated Shorts Studio</p>
          <h2>Long sessions.<br />Ready Shorts.</h2>
          <p>Upload gameplay or creator footage, review AI-suggested highlights, batch-render captioned 9:16 Shorts, and schedule straight to YouTube.</p>
        </div>
        <FilmstripTransform compact />
      </aside>
      <div className="auth-body">
        <Brand />
        <Reveal>
          <section className="auth-form">
            <h1>{title}</h1>
            <p className="form-detail">{detail}</p>
            {children}
          </section>
        </Reveal>
        <footer>
          <Link to="/">Back to home</Link>
          <Link to="/privacy">Privacy</Link>
        </footer>
      </div>
    </main>
  );
}
