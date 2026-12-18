# 2026-12-18 — Skip idle screenshots/settles & allow combined reply write + ask_user

**Summary:** Eliminated wasted turn-0 and post-reply/skip screenshots and idle DOM settles, and enabled combining a post-reply write with the next independent `ask_user` in one turn (with automatic deferral if the write fails or changes the form), with zero UX change.

## Changes

- [loop.ts](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/src/page-control/loop.ts)
  - Start `wantScreenshot = false` on turn 0 so the deterministic rule pass doesn't trigger an unused screenshot.
  - Reset `settleQuietMs` to `400` immediately after each settle and skip `settle()` when `settleQuietMs === 0`.
  - After `ask_user` `reply`/`skip` on non-blocker questions, skip forcing a screenshot and set `settleQuietMs = 0` (keeping screenshots and 400 ms settles for `resumed`, blockers, takeovers, and stuck retries).
  - Support `status: "ask_user"` paired with `actions`: run the actions first, preserve `results` across the user's reply, and verify via a screenshot-free `observeTab()` that no error, open picker, navigation, target-ref shift, or new unanswered conditional field occurred (also updating `this.progress`). If anything fails or changes, drop the queued question without showing it and send `ask_deferred: true` with a fresh screenshot on the next step.
- [form-agent.ts](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/src/agent-based/form-agent.ts)
  - When `ctx.body.user_reply` is present, allow a trailing `ask_user` after clean `type`/`select`/`check` actions that target a different field/group, returning both `actions` and `question` in `status: "ask_user"`.
  - Handle `body.ask_deferred` in `deliver()` by rolling back `st.asked` / `st.questions` and returning an `is_error: true` tool result so the model can resolve the issue and ask again without hitting the duplicate-question guard.
  - Added an inline nudge inside the `user_reply` tool result instructing the model to emit the write and `ask_user` for the next independent open question together unless it is a search/typeahead picker or may reveal a conditional follow-up.
  - Added prefix-cache-preserving history compaction (`HISTORY_COMPACT_CHARS = 48_000`, `COMPACT_KEEP = MAX_HISTORY - 4`): `compact()` is now a no-op while within `MAX_HISTORY` and `48_000` chars so earlier snapshots/tool results stay byte-identical for prompt-cache reuse, then shrinks older messages/results once exceeded.
- [agent-prompt.ts](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/src/agent-based/agent-prompt.ts)
  - Clarified Pass 1 verification before asking unknowns one at a time, and tightened the post-reply rule so the model emits both the write and `ask_user` for the next independent open question in the same turn (with empty assistant text), omitting `ask_user` only for search/typeahead pickers or potential conditional follow-ups.
- [form-agent.test.mjs](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/test/form-agent.test.mjs), [agent-loop.test.mjs](file:///Users/guna/Desktop/Development/applyshortly/applyshortly-extension/extension/test/agent-loop.test.mjs)
  - Added unit tests covering combined write + `ask_user` after `user_reply`, `ask_deferred` rollback, Pass 1 deferral without `user_reply`, skipped turn-0/reply/skip screenshots and idle settles, result preservation, and failed-write deferral without showing the question card; updated compaction tests for the `48_000`-char prefix-cache window.

## Verification

- Unit tests: `825/825` passed (`agent_rules.py --check`, `npm test`, `npm run typecheck`, `npm run test:packaging` 5/5).
- Build: `npm run build` produced `dist/applyshortly-extension-0.4.7.zip` (build `ccac0bc2f2be`).
- Tier 1 synthetic (`auto · extension`, build `5e7054628702`, before prompt tightening & compaction edits): `19/19` passed, score `97.4 → 97.4`, `0` safety failures.
- Tier 2 live (`auto · extension · --model real`, build `ccac0bc2f2be`, refreshed 6-job `Live regression — release gate` with companion backend pooling & `choices` schema): `6/6` passed, score `97.0` (new best), `0` safety failures, `0` provider errors, `346s` sum (`5m54s` wall) vs `542s` Dec 16; `cache_read_tokens / input_tokens` rose `52.9% → 65.4%` (up to `84–93.5%` before compaction).

## Follow-ups

- Optional: raise `HISTORY_COMPACT_CHARS` above `48_000` (e.g. `96_000`) if longer 15–20 turn forms show repeated mid-run compaction.
- Optional: strengthen Pass 1 batching wording for dense forms like `zoho-zappyworks-385162`.
- Re-run Tier 1 synthetic on the latest build and run `make testbed-cache-pages` when convenient.
