import { forwardRef } from 'react';

export const Input = forwardRef(function Input({ className = '', type = 'text', ...props }, ref) {
  return (
    <input
      ref={ref}
      type={type}
      data-slot="input"
      className={['cf-input', className].filter(Boolean).join(' ')}
      {...props}
    />
  );
});
