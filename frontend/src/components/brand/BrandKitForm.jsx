export default function BrandKitForm({studio}) {
  const {kit,kits,kitId,setKitId,logo,busy,act} = studio;
  return <section aria-label="Brand kits">
    <h2>Brand kit</h2>
    <label>Brand kit <select value={kitId} disabled={busy} onChange={event => setKitId(event.target.value)}>
      <option value="">New kit</option>
      {kits.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>
    <form key={kitId} onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void act('save',{name:fields.get('name'),colors:[fields.get('accent'),fields.get('secondary')],
        watermark:{pos:fields.get('position'),opacity:Number(fields.get('opacity')),scale:Number(fields.get('scale'))/100}});
    }}>
      <fieldset disabled={busy}>
        <label>Name <input name="name" required maxLength={80} defaultValue={kit?.name} /></label>
        <label>Accent color <input name="accent" type="color" defaultValue={kit?.colors[0]} /></label>
        <label>Secondary color <input name="secondary" type="color" defaultValue={kit?.colors[1]} /></label>
        <label>Position <select name="position" defaultValue={kit?.watermark?.pos ?? 'top-right'}>
          {['top-left','top-right','bottom-left','bottom-right'].map(pos => <option key={pos}>{pos}</option>)}
        </select></label>
        <label>Opacity <input name="opacity" type="number" required min="0" max="1" step=".01"
          defaultValue={kit?.watermark?.opacity ?? .7} /></label>
        <label>Scale (% of short edge) <input name="scale" type="number" required min="5" max="25" step=".1"
          defaultValue={(kit?.watermark?.scale ?? .15)*100} /></label>
        <button>{kit ? 'Save brand kit' : 'Create brand kit'}</button>
      </fieldset>
    </form>
    {kit && <form onSubmit={event => {
      event.preventDefault();
      void act('upload',new FormData(event.currentTarget).get('logo'));
    }}>
      <fieldset disabled={busy}><label>PNG logo <input name="logo" type="file" accept="image/png" required /></label>
        <button>Upload logo</button></fieldset>
    </form>}
    {logo.src && <img src={logo.src} alt="Brand logo" width="128" />}
    {logo.error && <p role="alert">{logo.error}</p>}
    {kit && <button disabled={busy} onClick={() => {
      if (window.confirm('Delete this brand kit? Drafts using it will need a new selection.')) void act('remove');
    }}>Delete brand kit</button>}
  </section>;
}
