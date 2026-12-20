import { useEffect, useState } from 'react';
import { OTPInput, REGEXP_ONLY_DIGITS } from '@animate-ui/react/primitives/input-otp';
import { Icon } from './Identity.jsx';
import { Input } from './Input.jsx';
import { Button } from './Surfaces.jsx';

export function Field({ label, children, ...props }) {
  return (
    <label className="cf-field">
      <span>{label}</span>
      {children || <Input {...props} />}
    </label>
  );
}

export function Password({ label = 'Password', ...props }) {
  const [shown, setShown] = useState(false);
  return (
    <Field label={label}>
      <span className="password-input">
        <Input {...props} aria-label={label} type={shown ? 'text' : 'password'} />
        <Button
          type="button"
          variant="icon"
          aria-label={(shown ? 'Hide ' : 'Show ') + label.toLowerCase()}
          aria-pressed={shown}
          onClick={() => setShown(!shown)}
        >
          <Icon name={shown ? 'hide' : 'show'} />
        </Button>
      </span>
    </Field>
  );
}

export function Otp() {
  const [code, setCode] = useState('');
  return (
    <div className="cf-field">
      <label htmlFor="cf-otp-input">Verification code</label>
      <OTPInput
        id="cf-otp-input"
        name="code"
        aria-label="Verification code"
        autoComplete="one-time-code"
        inputMode="numeric"
        pattern={REGEXP_ONLY_DIGITS}
        required
        maxLength={6}
        value={code}
        onChange={value => setCode(value.replace(/\D/g, ''))}
        containerClassName="cf-otp-container"
        render={({ slots }) => (
          <div className="cf-otp-group" role="group" aria-label="6-digit verification code">
            {slots.map((slot, index) => (
              <div
                key={index}
                data-slot="input-otp-slot"
                data-active={slot.isActive ? 'true' : undefined}
                className="cf-otp-slot"
              >
                {slot.char ?? (slot.hasFakeCaret ? <span className="cf-otp-caret" aria-hidden="true" /> : '·')}
              </div>
            ))}
          </div>
        )}
      />
    </div>
  );
}

export function maskedEmail(value) {
  const [local, domain] = value.split('@');
  return local.slice(0, 1) + '•••@' + domain;
}

export function useResend() {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(Date.now);
  const remaining = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => {
    if (!remaining) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [remaining]);
  return [
    remaining,
    () => {
      const time = Date.now();
      setNow(time);
      setUntil(time + 60000);
    },
  ];
}
