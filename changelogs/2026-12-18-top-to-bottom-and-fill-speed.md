# 2026-12-18 — Top-to-bottom Pass 2 ordering and form-fill speed optimizations

**Summary:** Keeps the two-pass workflow (known fields first, then unknowns), fixes Pass 2 top-to-bottom ordering in the rule-based engine, and removes major wait/round-trip bottlenecks shared across both form engines.

## Changes

### Rule-based engine (`extension/src/rule-based/rule-agent.ts`)
- **Pass 2 page order:** Sorted remaining required and enabled optional unknowns strictly by their position in `obs.elements` instead of asking all required fields before all optional fields.
- **Batching (`MAX_BATCH = 10`):** Batched consecutive independent plain writes (`type` and single `check`) in page order while still breaking the batch after `upload`, `select`, or choice groups so form rewrites and conditional fields are re-observed immediately.
- **Aborted-batch summary hygiene:** Dropped unexecuted trailing actions from `filledBatch` when `body.results` reports an early batch abort.
- **Parallel saved-answer prefetch:** Prefetched unmatched `lookupSaved` labels in parallel (up to `MAX_BATCH`) in standalone rule-based mode instead of awaiting them serially.

### Shared page-control loop (`extension/src/page-control/loop.ts`)
- **Scoped `typedSuggestion` polling:** In `typeInto()`, only wait/poll up to 1.5 s for async suggestions on popup/combobox inputs (`isPopup`). Plain textboxes check `typedSuggestion` once immediately instead of polling the full DOM for 1.5 s on every field.
- **Faster popup timeout for agent `type`:** Lowered the `modelDriven && isPopup` open-picker wait from 2.5 s to 1.5 s.
- **Observation speed (`observeTab`):** Inspected frames in parallel with `Promise.all` (preserving frame order) and cached `driver.offset(frame, frames)` once per frame instead of calling it once per element.
- **Immediate `readCommitted()` check:** Checked `committedValue` once immediately before sleeping on dropdown picks (with backoff `[100, 200, 250]` ms) instead of sleeping 150 ms unconditionally.
- **Duplicate `case "wait":` fix:** Removed the shadowing `case "wait":` branch that ignored `action.ms` and always slept `WAIT_ACTION_MS` (4,000 ms); `action.ms` is now respected (defaulting to `WAIT_ACTION_MS`, capped at 5,000 ms).
- **Adaptive `settle()` and inter-action pause:** Lowered `ACTION_PAUSE_MS` from 120 ms to 40 ms, skipped the trailing pause after the last action in a batch, and passed a 100 ms `quietMs` to `settle()` after clean batches of plain `type`/`check` writes (keeping 400 ms after navigation, `click`, `select`, `upload`, or failures).

### Tests
- `extension/test/rule-agent.test.mjs`: Updated the 3 batch-size assertions for `MAX_BATCH = 10` and added tests for interleaved Pass 2 top-to-bottom ordering, batch-breaking on `select`, and dropping unexecuted trailing actions from the fill summary on early abort.
- `extension/test/agent-loop.test.mjs`: Added a test verifying `observeTab` caches `driver.offset` once per frame and `execute` `wait` honors `action.ms`.

## Follow-ups / Notes
- `auto-agent.ts` still runs the deterministic rule pass before the agent pass (so in Auto mode, rule-matched fields are filled before agent-matched fields) and keeps the existing 1-turn Agent review when credits are available.
- `apply-assistant/browser-runner/agent-bundle/` will need `make runner-bundle-sync` in `apply-assistant` (and `extension.lock.json` refreshed once pushed) to pick up these changes for server-side runs.
