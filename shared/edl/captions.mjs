import { compileClipTiming, sourceOffsetToOutputOffset } from './timing.mjs';

export const captionsEnabled = edl => Boolean(edl.captions && edl.captions.enabled !== false);

// Build cue times in ASS centiseconds. Keep each phrase inside one output clip.
export function captionCues(edl, words, { primaryVideoId } = {}) {
  if (!captionsEnabled(edl)) return [];
  const { offset, wordOverrides = [] } = edl.captions;
  const overrides = new Map(wordOverrides.map(word => [word.key, word]));
  const primaryAssetId = (primaryVideoId
    ? edl.assets?.find(a => a.kind === 'video' && a.path === 'video:' + primaryVideoId)?.id
    : null) ?? edl.assets?.find(a => a.kind === 'video')?.id;
  const source = words.map(original => overrides.get(original.key) ?? original)
    .filter(({w,s,e}) => w.trim() && Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e > s)
    .sort((a,b) => a.s-b.s);
  const clips = edl.tracks.filter(track => track.type === 'video').flatMap(track => track.items)
    .filter(clip => !clip.reverse && (!primaryAssetId || clip.assetId === primaryAssetId))
    .sort((a,b) => a.start-b.start);
  const cues = [];
  for (const clip of clips) {
    const first = Math.round(clip.start * edl.fps) / edl.fps;
    const last = Math.round((clip.start + clip.duration) * edl.fps) / edl.fps;
    if (last <= first) continue;
    const timing = compileClipTiming(clip);
    const mapped = [];
    for (const word of source) {
      if (word.s + offset >= clip.out) break;
      const start = Math.max(clip.in, word.s + offset);
      const end = Math.min(clip.out, word.e + offset);
      if (end <= start) continue;
      const outStart = sourceOffsetToOutputOffset(clip, start - clip.in, timing);
      const outEnd = sourceOffsetToOutputOffset(clip, end - clip.in, timing);
      const s = Math.ceil(100 * (first + outStart) - 1e-8);
      const e = Math.floor(100 * Math.min(last, first + outEnd) + 1e-8);
      if (e > s) mapped.push({ w: word.w, s, e });
    }
    let phrase;
    for (const [index,word] of mapped.entries()) {
      word.e = Math.min(word.e, mapped[index+1]?.s ?? Infinity);
      if (word.e <= word.s) continue;
      if (!phrase || phrase.words.length === 4 || word.s - phrase.e > 35) {
        phrase = { s: word.s, e: word.e, words: [] };
        cues.push(phrase);
      }
      phrase.words.push(word);
      phrase.e = word.e;
    }
  }
  return cues;
}
