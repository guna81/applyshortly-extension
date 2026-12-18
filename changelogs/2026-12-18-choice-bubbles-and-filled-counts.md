# 2026-12-18 — Fix missing chat choice bubbles and filled counts

**Summary:** Fixes missing quick-reply choice bubbles on already-open or custom dropdowns, and aligns live/completed filled counts and formatted-value tracking across both form engines and the panel UI.

## Changes

### Choice bubbles
- **`extension/src/page-control/loop.ts` (`questionChoices`, `ask_user`):**
  - Read `shownChoices()` *before* calling `noteShown()`/`clickRef()` when `el.expanded === true` (including on custom `textbox` controls) so already-open dropdowns are not toggled closed or filtered out of `appearedOptions`.
  - Fall back to `res.question.choices` when DOM inspection returns `[]`.
- **`extension/src/agent-based/tools.ts`, `form-agent.ts`, `agent-prompt.ts`:**
  - Added optional `choices` array (deduplicated, up to 30 items) to `ask_user` so the agent can pass exact visible options for fixed-choice custom dropdowns.

### Filled counts & formatted-value verification
- **`extension/src/page-control/commands.ts` (`scanFields`):**
  - Added `answered: boolean` per returned field using `scanFields`'s own `answered(e)` logic, and excluded common dropdown placeholder strings (`Select...`, `Choose`, `--`, `None selected`) from counting as answered.
- **`extension/src/page-control/loop.ts`:**
  - Computed `field_answered` from `fields.filter((f) => f.answered).length` instead of `!missingRefs.has(f.ref)`, so bare phone prefixes, invalid optional fields, and dropdown placeholders no longer inflate the count.
  - Verified rule-based (`!modelDriven`) formatted `type` writes (e.g. `2200000` → `22,00,000`) via `holdsTyped`, keeping them in `st.filled` and the `"Filled ..."` summary (while preserving `{ verified: false, changed: true }` for `modelDriven`).
- **`extension/src/agent-based/form-agent.ts` (`deliver`):**
  - Recorded `changed: true` formatted writes (without an open picker) and `upload` writes in `st.filled`.
- **`extension/src/shared/ui/panel-view.ts`:**
  - Fell back `filledCount` to `agent?.filled?.length ?? 0` when `agent?.filled_count` is absent.
  - Kept the `(done, total)` ratio on a single consistent source (`summary`, `agent`, or early `pageCount`) instead of taking `Math.max` across mismatched numerators and denominators.

### Tests
- `extension/test/commands.test.mjs`: Verified `scanFields` sets `answered: false` for bare phone prefixes, placeholders, and invalid optional fields.
- `extension/test/agent-loop.test.mjs`: Added tests for `questionChoices` reading already-expanded custom controls without clicking, and rule-based formatted numeric writes verifying via `holdsTyped`.
- `extension/test/form-agent.test.mjs`: Added test for `ask_user.choices` forwarding and `deliver` recording formatted writes and uploads in `filled`.
