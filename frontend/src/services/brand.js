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
  };
}
