import assert from "node:assert/strict";
import { test } from "node:test";
import { customSubmitCheck, pageChanged, verifySubmitCheck } from "../src/shared/submit-check.js";

const FORM = "Full name\nAbout you\nSubmit application";
const THANKS = "Thank you — our talent team will review your application and respond within five business days.";
const AFTER = `${FORM}\n${THANKS}`;

test("a new receipt quoted by the model confirms, whatever its dash or spacing", () => {
  assert.equal(verifySubmitCheck("submitted", "Thank you -  our talent team will review your application", FORM, AFTER).confirmed, true);
});

test("anything but new positive evidence stays unconfirmed", () => {
  for (const [verdict, evidence, before, after] of [
    ["unclear", THANKS, FORM, AFTER],
    ["not_submitted", THANKS, FORM, AFTER],
    ["submitted", "We received your application", FORM, AFTER],
    ["submitted", THANKS, AFTER, AFTER],
    ["submitted", "Thanks!", FORM, `${FORM}\nThanks!`],
    ["submitted", "Application failed: please try again", FORM, `${FORM}\nApplication failed: please try again`],
    ["submitted", "", FORM, AFTER],
    ["yes", THANKS, FORM, AFTER],
  ]) assert.equal(verifySubmitCheck(verdict, evidence, before, after).confirmed, false, `${verdict}: ${evidence}`);
});

test("an unchanged or empty page is not worth a model call", () => {
  assert.equal(pageChanged(FORM, FORM), false);
  assert.equal(pageChanged(FORM, "  "), false);
  assert.equal(pageChanged(FORM, AFTER), true);
});

test("the user's own provider gets both page texts and a reply that isn't JSON confirms nothing", async () => {
  let seen;
  const ok = await customSubmitCheck({}, { url: "https://x.test", before_text: FORM, after_text: AFTER }, async (_c, messages) => {
    seen = messages;
    return `Sure: ${JSON.stringify({ verdict: "submitted", evidence: THANKS })}`;
  });
  assert.equal(ok.confirmed, true);
  assert.match(seen[1].content, /before Submit was clicked:\n<<<\nFull name/);
  const bad = await customSubmitCheck({}, { url: "", before_text: FORM, after_text: AFTER }, async () => "It worked!");
  assert.equal(bad.confirmed, false);
});
