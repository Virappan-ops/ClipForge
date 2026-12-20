import { createHash } from 'node:crypto';
import { AnalysisRun, Transcript } from '../../models/media.js';
import { artifactScope } from '../analysis/analysis.service.js';
import { HttpError } from '../../utils/httpError.js';
import presets from '../../../../shared/edl/caption-presets.v1.json' with { type: 'json' };

export async function captionTranscript(userId, videoId, source) {
  if (!source) {
    const run = await AnalysisRun.findOne({ userId, videoId, $or: [
      { 'params.inputs.transcribe': { $exists: true } },
      { stages: { $elemMatch: { name: 'transcribe', status: 'completed' } } },
    ] }).sort({ createdAt: -1, _id: -1 }).lean();
    if (run) source = String(artifactScope(run, 'transcribe').analysisRunId);
  }
  if (!source || !/^[a-f0-9]{24}$/.test(source)) {
    throw new HttpError(422, 'CAPTION_TRANSCRIPT_UNAVAILABLE', 'No completed transcript is available');
  }
  if (!await AnalysisRun.exists({ userId, videoId, _id: source,
    stages: { $elemMatch: { name: 'transcribe', status: 'completed' } } })) {
    throw new HttpError(422, 'CAPTION_TRANSCRIPT_UNAVAILABLE', 'The pinned transcript run is unavailable');
  }
  const words = [];
  const hash = createHash('sha256');
  const scope = { userId, videoId, analysisRunId: source };
  let expected = 0;
  for await (const chunk of Transcript.find(scope).sort({ chunkIndex: 1 }).lean().cursor()) {
    if (chunk.chunkIndex !== expected++) {
      throw new HttpError(422, 'CAPTION_TRANSCRIPT_UNAVAILABLE', 'Transcript chunks are incomplete');
    }
    for (const [index, { w,s,e,c }] of chunk.words.entries()) {
      const key = chunk.chunkIndex + ':' + index;
      words.push({ key,w,s,e,c });
      hash.update(JSON.stringify([key,w,s,e,c]) + '\n');
      if (words.length > 24000) {
        throw new HttpError(422, 'CAPTION_TRANSCRIPT_TOO_LARGE', 'Caption editing supports up to 24,000 source words');
      }
    }
  }
  if (!words.length) throw new HttpError(422, 'CAPTION_TRANSCRIPT_UNAVAILABLE', 'No words in the selected transcript');
  return { source, transcriptDigest: hash.digest('hex'), words };
}

export async function verifyEditCaptions(userId, videoId, edl) {
  const config = edl.captions;
  if (!config) return [];
  const videoAssets = edl.assets.filter(a => a.kind === 'video');
  const asset = videoAssets.find(a => a.path === 'video:' + videoId);
  if (!asset || videoAssets.length === 0 ||
      !config.transcriptDigest || !Object.hasOwn(presets, config.presetId) || Math.abs(config.offset) > asset.duration) {
    throw new HttpError(422, 'INVALID_CAPTIONS', 'Select a transcript and valid caption preset for the Short source');
  }
  if (!/^[a-f0-9]{24}$/.test(config.source)) {
    throw new HttpError(422, 'INVALID_CAPTIONS', 'The selected transcript ID is invalid');
  }
  const transcript = await captionTranscript(userId, videoId, config.source);
  if (transcript.transcriptDigest !== config.transcriptDigest) {
    throw new HttpError(422, 'CAPTION_TRANSCRIPT_CHANGED', 'The pinned transcript changed. Select a transcript again to replace the current caption edits.');
  }
  const keys = new Set(transcript.words.map(word => word.key));
  for (const { key,s,e } of config.wordOverrides ?? []) {
    if (!keys.delete(key) || e <= s || e > asset.duration) {
      throw new HttpError(422, 'INVALID_CAPTION_WORD', 'Invalid or duplicate caption override for word '+key);
    }
  }
  return transcript.words;
}
