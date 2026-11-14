# 05 - CapCut

Feeds: Shorts Editor UI, caption styling, keyframe/zoom controls, export settings.
Not a clipper. Take its editor experience, keep ours much simpler.

## 1. Features worth taking

### 1.1 Editor layout [T]
Media/effects panel, preview, multi-track timeline, properties panel. Desktop has a keyframe graph
editor with curves; the web editor is lighter and gets laggy with heavy files and has limited
fine-grained control. [T]
**Our version:** a deliberately small editor: preview + one video track + one caption track +
one audio/SFX track + properties panel. No multi-layer complexity. Do heavy work server-side.

### 1.2 Auto captions + style templates [T]
Speech-to-captions placed on the timeline, many stylised presets, editable timing, split/merge
blocks. One source says captions can be exported as SRT/VTT/ASS. [T, single source]
**Our version:** Captions Studio with presets (word highlight, pop-in, outline, emoji), per-word edit,
export SRT. Render with ASS burn-in.

### 1.3 Keyframes and zoom [T]
Keyframes for position/scale; speed curves; transitions.
**Our version:** only "zoom punch" keyframes (scale 100% -> 115% over 0.3 s at chosen time) and
"shake" for impacts. Store as JSON effects list; render in FFmpeg zoompan/crop expressions.

### 1.4 Beat sync, SFX and templates [T]
Beat sync, sound effects, trending templates, overlays.
**Our version:** small SFX pack (whoosh, hit, siren-style stingers you have rights to), auto-placed
on detected events (crash -> impact SFX). Beat sync optional/late.

### 1.5 Export options [T]
Up to 4K/60 fps on paid tiers, 1080p on free (sources conflict); MP4/MOV (+GIF); frame export to PNG
for thumbnails.
**Our version:** fixed 1080x1920, 30 or 60 fps, H.264 + AAC. Frame export reused by Thumbnail Studio.

### 1.6 Cloud sync, templates marketplace - SKIP
Out of scope for a solo project.

## 2. Gaps for us
- Manual cropping for gameplay; no highlight detection; no gaming workflow.
- Overpowered UI for what a Shorts pipeline needs.

## 3. Likely technical approach [I]
Client-side rendering on desktop/mobile; web editor mixes browser processing and cloud. For us:
browser = preview only, server FFmpeg = final render.

## 4. UI patterns to reuse
- Timeline with snapping and a playhead; text clips draggable on the track.
- Right-hand properties panel changes with selection.
- Presets first, manual controls second.

## 5. Implementation spec
effects_json = [{"type":"zoom","t":3.2,"dur":0.3,"to":1.15},{"type":"sfx","t":3.2,"file":"hit1.wav"}]
Editor state saved as JSON; render job consumes (source range, layout, captions.ass, effects_json).

## 6. Verify with a free account
[ ] Panel arrangement and default zoom of timeline  [ ] Caption preset browser
[ ] Keyframe UI on desktop vs web                   [ ] Export dialog options
[ ] Template flow for Shorts
