# 2026-12-21 — Agent: fields it left blank though it could have filled them

**Summary:** Fixes for fields the agent left blank or handed to the user although it had the answer. They were found by running real job forms and the practice pages with a real model.

## Changes

- An option such as "I don't wish to answer" counts as an answer
  - `extension/src/agent-based/form-agent.ts`: the message that carries the user's reply says that one of the field's own options is an answer to select, even when it reads like declining.
  - Checked live: an optional self-identification question on a Greenhouse form, left blank before, is filled.

## Tests

- `extension/test/form-agent.test.mjs`: tests for each change.

## Follow-ups

- Rereading the options of a filled Ashby-style location box still clears it.
