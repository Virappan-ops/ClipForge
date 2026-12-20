import { z } from 'zod';
import { generateThumbnail } from '../brand/brand.media.js';
import { metadataInput, sourceForPublish, withAttribution } from './publish.service.js';

export const packageInput = metadataInput.extend({seconds:z.number().nonnegative(),
  template:z.enum(['clutch','highlight','versus']),thumbnailTitle:z.string().min(1).max(160)});
const platformTextFiles = ['youtube.txt','tiktok.txt','instagram.txt','facebook.txt'];
export const packageFiles = ['video.mp4','metadata.json','thumbnail.png',...platformTextFiles];

export async function exportPart(userId,shortId,part,input,res) {
  const {file,video,attribution} = await sourceForPublish(userId,shortId);
  const description = withAttribution(input.description,attribution);
  const metadata = {title:input.title,description,hashtags:input.hashtags,attribution};
  const text = [metadata.title,metadata.description,metadata.hashtags.map(tag => '#'+tag).join(' ')].filter(Boolean).join('\n\n');
  const copies = Object.fromEntries(platformTextFiles.map(name => [name,text]));
  if (Object.hasOwn(copies,part)) return res.attachment(part).type('text/plain').send(copies[part]);
  switch (part) {
    case 'manifest': return res.json({files:packageFiles,copies});
    case 'metadata.json': return res.attachment(part).json(metadata);
    case 'video.mp4': return res.attachment(part).type('video/mp4').sendFile(file, { dotfiles: 'allow' });
    case 'thumbnail.png': {
      const abort = new AbortController();
      const cancel = () => abort.abort();
      res.once('close',cancel);
      try {
        const png = await generateThumbnail(video,{seconds:input.seconds,template:input.template,title:input.thumbnailTitle},abort.signal);
        return res.attachment(part).type('image/png').send(png);
      } finally { res.off('close',cancel); }
    }
  }
}
