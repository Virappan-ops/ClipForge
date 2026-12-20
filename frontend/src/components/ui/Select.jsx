import { useCallback, useState } from 'react';
import * as SelectPrimitive from '@animate-ui/react/primitives/radix-ui/select';
import { Icon } from './Identity.jsx';

const EMPTY_VALUE = '__cf_empty__';

function toInternal(val) {
  return val === '' || val == null ? EMPTY_VALUE : String(val);
}

function toExternal(val) {
  return val === EMPTY_VALUE ? '' : val;
}

/**
 * Animated Select built on @animate-ui/react/primitives/radix-ui/select.
 * Supports controlled (value/onValueChange/onChange) and uncontrolled (defaultValue/name/required) FormData usage.
 */
export function AnimatedSelect({
  options = [],
  value,
  defaultValue,
  onValueChange,
  onChange,
  name,
  required,
  disabled,
  placeholder = 'Select…',
  className = '',
  id,
  'aria-label': ariaLabel,
}) {
  const isControlled = value !== undefined;
  const [internal, setInternal] = useState(() => (defaultValue != null ? String(defaultValue) : ''));
  const [portalContainer, setPortalContainer] = useState(undefined);
  const current = isControlled ? (value == null ? '' : String(value)) : internal;

  const measureContainer = useCallback((node) => {
    const dialog = node?.closest?.('dialog') ?? undefined;
    setPortalContainer((prev) => (prev === dialog ? prev : dialog));
  }, []);

  function handleValueChange(nextInternal) {
    const next = toExternal(nextInternal);
    if (!isControlled) setInternal(next);
    onValueChange?.(next);
    onChange?.({ target: { name, value: next } });
  }

  return (
    <span ref={measureContainer} className={['cf-select-wrap', className].filter(Boolean).join(' ')}>
      {name && (
        <input
          type="text"
          name={name}
          value={current}
          required={required}
          disabled={disabled}
          onChange={() => {}}
          tabIndex={-1}
          aria-hidden="true"
          className="cf-hidden-control"
        />
      )}
      <SelectPrimitive.Root
        value={toInternal(current)}
        onValueChange={handleValueChange}
        disabled={disabled}
      >
        <SelectPrimitive.Trigger
          id={id}
          aria-label={ariaLabel}
          className="cf-select-trigger"
          data-placeholder={current === '' ? 'true' : undefined}
        >
          <SelectPrimitive.Value placeholder={placeholder} />
          <SelectPrimitive.Icon className="cf-select-chevron">
            <Icon name="arrow" size={14} />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>

        <SelectPrimitive.Portal container={portalContainer}>
          <SelectPrimitive.Content
            className="cf-select-content"
            position="popper"
            sideOffset={6}
            collisionPadding={12}
          >
            <SelectPrimitive.Viewport className="cf-select-viewport">
              {options.map(option => (
                <SelectPrimitive.Item
                  key={option.value === '' ? EMPTY_VALUE : option.value}
                  value={toInternal(option.value)}
                  disabled={option.disabled}
                  className="cf-select-item"
                >
                  <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                  <SelectPrimitive.ItemIndicator className="cf-select-check">
                    <Icon name="check" size={14} />
                  </SelectPrimitive.ItemIndicator>
                </SelectPrimitive.Item>
              ))}
            </SelectPrimitive.Viewport>
          </SelectPrimitive.Content>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>
    </span>
  );
}
