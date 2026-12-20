import presets from '../../../../shared/edl/caption-presets.v1.json' with { type: 'json' };
import { fontsDirectoryOption } from '../../utils/fonts.js';

export const windowsFonts = 'C:/Windows/Fonts';
// Escape the drive colon for the option parser, then the backslash for the graph parser.
export const captionFilter = 'ass=filename=captions.ass:' + fontsDirectoryOption();

function color(rgb) {
  return '&H00' + rgb.match(/../g).reverse().join('');
}

function time(value) {
  const parts = [Math.floor(value/6000)%60, Math.floor(value/100)%60, value%100];
  const [m,s,cs] = parts.map(part => String(part).padStart(2,'0'));
  return Math.floor(value/360000)+':'+m+':'+s+'.'+cs;
}

function safeText(text) {
  // Fullwidth equivalents preserve visibly literal punctuation without opening ASS overrides.
  return text.replace(/[\p{Cc}\u2028\u2029]/gu,' ').replaceAll('\\','＼')
    .replaceAll('{','｛').replaceAll('}','｝').trim();
}

export function makeAss(edl, cues, fontFamily = 'Arial') {
  const [width,height] = edl.resolution;
  const preset = Object.hasOwn(presets, edl.captions.presetId) && presets[edl.captions.presetId];
  if (!preset) throw new Error('Unknown caption preset');
  const size = Math.min(width,height);
  return [
    '[Script Info]', 'ScriptType: v4.00+', 'WrapStyle: 0', 'ScaledBorderAndShadow: yes',
    'PlayResX: '+width, 'PlayResY: '+height, '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    ['Style: Default',fontFamily,Math.round(size*preset.size),color(preset.highlight),color(preset.text),
      color(preset.outline),'&H00000000',0,0,0,0,100,100,0,0,1,
      Math.max(1,Math.round(size*preset.outlineWidth)),0,2,Math.round(width*.06),Math.round(width*.06),
      Math.round(height*preset.bottom),1].join(','),
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...cues.map(cue => 'Dialogue: 0,'+time(cue.s)+','+time(cue.e)+',Default,,0,0,0,,'+
      cue.words.map(({w,s,e}) => '{\\kt'+(s-cue.s)+'\\kf'+(e-s)+'}'+safeText(w)).join(' ')), '',
  ].join('\n');
}
