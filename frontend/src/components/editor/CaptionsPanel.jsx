import { useState } from 'react';
import presets from '../../../../shared/edl/caption-presets.v1.json';
import { Input } from '../ui/Input.jsx';
import { AnimatedSelect } from '../ui/Select.jsx';
import { Button } from '../ui/Surfaces.jsx';

export default function CaptionsPanel({ caption, edl, onChange, locked }) {
  const [page, setPage] = useState(0);
  const config = edl.captions;
  const overrides = new Map((config?.wordOverrides ?? []).map(word => [word.key, word]));
  function update(fields) {
    onChange({ ...edl, captions: { ...config, ...fields } });
  }
  function save(event, word) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const edit = { key: word.key, w: form.get('text'), s: Number(form.get('start')), e: Number(form.get('end')) };
    if (edit.e <= edit.s) {
      const end = event.currentTarget.elements.end;
      end.setCustomValidity('End must be after start');
      end.reportValidity();
      return;
    }
    if (edit.w === word.w && edit.s === word.s && edit.e === word.e) overrides.delete(word.key);
    else overrides.set(word.key,edit);
    update({ wordOverrides: [...overrides.values()] });
  }
  const size = 20;
  const current = Math.min(page, Math.max(0, Math.ceil(caption.words.length/size)-1));
  return <section aria-label="Captions"><h2>Captions</h2>
    {caption.error && <p role="alert">{caption.error}</p>}
    <fieldset disabled={locked || caption.loading}>
      {!config && <Button type="button" variant="primary" onClick={caption.selectTranscript}>Enable captions from transcript</Button>}
      {config && <>
        <label><input type="checkbox" checked={config.enabled !== false}
          onChange={event => update({enabled:event.target.checked})} />Enable captions</label>
        <label>Caption preset <AnimatedSelect aria-label="Caption preset" value={config.presetId} onValueChange={presetId => update({presetId})} options={Object.entries(presets).map(([id,preset]) => ({ value: id, label: preset.label }))} /></label>
        <Button type="button" variant="secondary" onClick={() => {
          if (window.confirm('Select the latest transcript and replace the current word edits?')) {
            setPage(0);
            void caption.selectTranscript();
          }
        }}>Reselect transcript</Button>
      </>}
      {config && !caption.matched && <p role="status">The pinned transcript is loading or unavailable. Reselect it if it changed.</p>}
      {caption.matched && <>
        <p>Word times are in source seconds. Apply each edit to include it in autosave.</p>
        {caption.words.slice(current*size,(current+1)*size).map(word => {
          const value = overrides.get(word.key) ?? word;
          return <form key={JSON.stringify(value)} aria-label={'Caption word '+word.key} onSubmit={event => save(event,word)}>
            <label>Word <Input name="text" defaultValue={value.w} maxLength={180} /></label>
            <label>Start <Input name="start" type="number" min="0" step="any" defaultValue={value.s} required
              onInput={event => event.target.form.elements.end.setCustomValidity('')} /></label>
            <label>End <Input name="end" type="number" min="0" max={edl.assets[0].duration}
              step="any" defaultValue={value.e} required onInput={event => event.target.setCustomValidity('')} /></label>
            <Button type="submit" variant="secondary">Apply word edit</Button>
          </form>;
        })}
        <Button type="button" variant="secondary" disabled={current===0} onClick={() => setPage(current-1)}>Previous words</Button>
        <Button type="button" variant="secondary" disabled={(current+1)*size>=caption.words.length} onClick={() => setPage(current+1)}>Next words</Button>
      </>}
    </fieldset>
  </section>;
}
