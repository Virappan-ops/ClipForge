# 04 - Descript

Feeds: Video Intelligence (transcript), Captions, audio cleanup, transcript-driven trimming.
Use it as the model for "the transcript is the data structure", not as a clipper (it is not one).

## 1. Features worth taking

### 1.1 Transcript-as-timeline [V][T]
On import the media is transcribed and the text becomes the editing surface. Deleting words
removes the matching media; cut/copy/paste rearranges it. Timecodes of media are aligned to
word timestamps. [V][T] Weak for purely visual footage (a limitation for gameplay without talking) [T].
**Our version:** store words as JSON (word, start, end, confidence). All cutting operations work
on word boundaries, so clips never start/end mid-word. For silent gameplay, fall back to scene/audio
signals.

### 1.2 Filler-word removal [V]
Automatic removal of "um/uh" style fillers.
**Our version:** detect fillers from the word list; cut with 80-120 ms padding; crossfade audio.

### 1.3 Studio Sound (audio cleanup) [V][T]
AI noise/echo removal with an intensity control; reviewers advise not leaving it at maximum because
it sounds artificial (suggested around 60-75%). [T]
**Our version:** MVP = FFmpeg filters (afftdn/denoise, loudnorm). Later = a local speech-enhancement
model. Provide an intensity slider. Never touch game audio the same way as voice; separate if possible.

### 1.4 Captions panel with style presets [V]
Choose a style, then customise. Captions come from the same transcript.
**Our version:** caption_style presets in the brand kit; per-word edit in Captions Studio.

### 1.5 Underlord (AI co-editor) [V]
Chat/prompt-driven tasks: remove fillers, add captions, create clips, summarise, find viral clips.
Can be automated through an API/CLI and triggers (new file lands in folder). [V]
**Our version:** "Ask AI" box on a project: natural-language commands mapped to jobs
("remove silences", "make 3 clips about the helicopter chase"). Implement as an LLM that outputs a
JSON action list validated against an allow-list. Good fit for Gemini function calling.

### 1.6 Export formats [V]
MP4, MP3, WAV, GIF, publish link. We only need MP4 + SRT.

### 1.7 Overdub (voice cloning) - SKIP
Not relevant and carries consent/legal risk.

## 2. Gaps for us
- Not a highlight finder; no gaming awareness.
- Transcript editing assumes speech.

## 3. Likely technical approach (HYPOTHESIS ONLY) [I]
ASR with word timestamps, an index linking text spans to media ranges, a cloud render. One
low-quality source mentions a hybrid cloud/local split; unverified. Our faster-whisper + FFmpeg
design reproduces the useful part.

## 4. UI patterns to reuse
- Left: transcript with speaker labels; right: preview; bottom: timeline for fine tweaks.
- Click a word to seek; select text to create a clip range.
- Popular-edits prompt right after import (apply captions, noise cleanup, fades in one step).

## 5. Implementation spec
transcripts.words = [{"w":"no","s":12.34,"e":12.51,"c":0.97}, ...]
Cut planner: input (t_start,t_end) -> snap to nearest word boundary -> remove gaps > 0.6 s.
Endpoint: POST /clips/{id}/actions {"actions":[{"type":"remove_silence","min":0.6}]}

## 6. Verify with a free account
[ ] Import -> transcription progress stages    [ ] Transcript + timeline layout
[ ] Caption style panel                        [ ] Underlord action examples and limits
[ ] Behaviour on gameplay with little speech
