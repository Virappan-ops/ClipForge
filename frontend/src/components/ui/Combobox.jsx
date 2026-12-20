import { useMemo, useRef, useState } from 'react';
import * as PopoverPrimitive from '@animate-ui/react/primitives/radix-ui/popover';
import { Icon } from './Identity.jsx';
import { Input } from './Input.jsx';

/**
 * Searchable animated Combobox built on @animate-ui/react/primitives/radix-ui/popover.
 * Searches only the provided client-side options array. Preserves FormData + required validation.
 */
export function AnimatedCombobox({
  options = [],
  value,
  defaultValue,
  onValueChange,
  onChange,
  name,
  required,
  disabled,
  placeholder = 'Select…',
  searchPlaceholder = 'Search…',
  emptyText = 'No matches found.',
  className = '',
  id,
  'aria-label': ariaLabel,
}) {
  const isControlled = value !== undefined;
  const [internal, setInternal] = useState(() => (defaultValue != null ? String(defaultValue) : ''));
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const searchRef = useRef(null);

  const current = isControlled ? (value == null ? '' : String(value)) : internal;
  const selectedOption = options.find(opt => String(opt.value) === current);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(opt => String(opt.searchText ?? opt.label).toLowerCase().includes(q));
  }, [options, query]);

  function selectValue(nextVal) {
    const next = String(nextVal);
    if (!isControlled) setInternal(next);
    onValueChange?.(next);
    onChange?.({ target: { name, value: next } });
    setOpen(false);
    setQuery('');
  }

  function handleKeyDown(event) {
    if (!filtered.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(i => (i + 1) % filtered.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(i => (i - 1 + filtered.length) % filtered.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = filtered[activeIndex];
      if (target && !target.disabled) selectValue(target.value);
    }
  }

  return (
    <span className={['cf-combobox-wrap', className].filter(Boolean).join(' ')}>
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
      <PopoverPrimitive.Root
        open={open}
        onOpenChange={next => {
          setOpen(next);
          if (next) {
            setQuery('');
            setActiveIndex(0);
          }
        }}
      >
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            id={id}
            disabled={disabled}
            aria-label={ariaLabel}
            aria-expanded={open}
            aria-haspopup="listbox"
            className="cf-select-trigger cf-combobox-trigger"
            data-placeholder={!selectedOption || current === '' ? 'true' : undefined}
          >
            <span className="cf-combobox-value">
              {selectedOption ? selectedOption.label : placeholder}
            </span>
            <Icon name="arrow" size={14} />
          </button>
        </PopoverPrimitive.Trigger>

        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            className="cf-pop cf-combobox-content"
            sideOffset={6}
            align="start"
            collisionPadding={12}
            onOpenAutoFocus={e => {
              e.preventDefault();
              searchRef.current?.focus();
            }}
          >
            <div className="cf-combobox-search">
              <Icon name="search" size={14} />
              <Input
                ref={searchRef}
                type="search"
                value={query}
                onChange={e => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={handleKeyDown}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="cf-combobox-input"
              />
            </div>

            <div className="cf-combobox-list" role="listbox" aria-label={ariaLabel || placeholder}>
              {filtered.length === 0 ? (
                <p className="cf-combobox-empty">{emptyText}</p>
              ) : (
                filtered.map((option, idx) => {
                  const isSelected = String(option.value) === current;
                  const isActive = idx === activeIndex;
                  return (
                    <button
                      type="button"
                      key={option.value === '' ? '__empty__' : option.value}
                      role="option"
                      aria-selected={isSelected}
                      disabled={option.disabled}
                      data-active={isActive ? 'true' : undefined}
                      className="cf-select-item cf-combobox-item"
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => !option.disabled && selectValue(option.value)}
                    >
                      <span>{option.label}</span>
                      {isSelected && <Icon name="check" size={14} />}
                    </button>
                  );
                })
              )}
            </div>
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </span>
  );
}
