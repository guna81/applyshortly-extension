# 2026-12-19 — Separate panel action row, consistent escape hatches, and shorter button wording

**Summary:** Shortened secondary quick-reply labels (`Leave blank`, `Fill on page`, `Draft answer`), made the escape hatch consistent across `rules_led`, `ai_led`, and `auto` (with an `Optional` eyebrow on optional questions), and moved secondary actions into a dedicated muted `.quick-actions` row below form answer chips.

## Changes

- [panel-model.ts](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/src/shared/ui/panel-model.ts)
  - Updated labels: `DRAFT_REPLY = "Draft answer"`, `SKIP_REPLY = "Leave blank"`, `ON_PAGE_REPLY = "Fill on page"`, and broadened `DRAFT_ASK` so `"Draft answer"` matches `isDraftRequest`.
  - In `agentAsk()`, separated `actions` from `choices` for both `ai_led` and `rules_led`, added `step: "Optional"` on optional questions, and guaranteed one escape action (`Leave blank` for optional fields or when the model passed `actions: ["skip"]`, `Fill on page` for required fields) while keeping `Draft answer` model-driven.
  - In `nextPrompt()`, moved `SKIP_REPLY` into `actions` on optional prompts instead of mixing it into `choices`.
- [panel-view.ts](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/src/shared/ui/panel-view.ts)
  - Rendered `line.actions` in a separate muted `.quick-actions` row below `.quick` so secondary actions never look like form options, never get hidden by `choiceMatches()` / `filterChoices()`, and don't inflate option counts or trigger the `> 4` scrollable list layout.
- [content.ts](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/src/shared/ui/content.ts)
  - Preserved separate `choices` and filtered `actions` when falling back to `P.agentAsk(q, agent?.agent_engine)` on a declined local draft request.
- [form-agent.ts](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/src/agent-based/form-agent.ts)
  - Updated `DRAFT_REQUESTS` to accept both `"Draft answer"` and legacy `"Draft it for me"` (keeping the web app's `RunChat` / `MobileAnswerPage` compatible).
- [panel-model.test.mjs](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/test/panel-model.test.mjs), [panel-assistant.test.mjs](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/test/panel-assistant.test.mjs)
  - Updated assertions for the new labels, `actions` vs `choices` separation, `Optional` label, and `.quick-actions` row; added a case covering `ai_led` optional fields with no explicit `actions`.

## Verification

- `agent_rules.py --check`: passed.
- Unit tests: `825/825` passed.
- `npm run typecheck`: passed.
- `npm run test:packaging`: `5/5` passed.
- `npm run build`: built `dist/applyshortly-extension-0.4.7.zip` (build `b0bbd6a99098`).
- Testbed Tier 1 synthetic (`20261219-005315-panel-action-row-and-button-wording-synt`, `auto · extension`): `19/19` passed, `0` safety failures, score `97.4` (level with best, no regression).
- Testbed Tier 2 live gate (`20261219-010414-panel-action-row-and-button-wording-live`, `auto · extension`, real model, 6 jobs): `6/6` passed, `0` safety failures, score `97.0` (level with best, no regression; `zoho-zappyworks-385162` improved `98.7 -> 98.8`, `68` calls, `750,355` input tokens).

## Follow-ups

- Optional: update the web app's matching labels (`RunChat.tsx`, `MobileAnswerPage.tsx`, `QuestionList.tsx` in `apply-assistant`) if you want web copy aligned with the extension.
