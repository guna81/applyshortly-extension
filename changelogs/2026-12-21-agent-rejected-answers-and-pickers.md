# 2026-12-21 — Agent: fields it left blank though it could have filled them

**Summary:** Fixes for fields the agent left blank or handed to the user although it had the answer. They were found by running real job forms and the practice pages with a real model.

## Changes

- An option such as "I don't wish to answer" counts as an answer
  - `extension/src/agent-based/form-agent.ts`: the message that carries the user's reply says that one of the field's own options is an answer to select, even when it reads like declining.
  - Checked live: an optional self-identification question on a Greenhouse form, left blank before, is filled.
- An answer the page does not take can be asked for once more
  - `extension/src/agent-based/form-agent.ts`: when a write of the user's answer fails and the field stays blank (for example "30 days" in a date box), the answer counts as rejected, as for values the page marks invalid. If the second answer fails too, the field goes to the user.
  - Checked with a real model on the multi-step practice page with a date box.
- Fields that take several items are filled one item at a time
  - `extension/src/agent-based/agent-guards.ts`: new `droppedText()` finds text the agent typed that the page did not keep. Options picked from a list and boxes emptied by a page reload are left out.
  - `extension/src/agent-based/form-agent.ts`: the next step tells the agent about that text.
  - `extension/src/agent-based/agent-prompt.ts`, `extension/src/agent-based/tools.ts`: one `select_option` per item, never one comma-separated text.
  - Checked live: the required skills field on a Zoho Recruit form is filled in every run since the change.
- The agent finishes only on the form's last step
  - `extension/src/agent-based/agent-prompt.ts`, `extension/src/agent-based/tools.ts`: while a button leads to a further step, the agent clicks it, also when only an optional field is left. It stops earlier only when a required field left for the user blocks the form.
  - Checked with a real model on the multi-step LinkedIn practice page, where the agent had stopped at step 2 of 6.
- Values lost when a form is reopened are put back
  - `extension/src/agent-based/form-agent.ts`: when a field the agent had filled is blank again, the agent is told the earlier value and to fill it again. It may ask the user only if the value is lost a second time.
  - Checked live in the in-app version: an Ashby form's location was filled again after the form was reopened.

## Tests

- `extension/test/form-agent.test.mjs`: tests for each change.

## Follow-ups

- Rereading the options of a filled Ashby-style location box still clears it.
