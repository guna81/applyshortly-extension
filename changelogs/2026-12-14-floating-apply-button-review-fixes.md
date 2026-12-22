# 2026-12-14 — Floating Apply button show logic & scoring fixes

**Summary:** Fixed seven issues found in a review of the floating Apply button's show logic, form detection/scoring, `formCheck` caching, and job-page match score display.

## Changes

- **`extension/src/background.ts`**
  - Extracted `isAllowedPageHost()` and updated the `chrome.storage.onChanged` settings broadcast so `jobCheck` is never enabled on disallowed hosts (`applyshortly.com`, `baseUrl`, `NON_APPLICATION_HOST`), unattended Autopilot windows, or before data-notice consent.
  - Switched `formCheck` session caching from URL-only keys to `formCheckCacheKey(input)` so different forms on the same pathname (e.g., an Apply modal opened on the same URL or query-routed portals) do not collide in cache.
- **`extension/src/shared/form-check.ts`**
  - Added `formCheckCacheKey(input)` using an FNV-1a fingerprint of the form's submit text and sorted field kind/label pairs.
- **`extension/src/shared/ui/panel-model.ts`**
  - Rejected `SIGNUP_SUBMIT` forms (unless `APPLY_WORD` is present) early in `applicationFormSignal()` so newsletter/job-alert forms do not flash the Apply button or trigger unnecessary AI checks.
  - Removed the redundant `looksLikeApplicationForm()` call inside `applicationFormSignal()` and folded `APPLY_CONTEXT` into the `sign` check.
- **`extension/src/shared/ui/content.ts`**
  - Replaced `notApplicationUrls` with `notApplicationForms` keyed by URL + form signature, and checked `"definite"` signals before consulting rejected signatures so an Apply modal opened on the same URL still shows the button.
  - Filtered `passwordShown` with `!inHiddenScreen(el)` so `aria-hidden` / `inert` background login screens do not suppress the Apply button.
  - Marked `job.busy = { kind: "score" }` before calling `panel.jobChanged()` when `data.llm === "available"` to avoid transiently mounting and tearing down the launcher before `scoreJob` runs.
- **`extension/src/shared/ui/panel-view.ts`**
  - Set `view.jobApplyHidden = true` when dismissing the floating Apply button with `×` on non-active pages so a form+job page does not re-show the button after `scoreJob` finishes or after closing the sidebar.
  - Hid the provisional `% match` pill on the form-page Apply button while `ctl.job?.busy?.kind === "score"`.
- **Tests**
  - Added unit tests in `extension/test/background.test.mjs`, `extension/test/form-check.test.mjs`, `extension/test/panel-model.test.mjs`, `extension/test/panel-assistant.test.mjs`, and `extension/test/job-card-panel.test.mjs`.

## Follow-ups

- Consider optimizing `formCheck` token usage (promoting high-confidence local matches or known ATS hosts to `"definite"`, capping/shortening labels sent to `form_check`, and persisting/sharing `formCheck` cache on the backend).
