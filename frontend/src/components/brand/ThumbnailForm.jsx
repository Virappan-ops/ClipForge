import { useRef, useState } from 'react';

export default function ThumbnailForm({studio}) {
  const {videos,videoId,setVideoId,proxy,templates,busy,act,thumbnail} = studio;
  const video = useRef(null);
  const [seconds,setSeconds] = useState('');
  return <section aria-label="Thumbnail"><h2>Thumbnail</h2>
    <label>Source video <select value={videoId} disabled={busy} onChange={event => {
      setVideoId(event.target.value); setSeconds('');
    }}><option value="">Select a video</option>
      {videos.map(item => <option key={item._id} value={item._id}>{item.title}</option>)}
    </select></label>
    {proxy.error && <p role="status">{proxy.error} Enter a frame time manually.</p>}
    {proxy.src && <><video key={videoId} ref={video} width="480" src={proxy.src} controls />
      <button disabled={busy} onClick={() => setSeconds(String(video.current.currentTime))}>Use current frame</button></>}
    <form onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void act('thumbnail',{seconds:Number(seconds),template:fields.get('template'),title:fields.get('title')});
    }}>
      <fieldset disabled={!videoId || busy}>
        <label>Frame time (seconds) <input type="number" required min="0" step="any"
          value={seconds} onChange={event => setSeconds(event.target.value)} /></label>
        <label>Template <select name="template" required>
          {templates.map(template => <option key={template.id} value={template.id}>{template.name}</option>)}
        </select></label>
        <label>Headline <textarea name="title" rows="2" required maxLength={160} /></label>
        <p>Use one or two lines, up to 38 characters each.</p>
        <button>Generate thumbnail</button>
      </fieldset>
    </form>
    {thumbnail && <><img src={thumbnail} width="480" alt="Generated thumbnail" />
      <a href={thumbnail} download="clipforge-thumbnail.png">Download thumbnail PNG</a></>}
  </section>;
}
