import { Input } from './ui/Input.jsx';
import { AnimatedSelect } from './ui/Select.jsx';
import { Button } from './ui/Surfaces.jsx';

export function UrlImportForm({ config, urlImport }) {
  const enabled = config.data?.enabled === true;
  return (
    <form className="library-form url-import" onSubmit={(event) => {
      event.preventDefault();
      if (!enabled || urlImport.isPending) return;
      const fields = new FormData(event.currentTarget);
      urlImport.mutate({
        title: fields.get('title'),
        sourceUrl: fields.get('url'),
        type: fields.get('permission'),
        attested: fields.get('attested') === 'on',
        ...(fields.get('creator') ? { creatorName: fields.get('creator') } : {}),
        ...(fields.get('evidence') ? { evidenceNote: fields.get('evidence') } : {}),
      });
    }}>
      <h2 className="text-xl">Import from YouTube</h2>
      {config.isPending && <p role="status">Checking URL import availability…</p>}
      {config.isError && <p role="alert">Import availability could not be checked. Upload a file instead.</p>}
      {config.isSuccess && !enabled && <p>URL import is disabled. Choose the File upload tab instead.</p>}
      <p>Import only videos you are licensed to download and use. Twitch imports are unavailable.</p>
      <p>You are responsible for having the rights to process and publish this content.</p>
      <fieldset className="grid gap-3" disabled={!enabled || urlImport.isPending}>
        <label>YouTube video URL <Input name="url" type="url" maxLength={2048} required /></label>
        <label>Title <Input name="title" maxLength={200} required /></label>
        <label>Creator <Input name="creator" maxLength={200} /></label>
        <label>Permission <AnimatedSelect name="permission" defaultValue="" required placeholder="Select permission" aria-label="Permission" options={[
          { value: '', label: 'Select permission', disabled: true },
          { value: 'licensed', label: 'Licensed' },
        ]} /></label>
        <label>Permission evidence <Input name="evidence" maxLength={2000} /></label>
        <label><input name="attested" type="checkbox" required /> I have a license to download and use this video.</label>
        <Button variant="primary" type="submit">{urlImport.isPending ? 'Importing…' : 'Import video'}</Button>
      </fieldset>
      {urlImport.error && <p role="alert">{urlImport.error.message}</p>}
      {urlImport.isSuccess && <p role="status">Video imported</p>}
    </form>
  );
}
