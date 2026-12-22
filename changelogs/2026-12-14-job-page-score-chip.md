# Job page Apply button

**Date:** 2026-12-14

**Summary:** A job page with no application form now shows the floating **Apply** button with the
match score ("Apply · 86% match"). A click starts a run that opens the job's application form and
fills it. (This replaces the score-only chip added earlier the same day.)

## Changes

- `extension/src/shared/ui/panel-view.ts`
  - `jobApplyScore()` (was `chipScore()`) returns the score when the job-page Apply should show:
    no run, no form Apply button, the job checked, the AI score finished (no estimate shown first),
    and the job is not "filtered" (outside the user's preferences). Otherwise it returns null.
  - `launcherWanted()` also covers the job-page Apply. `launcherButton()` draws it like the form
    Apply button ("Apply", separator, "86% match"), with the same drag handling; class `launcher-go job`.
  - A click calls `ctl.launch` (`launchFromButton` in content.ts), the same start as "Fill this page
    anyway": the agent follows the posting's Apply (it already does this on a description page) and
    fills the form. `openJobFromChip()` is removed.
  - Its × hides it on this page only (`jobApplyHidden`, was `jobChipHidden`); it comes back when the
    page moves to another job. Closing the sidebar on a job page brings it back.
  - Settings, "Match score on job pages": "…and shows an Apply button with the score". That switch
    turns it off along with the check.
- `extension/test/job-card-panel.test.mjs`
  - Apply appears only after the AI score, reads "Apply 86% match", × keeps it hidden on the page,
    and a click sends `start` with `allowUntracked`.
  - A filtered job shows no Apply on the job page.
- `README.md`: describes the job-page Apply.

## Verification

- job-card-panel and panel-assistant tests: 123 pass. Typecheck passes.
- Not yet checked by eye on a live job page (needs the new server endpoints running).

## Follow-ups

- Run the full `npm run check` before committing.
- Jobs outside the user's preferences get no Apply on the job page (same rule as the old chip).
