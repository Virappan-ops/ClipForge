# 01 - Eklipse.gg (PRIMARY reference)

Feeds: AI Highlight Engine, Content Planner, Publishing Manager.
Why primary: it is the only one of the 8 built around gaming highlights.
Evidence labels: [V] vendor, [T] third-party, [I] inference (see 00_INDEX.md).

## 1. What it is (as relevant to us)
Cloud AI clipper for gamers. Connects to Twitch/YouTube/Kick/Facebook streams, or takes uploaded
gameplay/VODs, finds highlights, pre-edits them into vertical clips, and lets the user review and
post. [V]

## 2. Features worth taking

### 2.1 Game-aware highlight detection [V, generic claim]
- Claims support for 300+ games, recognition of 1,000+ titles. [V]
- Detects moments such as kills and wins; vendor describes the general method as analysing
  action intensity, audio spikes, scene changes and user-defined triggers. [V]
- Per-game depth is unknown. A tool covering 300 games is probably shallow per game. [I]
**Our version:** a GTA 6 taxonomy (police chase, wanted-level change, heist, crash/explosion, stunt,
shootout, ragdoll/glitch, easter egg, trailer/news reaction, streamer reaction). Store the taxonomy
in a config file (not hard-coded) because GTA 6 HUD and events must be verified on real footage.

### 2.2 "Review and approve" workflow [V]
Clips arrive pre-edited in a dashboard; user only approves/rejects. This is the core UX to copy.
**Our version:** Highlights Review page: ranked cards, preview, reasons, approve/reject/trim.

### 2.3 Trigger commands [V]
Streamers say "clip it" to mark a moment live. For VODs we do not have a live voice trigger.
**Our version:** transcript keyword triggers (user-defined phrases such as "wanted level",
"no way", "oh my god") that boost nearby windows. Also chat-spike triggers for Twitch VODs.

### 2.4 AI auto-edit pass [V]
Adds captions, memes, effects to a clip automatically, with a manual editor as fallback.
**Our version:** auto-edit preset = layout + captions + 1-2 zoom punches + optional SFX. Keep it
deterministic (FFmpeg), use the LLM only to choose style/emphasis words.

### 2.5 Templates and montage maker [V]
Gaming templates; weekly showcases and montages stitched from many clips.
**Our version:** "Compilation" job: pick top N approved clips -> add transitions + title card.
Good for a recurring series ("GTA 6 Chaos of the Week").

### 2.6 Export, share, scheduling [V]
Direct share/schedule to TikTok, Reels, YouTube Shorts.
**Our version:** Publishing Manager (see 08_youtube_studio.md for API limits).

### 2.7 Non-gaming mode via credits [V]
Can process podcasts/IRL streams. Not needed for us. Skip.

## 3. Gaps we can exploit
- Generic across hundreds of games -> no GTA-specific story logic (chase has a start, escalation,
  escape; crash needs the lead-up).
- Built around live streams; our case is other creators' finished long videos.
- Third-party reviews of clippers say detection of fast action is the weak point of general tools [T].
  A specialised taxonomy + vision labelling should beat generic audio-spike logic.

## 4. Likely technical approach (HYPOTHESIS ONLY) [I]
Audio peak detection + scene change + game-specific vision/OCR cues + trigger events, then a scoring
layer. Our own design (see main blueprint section 7) covers this; do not try to replicate their stack.

## 5. UI patterns to reuse
- Dashboard that shows clips arriving as processing completes.
- One-click "convert to vertical" and template gallery.
- Simple AI editor first, advanced manual editor second (progressive disclosure).

## 6. Implementation spec for our platform
Tables: candidates(id, video_id, t_start, t_end, score, event_label, reasons_json, status)
Signals: audio_energy, scene_change, transcript_hype, chat_spike, vision_event
Endpoints: GET /videos/{id}/candidates, PATCH /candidates/{id}, POST /compilations
UI: Highlights Review grid; filter by event label; "why this clip" tooltip with signal breakdown.

## 7. Verify with a free account (screenshots to collect)
[ ] Dashboard layout after a clip batch finishes   [ ] Clip card contents (score? labels?)
[ ] Template gallery for gaming                    [ ] AI editor vs advanced editor screens
[ ] Free-plan limits and watermark                 [ ] What happens on a VOD upload (stages shown)
[ ] How it handles a game it does NOT support (quality drop?)
