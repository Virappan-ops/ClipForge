# 03 - Vizard AI

Feeds: multiple output variations, Brand Kit, subtitles/translation, content workflow.

## 1. Features worth taking

### 1.1 Long video -> multiple Shorts with ranking [T]
Clip maker with viral scoring, active speaker detection and prompt-based clip selection (reported
under a model name "Spark 1.0"). Third-party tests found hook scoring decent but not perfect; teams
still curate manually. [T]
**Our version:** same funnel as OpusClip; add "generate N variants of the same moment"
(different start point, layout, caption style, hook text) so the user can pick.

### 1.2 Multiple output variations [T]
Several clip candidates and layouts per source; templates for logo, subtitles, outro.
**Our version:** variant generator: for each approved clip create up to 3 renders
(A: tight cut, B: with intro hook text, C: different layout). Store as clip_variants.

### 1.3 Brand kit [T]
Custom fonts, outro, logo, background, color palette, social templates; shared workspace on higher
plans. Reviewers rate control as coarser than dedicated design tools. 
**Our version (solo creator scope):** brand_kits table (colors, fonts, logo, intro/outro clips,
caption style). Apply automatically at render time. Skip team seats.

### 1.4 Transcript editor and subtitles [T]
Text-based editing, subtitle translation, TXT/SRT transcript download.
**Our version:** SRT/VTT export of captions + translation via Gemini/Ollama (optional, later).

### 1.5 Silence/filler removal, progress bar [T]
Auto-add a progress bar overlay to Shorts; removes silences/fillers.
**Our version:** optional overlay (cheap in FFmpeg drawbox) - good for retention; silence cut
driven by word gaps from the transcript.

### 1.6 Content calendar and scheduler [T]
Schedule posts to several platforms; manage multiple accounts on business plan.
**Our version:** Planner page (calendar + queue). Solo use: one YouTube channel first.

### 1.7 API [T]
Reported as available on lower tiers than OpusClip. Not needed by us.

## 2. Gaps / weaknesses
- Credit metering can run out mid-month on heavy use [T].
- 4K gated to top tier [T]. Not needed (Shorts are 1080x1920).
- No gaming-specific detection.

## 3. Likely technical approach (HYPOTHESIS ONLY) [I]
Same family as other clippers: transcript + speaker detection + ranking + templated render.

## 4. UI patterns to reuse
- Project page: source on left, clip list on right, template picker, one "export" action.
- Brand kit as its own settings page with live preview of caption style.

## 5. Implementation spec
Tables: brand_kits, clip_variants(id, clip_id, layout, caption_style, hook_text, render_path)
Render step reads brand_kit_id from project defaults. Variant job = N FFmpeg renders in a queue.

## 6. Verify with a free account
[ ] Variants UI: how are alternatives shown?   [ ] Brand kit screen fields
[ ] Template picker UX                         [ ] Calendar view layout
[ ] Free-tier limits and watermark             [ ] Subtitle translation flow
