# T17 YouTube configuration and audit

T17 recorded one real private upload of an owner-authorized test Short to an owner-authorized test channel. The owner confirmed it was Private in YouTube Studio. Channel, title and video identifiers are omitted from public documentation. Public visibility and scheduling were tested with mocked Google responses only. No real public or scheduled publishing was authorized or performed.

## Verified official references

Accessed 2026-11-21.

- [Upload method and scopes](https://developers.google.com/youtube/data/reference/rest/v3/videos/insert) and [quota calculator](https://developers.google.com/youtube/data/determine_quota_cost). An insert costs 1 unit in the separate Video Uploads bucket. Google documents a default 100 upload calls/day. This is not the project's confirmed limit. [videos.list](https://developers.google.com/youtube/data/reference/rest/v3/videos/list) costs 1 general unit and [videos.update](https://developers.google.com/youtube/data/reference/rest/v3/videos/update) costs 50.
- [November 2 revision](https://developers.google.com/youtube/data/revision_history#november-2-2026). Google reversed the previous unverified-project private-only upload rule. Omitted visibility can default to public. ClipForge sends private explicitly and checks the response. [Quota extension and compliance audit](https://developers.google.com/youtube/data/guides/quota_and_compliance_audits) remain distinct from OAuth app verification and channel eligibility.
- [Web-server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server), [S256 metadata](https://accounts.google.com/.well-known/openid-configuration) and [channel discovery](https://developers.google.com/youtube/data/reference/rest/v3/channels/list). The owner approved youtube.force-ssl for T17. youtube.upload supports insert but is absent from videos.update authorization. Scope is limited to the single approved scope.
- [Resumable protocol](https://developers.google.com/youtube/data/guides/using_resumable_upload_protocol) and [publishAt](https://developers.google.com/youtube/data/reference/rest/v3/videos#status.publishAt). A 308 status confirms progress through the Range header. ClipForge keeps uncertain outcomes for review instead of starting a new insert. Scheduling requires a private, never-published video and a future time. A past timestamp can publish immediately.

## Owner prerequisites

The project-specific quota remains unconfirmed. Before any further live test, verify the active project's quota in the [YouTube Data API quota page](https://console.cloud.google.com/apis/api/youtube.googleapis.com/quotas), the API and consent configuration, the assigned test account/channel, and the registered redirect URI. Keep the API hostname and callback cookie hostname identical, and use the same site for the frontend and API. The development example uses 127.0.0.1. Configure Google credentials and a canonical base64 32-byte TOKEN_ENC_KEY locally. Share quota confirmation without credentials.

If the project later needs quota expansion, have the owner review and submit the official compliance request. No submission was made in T17. Further real uploads and any public or scheduled tests require separate owner authorization.

## Uncertain outcomes

Use Social Hub's outcome check to verify the existing remote ID or query the saved upload session. A missing or expired session cannot prove that a video was never created. Inspect the intended channel in YouTube Studio when the app cannot confirm the result. An uncertain Post does not offer an automatic re-upload. A locally disconnected account cannot take new publishing actions. If Google revocation could not be confirmed, use the account's access settings in Google.

Retry private upload is available only when the worker recorded a definitive, recoverable failure. It requeues the same Post. When a saved session exists, the worker probes it for YouTube's confirmed offset before sending bytes. A failed Post without recorded retry eligibility stays unavailable for retry. Review uncertain outcomes in Social Hub or YouTube Studio.
