import { Button as AnimateButton } from '@animate-ui/react/primitives/buttons/button';
import { useReducedMotion } from 'motion/react';

// Shared ClipForge Button built around @animate-ui/react/primitives/buttons/button
export function Button({
  asChild = false,
  variant = 'default',
  className = '',
  disabled = false,
  hoverScale,
  tapScale,
  ...props
}) {
  const reduced = useReducedMotion();
  const variantClass =
    variant === 'primary' ? 'primary' :
    variant === 'secondary' ? 'secondary' :
    variant === 'outline' ? 'outline' :
    variant === 'ghost' ? 'ghost' :
    variant === 'danger' ? 'danger' :
    variant === 'icon' ? 'cf-icon' : '';

  const baseClass = variant === 'icon' ? '' : 'cf-button';
  const noMotion = disabled || reduced;

  return (
    <AnimateButton
      asChild={asChild}
      disabled={disabled}
      hoverScale={noMotion ? 1 : (hoverScale ?? 1.015)}
      tapScale={noMotion ? 1 : (tapScale ?? 0.985)}
      className={[baseClass, variantClass, className].filter(Boolean).join(' ')}
      {...props}
    />
  );
}

export function Card({ className = '', ...props }) {
  return <section className={'cf-card ' + className} {...props} />;
}

export function Badge(props) {
  return <small className="cf-badge" {...props} />;
}

export function Heading({ label, title, page = false }) {
  const Element = page ? 'h1' : 'h2';
  return (
    <header className="section-head">
      <p className="eyebrow">{label}</p>
      <Element>{title}</Element>
    </header>
  );
}
