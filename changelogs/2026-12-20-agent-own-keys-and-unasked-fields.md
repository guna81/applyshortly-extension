# 2026-12-20 — Form agent no longer stops, locks fields or goes in circles on forms it can finish

**Summary:** Fixed faults that made the agent stop with "The agent needs you on the page" on forms it could finish, or repeat the same steps until its AI limit ran out (seen on Ashby and Zoho Recruit forms). Both engines' shared page code and the agent-based engine are affected, so the extension and the in-app runner both get the fixes.

## Changes

- `extension/src/agent-based/form-agent.ts`
  - When `done` is refused for blank required fields, the tool reply now separates the fields the user was never asked about (call `ask_user` with the first ref; a text-only reply pauses the run) from the ones they were asked about (list the ref in `declined`). Before, two required questions skipped together left the agent repeating `done` or stopping in text.
  - When the page rejects the answer the user gave, `ask_user` is allowed for that field again. Before, it was refused with "The user already answered this. Use it", so the agent retyped the rejected value in other formats until the limit. A replacement is asked for once: if the page rejects that too, the agent is told to hand the field over in `declined`.
  - A required field that is blank can always be asked about. Before, one marked as edited by the user could be neither filled, asked about nor left, so the agent gave up.
- `extension/src/agent-based/agent-guards.ts`
  - Once the user has answered for a field whose value the page rejects, the agent may replace that value. Before, it was refused as overwriting an existing answer. Values the user typed on the page themselves stay locked.
  - A box the user left blank can be filled with what they then answer for it.
- `extension/src/page-control/page.ts`
  - Who edited a field, whether the agent is acting, and the panel's saved pointer events now live on the document, not in each copy of the page script. The driver loads the script again whenever any frame navigates (on Ashby, reCAPTCHA frames a few seconds after load). A fresh copy recorded the agent's own typing as the user's edit, which locked a blank required field, and it also forgot fields the user really had edited.
  - A text box's late `change` event no longer marks the field as edited by the user. The browser sends it when the page moves focus off text the agent typed, after the agent's action ended. A person's typing always sends `input`, which still counts, as does `change` on dropdowns, checkboxes and files.
  - `matchOption()` matches an option by its accessible name or by the text it shows. A suggestion showing "Python" but named "Add skill : Python" could never be picked. Agent-based picks only.
  - `noteShown()` can be tied to a field, so suggestions that typing left open still count as that field's options when the pick comes next.
  - `typedSuggestion()` gives the agent the suggestion itself, not the box around it, when only one is left: the middle of that box can be empty, and the click missed.
- `extension/src/page-control/loop.ts`
  - `questionChoices()` (used by `options`, `review` and every question about a dropdown) now runs its click, Backspace and Escape inside `executing()`, like every other agent action. Before, clearing a search that matched nothing was recorded as the user's own edit.
  - `choose()` takes a role-less list narrowed to one suggestion when it is exactly the answer (agent-based picks only).
- `extension/test/form-agent.test.mjs`, `extension/test/agent-guards.test.mjs`, `extension/test/agent-page.test.mjs`, `extension/test/agent-loop.test.mjs`
  - Regression tests for each fault.

## Verification

- Typecheck and `agent_rules.py --check`: passed. Unit tests: `839/839`. Packaging tests: `5/5`.
- Checked on the live Zoho Recruit page without AI: three skills were picked one after another and all stayed.
- In-app live testbed in `auto` mode: the six release-gate forms passed twice (12 of 12, no safety failures, no regression), Zoho Recruit alone passed 3 of 3 with a form closed and reopened midway. Synthetic pages on the extension surface: 19 of 19, no regression.

## Follow-ups

- Reading the options of an Ashby-style location box that is already filled clears it, because the chosen value is plain text in the search box. The agent then sees a blank required field and fills it again. Not changed here.
- The extension surface has not had a live testbed run with these changes. Run it before the next extension release.
