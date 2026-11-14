# 07 - Canva

Feeds: Brand & Thumbnail Studio (Brand Kit, templates, bulk generation, resize).
Take only the thumbnail/brand workflow; do not build a general design tool.

## 1. Features worth taking

### 1.1 YouTube thumbnail design type with templates [T]
Dedicated thumbnail canvas (standard 1280x720) with a large template library (reported 1,000+).
**Our version:** 3-5 GTA-style thumbnail templates (big text, character/vehicle cutout slot, color
accent, logo). For Shorts the thumbnail is chosen from a frame, so templates are for the channel's
long-form and for optional cover frames.

### 1.2 Brand Kit [T]
Stores colors, fonts, logos (free tier: one kit; paid: more, plus brand controls).
**Our version:** shared brand_kits table used by captions, layouts, thumbnails, outro. One kit is
enough for a solo channel.

### 1.3 Bulk Create from data [T]
Generate many designs from a spreadsheet, one per row.
**Our version:** "Batch thumbnails": for N approved clips, fill template fields (title text, frame)
automatically. Core of the automation story.

### 1.4 Magic Resize / one design -> many formats [T]
Re-lay out a design for different aspect ratios.
**Our version:** simple: render the same template at 1280x720 (YouTube) and 1080x1920 (cover).

### 1.5 Background removal [T]
One-click subject cutout - very useful for character-on-background thumbnails.
**Our version:** use an open-source segmentation model (rembg) locally. Quality varies on game
footage; allow manual override.

### 1.6 AI helpers (Magic Write/Design/Media) [T]
Text generation, layout suggestions, image generation.
**Our version:** LLM suggests thumbnail text (max 4 words) and title; do not generate images of
game characters (rights/quality). Pick the best frame instead.

### 1.7 Canva Connect API [T]
Exists for embedding/automation. Optional alternative: build thumbnails through Canva instead of
your own renderer. Check terms/limits before relying on it.

## 2. Gaps for us
- No video clipping intelligence. We only borrow the design workflow.
- Template feel can look generic; keep our templates distinctive.

## 3. Likely technical approach [I]
Web canvas editor with a template JSON model and server-side export. For us, HTML/Canvas or
Pillow/Skia on the server is enough.

## 4. UI patterns to reuse
- Left rail: templates / elements / text / brand; center canvas; top contextual toolbar.
- Brand section pinned in the left rail so colors/fonts are one click away.
- Download/export dialog with size presets.

## 5. Implementation spec
thumb_template_json = {"size":[1280,720],"layers":[{"type":"image","slot":"frame"},
 {"type":"text","slot":"title","font":"brand.heading","max_chars":24},{"type":"logo"}]}
Pipeline: pick frame (highest intensity + face/vehicle visible) -> fill template -> export PNG.
Endpoint: POST /clips/{id}/thumbnail {"template":"chase_red","text":"WANTED LEVEL 5"}.

## 6. Verify with a free account
[ ] Brand Kit screen fields      [ ] Thumbnail editor layout    [ ] Bulk Create steps
[ ] Background remover quality on game screenshots   [ ] Export presets
