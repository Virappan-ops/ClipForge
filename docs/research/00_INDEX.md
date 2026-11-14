# Reference Research Index - GTA 6 Shorts AI Platform

Research date: 13 Nov 2026. Scope: ONLY features that matter for turning long GTA 6 videos
(YouTube/Twitch) into Shorts. Not a full review of each app.

## Evidence labels used in every file
- [V]  Vendor-stated (their own site/help pages). Marketing claims, not proof.
- [T]  Third-party reported (reviews, comparisons). Can be wrong or outdated.
- [I]  My inference. Nothing about these apps' backend is publicly documented, so every
       statement about how they work internally is [I] and should be treated as a hypothesis.

## Hard limits of this research
- Dashboards/editors are behind logins; I could not see them. UI notes come from public
  pages and reviews. Verify with your own free accounts (checklist at the end of each file).
- Prices, credit rules and limits change often and sources disagree. Re-check before using.
- Virality scores, "10x faster", "97% accuracy" are vendor claims, not measured by me.

## Files
| File | App | Feeds which of your modules |
|---|---|---|
| 01_eklipse.md | Eklipse.gg | AI Highlight Engine (primary), Planner, Publishing |
| 02_opusclip.md | OpusClip | Highlight ranking/scoring, Reframe, Captions, Publishing |
| 03_vizard.md | Vizard AI | Multiple outputs, Brand kit, Subtitles, Workflow |
| 04_descript.md | Descript | Video Intelligence (transcript), Captions, Audio cleanup |
| 05_capcut.md | CapCut | Shorts Editor UI, Caption styling, Keyframes, Export |
| 06_streamladder.md | StreamLadder | 9:16 layouts (gameplay + facecam) |
| 07_canva.md | Canva | Brand Kit, Thumbnail Studio, Bulk/Resize |
| 08_youtube_studio.md | YouTube Studio + APIs | Analytics, Publishing, Scheduling, Learning loop |

## Feature-to-module map (what to build, in priority order)
1. Multi-signal highlight scoring with reasons (Eklipse + OpusClip)      -> Highlight Engine
2. Ranked clip cards with sub-scores (Hook/Flow/Value/Trend style)       -> Highlights Review
3. Word-level transcript driving cuts and captions (Descript)            -> Video Intelligence
4. Filler/silence removal + audio cleanup (Descript, Vizard)             -> Video Intelligence
5. Layout presets: full gameplay / gameplay+facecam / blur-fill / split  -> Shorts Editor
6. Smart reframe with tracking (OpusClip, StreamLadder)                  -> Shorts Editor
7. Caption style presets with word highlight (CapCut, OpusClip, Descript)-> Captions
8. Brand kit: fonts, colors, logo, outro (Vizard, Canva)                 -> Brand Studio
9. Thumbnail templates + frame picker (Canva)                            -> Brand Studio
10. Prompt-to-clip ("find all police chases") (OpusClip, Vizard)         -> Highlight Engine
11. Montage / compilation maker (Eklipse)                                -> Planner
12. Scheduler + metadata generator (OpusClip, Vizard, Eklipse)           -> Publishing
13. Shorts analytics: viewed vs swiped away, retention (YouTube Studio)  -> Analytics
14. Feedback loop: real retention -> scoring weights (our own addition)  -> Analytics
15. Permission/source tracking per video (our own addition, legal)       -> Import

## Source disagreements you must resolve yourself
- OpusClip virality score range (0-99 vs 1-100): cosmetic, ignore.
- YouTube videos.insert quota: older docs say 1,600 units; two 2026 sources say it dropped
  (about 1 unit, 100 uploads/day default). Check your Google Cloud Console.
- CapCut free export limit (1080p vs 4K) and prices: sources conflict.
- Descript "hybrid cloud-local architecture": only one weak source. Do not rely on it.

## How to use these files with Claude while building
Build in this order, giving Claude only the files for the current step:
1. Backend skeleton + jobs:        00_INDEX + 08
2. Transcript/signals/candidates:  01 + 02 + 04
3. Reframe + layouts + render:     02 + 05 + 06
4. Captions:                       04 + 05 + 02
5. Brand/thumbnail:                03 + 07
6. Publish + analytics:            08 + 01
Legal note: clipping OTHER creators' footage needs permission or heavy transformation.
Keep a permission_status field for every source video.
