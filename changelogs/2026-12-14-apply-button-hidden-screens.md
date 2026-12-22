# 2026-12-14 — Apply button: ignore hidden screens and toggle labels

Summary: the Apply button no longer shows on app pages (a MyTownCart seller dashboard) because of boxes from screens the app keeps loaded but hidden, or because a toggle's label mentions "phone" or "mobile".

Follows `2026-12-13-apply-button-reattach-and-form-check.md`.

## Cause (found on the local MyTownCart seller pages)
- Expo/React Navigation keeps screens the user left mounted under `aria-hidden="true"`. After visiting Brand kit, its Tagline / Instagram / LinkedIn boxes were counted on Services, and "LinkedIn" is a job-question word, so the page became a "possible" job form.
- On Products, toggles labelled "Show **Phone** Data Transfer… to customers" and "…**Mobile** Holder…" counted as contact fields.
- The local AI check then failed (fast model HTTP 400 → "unclear"), so nothing hid the button.

## Changes
- `extension/src/shared/ui/content.ts`: the Apply button's check skips boxes inside `aria-hidden="true"` or `inert` parts of the page (through shadow roots too). Only the button's check: the shared field scanner, Fill and Auto apply are unchanged.
- `extension/src/shared/ui/panel-model.ts`: in `applicationFormSignal`, name / email / phone words count only on boxes to type or choose in (text, textarea, select, radio, dropdown), not on checkbox or toggle labels.
- Tests: `panel-model.test.mjs` (toggle labels are not a contact sign), `panel-assistant.test.mjs` (new: no button or AI check for a hidden screen's boxes; the button shows once that screen is visible).

## Verified
- `panel-model` + `panel-assistant` tests: 150 pass; typecheck passes; `dist/extension` rebuilt.
- Live on the local MyTownCart (Brand kit → Services → Products → Dashboard → Quotations → Updates): only Brand kit itself is still "possible" (its own visible LinkedIn box); every other page is no longer flagged.

## Follow-ups / known issues
- Brand kit still shows the button until the AI check answers; with the local fast model returning 400 the check fails and the button stays there.
- A site that sets `aria-hidden` on the whole page behind a cookie banner hides its form from the button's check until the banner closes (the check runs again after a click).
- Full `npm run check` not run for this small change; run it before committing.
