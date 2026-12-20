import { readLimitedBlob } from './aiStudio.js';

const origin = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';

export function brandApi(token, signal, fetchImpl = fetch) {
  async function request(path,{method='GET',body,form,blob} = {}) {
    const response = await fetchImpl(new URL('/api/brand'+path,origin),{
      method,signal,redirect:'error',
      headers:{Authorization:'Bearer '+token,...(body && {'Content-Type':'application/json'})},
      body:form ?? (body && JSON.stringify(body)),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error?.message ?? 'Brand Studio request failed ('+response.status+')');
    }
    if (response.status === 204) return;
    return blob ? readLimitedBlob(response,signal) : response.json();
  }
  const kit = id => '/kits/'+encodeURIComponent(id);
  return {
    list:() => request('/kits'),
    templates:() => request('/templates'),
    save:(id,body) => request(id ? kit(id) : '/kits',{method:id ? 'PATCH' : 'POST',body}),
    remove:id => request(kit(id),{method:'DELETE'}),
    logo:id => request(kit(id)+'/logo',{blob:true}),
    upload:(id,file) => {
      const form = new FormData();
      form.set('logo',file);
      return request(kit(id)+'/logo',{method:'PUT',form});
    },
    thumbnail:body => request('/thumbnail',{method:'POST',body,blob:true}),
    listRenders:videoId => request('/renders'+(videoId ? '?videoId='+encodeURIComponent(videoId) : '')),
    startRender:body => request('/renders',{method:'POST',body}),
    getRender:id => request('/renders/'+encodeURIComponent(id)),
    retryRender:id => request('/renders/'+encodeURIComponent(id)+'/retry',{method:'POST',body:{}}),
    renderFile:(id,download = false) => request('/renders/'+encodeURIComponent(id)+'/file'+(download ? '?download=1' : ''),{blob:true}),
  };
}

export function describeRenderStage(render) {
  if (!render) return null;
  const stage = render.stage;
  const status = render.status;
  const canRetry = Boolean(render.canRetry);
  const percent = Number.isFinite(render.percent) ? render.percent : null;
  const percentAvailable = Boolean(render.percentAvailable) && percent !== null;

  if (status === 'ready' || stage === 'ready') {
    return {
      kind: 'ready',
      badge: 'Ready',
      buttonLabel: 'Render Branded Video',
      isInFlight: false,
      showProgressBar: false,
      indeterminate: false,
      percent: 100,
      note: 'Rendered MP4 is ready for playback and download.',
      tone: 'success',
    };
  }
  if (canRetry || status === 'failed' || stage === 'failed') {
    return {
      kind: 'failed',
      badge: 'Failed',
      buttonLabel: 'Render Branded Video',
      isInFlight: false,
      showProgressBar: false,
      indeterminate: false,
      percent: null,
      note: render.error || render.waitingReason || 'Render failed.',
      tone: 'error',
    };
  }
  if (stage === 'recovery_required') {
    return {
      kind: 'recovery_required',
      badge: 'Recovery required',
      buttonLabel: 'Recovery required',
      isInFlight: true,
      showProgressBar: false,
      indeterminate: false,
      percent: percentAvailable ? percent : null,
      note: render.waitingReason || 'Previous render lease expired and requires offline recovery.',
      tone: 'error',
    };
  }
  if (stage === 'rendering' || (status === 'rendering' && !stage)) {
    return {
      kind: 'rendering',
      badge: percentAvailable ? `Rendering · ${percent}%` : 'Rendering',
      buttonLabel: 'Rendering…',
      isInFlight: true,
      showProgressBar: true,
      indeterminate: !percentAvailable,
      percent: percentAvailable ? percent : null,
      note: 'FFmpeg is encoding your 9:16 branded MP4.',
      tone: 'neutral',
    };
  }
  if (stage === 'waiting_worker') {
    return {
      kind: 'waiting_worker',
      badge: 'Worker offline',
      buttonLabel: 'Waiting for worker',
      isInFlight: true,
      showProgressBar: false,
      indeterminate: false,
      percent: null,
      note: render.waitingReason || 'Job is saved in queue, but no render worker process is currently running.',
      tone: 'error',
    };
  }
  if (stage === 'waiting_resource') {
    return {
      kind: 'waiting_resource',
      badge: render.stageLabel || 'Waiting',
      buttonLabel: 'Waiting for task',
      isInFlight: true,
      showProgressBar: false,
      indeterminate: false,
      percent: null,
      note: render.waitingReason || 'Waiting for another operation on this video to finish.',
      tone: 'neutral',
    };
  }
  if (stage === 'queued') {
    return {
      kind: 'queued',
      badge: render.stageLabel || 'Queued',
      buttonLabel: 'Queued…',
      isInFlight: true,
      showProgressBar: true,
      indeterminate: true,
      percent: null,
      note: render.waitingReason || 'Queued in BullMQ waiting for the render worker.',
      tone: 'neutral',
    };
  }
  return {
    kind: 'accepted',
    badge: render.stageLabel || 'Accepted',
    buttonLabel: 'Awaiting dispatch…',
    isInFlight: true,
    showProgressBar: true,
    indeterminate: true,
    percent: null,
    note: render.waitingReason || 'Accepted and saved; awaiting queue dispatch.',
    tone: 'neutral',
  };
}
