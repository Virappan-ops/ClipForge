# 02 - OpusClip

Feeds: highlight ranking/scoring, reframing, captions, publishing, prompt-to-clip.
Why: best-documented AI clipper; secondary to Eklipse for gaming. Third-party reviews say its
moment detection is less reliable for fast gaming/sports content [T], so take its ideas, not its
detection.

## 1. Features worth taking

### 1.1 Multimodal clip finding ("ClipAnything") [V]
Uses visual, audio and sentiment cues to find moments; accepts upload or pasted link; returns
roughly 10+ clips for a long video. [V][T]
**Our version:** signal fusion (audio, vision labels, transcript sentiment/hype) as in blueprint
section 7. Output 10-20 candidates per hour of source.

### 1.2 Virality score with sub-scores [T]
Each clip gets a score (range reported as 0-99 or 1-100) built from Hook, Flow, Value and Trend
grades. Vendor says it is based on analysis of many viral videos. [V][T]
**Our version:** transparent score. Store four sub-scores:
- hook (first 3 s strength), flow (continuity/no dead air), payoff (clear ending), trend/fit (GTA
  topic relevance). Show them on the clip card with a one-line reason each.
Do NOT present it as a prediction of virality; present it as a ranking aid, and later calibrate
with your own analytics (see 08).

### 1.3 Prompt-to-clip [T]
User types what they want ("find the funniest moments"). 
**Our version:** natural-language search over transcript + vision labels: "all police chases",
"every crash over intensity 7". Implementation: embed transcript chunks + event labels, then rank.

### 1.4 Reframing with tracking ("ReframeAnything") [V]
Auto reframe to 9:16 / 1:1 / 16:9; tracks speakers and moving objects; has layout modes including
screenshare/gameplay. Tracking of moving objects is on higher plans [T].
**Our version:** crop path from face detection (facecam) + saliency/vision hints (gameplay), smoothed.
Fallback preset: blur-fill. See 06_streamladder.md for gameplay+facecam layouts.

### 1.5 Animated captions [V]
Claims 97%+ accuracy, 20-25+ languages, editable text, emoji/keyword highlight, style templates.
**Our version:** faster-whisper word timestamps -> ASS karaoke captions; LLM picks emphasis words.

### 1.6 Brand templates, scheduler, export [V][T]
Brand template per workspace; scheduler to YouTube, TikTok, Instagram, LinkedIn, X; export to XML
for pro editors; API/Zapier/MCP on higher tiers.
**Our version:** brand kit (see 03, 07), scheduler (08). XML export is optional/late.

### 1.7 Filler/pause removal and audio enhance [V]
One-click removal of fillers and pauses. See 04_descript.md for the better model.

## 2. Gaps / weaknesses [T]
- Gaming/sports detection weaker than for talking-head content.
- Credit-per-source-minute billing; free tier watermarked, short clip expiry.
- API locked to higher tiers.
- Users still curate manually.

## 3. Likely technical approach (HYPOTHESIS ONLY) [I]
Transcript + audio features + vision model embeddings -> clip proposals -> ranking model, then
face/object tracking for reframe, FFmpeg-like render. Nothing here is verified.

## 4. UI patterns to reuse
- Upload/paste link -> processing -> grid of clips, each with score, transcript and quick editor.
- Demo/sample project that shows results without spending credits (good onboarding idea).

## 5. Implementation spec
score_json = {"hook":0-10,"flow":0-10,"payoff":0-10,"fit":0-10,"reasons":["..."]}
Endpoint: POST /videos/{id}/search {"query":"police chase"} -> ranked windows.
Clip length range configurable (default 20-45 s, max 60 s).

## 6. Verify with a free account
[ ] Clip card layout and where score sits      [ ] Does it show reasons or only a number?
[ ] Gaming video test: how many bad clips?     [ ] Reframe on gameplay with facecam
[ ] Timeline editor: what can be changed       [ ] Processing time vs source length
