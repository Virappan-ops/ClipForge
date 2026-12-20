export function metadataLabel(value) {
  if (value?.source === 'ai') return `AI suggested · ${value.provider || 'provider'}${value.model ? ' / ' + value.model : ''}`;
  if (value?.source === 'user') return 'User edited';
  if (value?.source === 'deterministic') return 'Source-derived';
  if (value?.source === 'fallback') return 'Source-derived fallback · requested AI did not supply this field';
  if (value?.source === 'unavailable') return 'Unavailable';
  return 'Origin not recorded';
}
