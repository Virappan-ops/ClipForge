# 06 - StreamLadder

Feeds: gameplay-first 9:16 layouts and clip composition.
Narrow tool: converts clips to vertical. Best source for layout presets.

## 1. Features worth taking

### 1.1 Layout presets [V][T]
Premade but adjustable layouts: full gameplay, split gameplay + facecam, dual-cam, gameplay + chat,
circle-facecam. Free tier has only a few basic layouts. [V][T]
**Our version (layout engine):**
| Preset | Geometry (1080x1920) |
|---|---|
| gameplay_full | center-crop of gameplay filling frame |
| gameplay_facecam_split | gameplay top ~65% (1080x1250), facecam bottom ~35% (1080x670) |
| facecam_circle | gameplay full + circular facecam overlay at a corner |
| blur_fill | original 16:9 centered, blurred zoomed copy behind |
| dual_stack | two sources stacked (comparisons) |
Presets are JSON: list of regions {source_rect, dest_rect, shape, border}. One renderer handles all.

### 1.2 Automatic facecam/gameplay region detection [V claim]
Vendor says it detects the facecam and gameplay areas and builds a 9:16 layout.
**Our version:** detect facecam with face detection on sampled frames (stable bounding box over
time); gameplay = remainder. Let the user drag/resize the detected boxes once per creator and
save as a "source profile" reused for every video from that creator.

### 1.3 Clip import by URL [T]
Paste Twitch/Kick/YouTube clip URL; no manual download. 
**Our version:** URL import for permitted sources (see legal notes in main blueprint); keep
metadata (creator, URL, permission_status).

### 1.4 Overlays: text, stickers, fonts, handles [V][T]
Text with fonts/colors, GIF stickers, social handle tags, caption styles.
**Our version:** text + handle watermark + logo from brand kit. Skip GIF stickers (licensing).

### 1.5 Highlight detection (ClipGPT) [T]
One review lists an AI feature that scans VODs. Another source (a competitor blog) describes
StreamLadder as a converter rather than a detector. Treat as unverified. [T conflict]

### 1.6 Schedule/publish [V]
Publish or schedule to TikTok, Reels, Shorts. Covered in 08.

## 2. Gaps for us
- Layout-focused; detection is minor or absent.
- Free tier restricts layouts and adds a watermark [T].

## 3. Likely technical approach [I]
Crop/scale/overlay compositing on a server (FFmpeg-like), plus face detection to place regions.

## 4. UI patterns to reuse
- Pick layout from thumbnails of the layout (visual picker), then drag regions to adjust.
- Live vertical preview while dragging the crop box over the horizontal source.
- Three-step flow: load clip -> choose layout -> captions/export.

## 5. Implementation spec
layout_json = {"canvas":[1080,1920],"regions":[
 {"src":"game","src_rect":[x,y,w,h],"dst_rect":[0,0,1080,1250]},
 {"src":"cam","src_rect":[x,y,w,h],"dst_rect":[0,1250,1080,670]}]}
FFmpeg: crop+scale each region, then overlay on a 1080x1920 base (filter_complex).
Source profiles table: creator_id, cam_rect, game_rect, safe_zones.

## 6. Verify with a free account
[ ] Layout picker visuals and names          [ ] How region dragging feels
[ ] Caption options in the flow              [ ] Free-plan layout limits
[ ] URL import behaviour with long VODs
