# 08 - YouTube Studio and the YouTube APIs

Feeds: Channel Analytics, Publishing Manager, scheduling, learning loop.
This is the only reference where hard technical facts are public (API docs).

## 1. Publishing facts that shape your design

### 1.1 Upload API [V]
- videos.insert needs OAuth 2.0 with the youtube.upload scope; resumable upload is the normal method.
- Uploads from API projects created after 28 July 2020 that have NOT passed YouTube's API
  compliance audit are locked to private, regardless of the privacy setting you send. [V]
- Quota: older documentation lists 1,600 units per upload (about 6/day on the default 10,000 pool).
  Two 2026 third-party sources say the cost changed and a new project gets roughly 100 uploads/day.
  They conflict: check your Google Cloud Console and the current docs before planning. [V][T]
- There is also a separate per-channel daily upload limit. [T]
- Scheduling: set status.publishAt on a private video (only works for never-published private videos). [T]
**Design decision:** Phase 1 = render + manual upload (or "upload as private" for review).
Phase 2 = apply for the compliance audit, then enable auto-publish.

### 1.2 Shorts specifics [T]
Vertical video, short duration; Shorts are uploaded through the same endpoint (YouTube decides by
shape/length). Add #Shorts in title/description as a hint if needed (verify current guidance).

## 2. Analytics worth copying [V][T]
Shorts reports in Studio show:
- Shown in feed (distribution)
- Viewed vs swiped away (the "hook" metric; commonly treated as the main gate)
- Engaged views (counting rules changed on 31 March 2025)
- Average view duration and average percentage viewed (can exceed 100% with loops)
- Audience retention graph (available per video; data can lag 1-2 days)
- Subscribers gained, top remixed content
YouTube publishes no official benchmarks; ratios you see online are creator-reported. [T]
**Our version (Analytics page):** per-Short cards with these metrics pulled via the YouTube
Analytics API (channel you own, OAuth), plus a comparison "predicted score vs actual viewed%".

## 3. Learning loop (our own feature, not in the 8 apps)
Store, per clip: sub-scores, event label, layout, caption style, hook text, length, post time.
After 48-72 h pull viewed%, avg % viewed, retention. Fit a simple model (even correlations first)
and adjust the scoring weights per event type. This is how the platform beats generic clippers.

## 4. Content management and copyright checks [V, verify]
Studio provides content lists, scheduling, visibility settings, and checks at upload time for
copyright matches and restrictions. For our product: run a pre-publish checklist (permission
status set, music licensed or removed, source credited in description, length valid).
Third-party music/Content ID on gameplay is a practical risk; keep original game audio but avoid
copyrighted background music.

## 5. UI patterns to reuse
- Left sidebar: Dashboard, Content, Analytics, Comments(optional), Settings.
- Analytics: summary cards on top, chart below, tabs (Reach / Engagement / Audience).
- Content table with filters (status, date, visibility) and bulk actions.

## 6. Implementation spec
Tables: schedule(id, clip_id, publish_at, status, remote_id), metrics(schedule_id, viewed_pct,
 avg_view_pct, avg_view_sec, shown_in_feed, engaged_views, subs_gained, pulled_at)
Jobs: publish_job (resumable upload), metrics_job (cron, 48h and 7d after publish).
Auth: Google OAuth via your own backend; store refresh token encrypted. Never commit keys.

## 7. Verify yourself
[ ] Your Cloud Console quota page and videos.insert cost   [ ] Audit form requirements
[ ] Studio Shorts analytics tab layout (screenshots)       [ ] Upload-time checks you see
