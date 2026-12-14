import assert from "node:assert/strict";
import { test } from "node:test";
import { customFormCheck, formCheckInput, formCheckPrompt, formCheckVerdict } from "../src/shared/form-check.js";

const PAGE = {
  title: "Talent to JOB Interest Form",
  heading: "Talent to JOB Interest Form",
  submitText: "Submit",
  fields: [{ kind: "text", label: "Full Name", value: "Ada" }, { kind: "text", label: "Email Id" }],
};

test("only the address without its query string and the fields' kinds and labels are sent", () => {
  const input = formCheckInput(PAGE, "https://docs.google.com/forms/d/e/abc/viewform?usp=sf_link&token=secret#x");
  assert.equal(input.url, "https://docs.google.com/forms/d/e/abc/viewform");
  assert.deepEqual(input.fields, [{ kind: "text", label: "Full Name" }, { kind: "text", label: "Email Id" }]);
  assert.equal(JSON.stringify(input).includes("Ada"), false, "never a typed value");
  assert.equal(formCheckInput(PAGE, "not a url").url, "");
});

test("a long form sends at most forty fields to the model", () => {
  const fields = Array.from({ length: 55 }, (_, i) => ({ kind: "text", label: `Q${i}` }));
  const text = formCheckPrompt(formCheckInput({ ...PAGE, fields }, "https://x.test/apply"));
  assert.match(text, /Q39/);
  assert.doesNotMatch(text, /Q40/);
  assert.match(text, /… and 15 more/);
});

test("anything but a clear answer is unclear, which keeps the Apply button", async () => {
  assert.equal(formCheckVerdict("not_application"), "not_application");
  assert.equal(formCheckVerdict("yes"), "unclear");
  const input = formCheckInput(PAGE, "https://x.test/form");
  assert.equal(await customFormCheck({}, input, async () => 'Sure: {"verdict":"application","reason":"hiring form"}'), "application");
  assert.equal(await customFormCheck({}, input, async () => "no json here"), "unclear");
  assert.equal(await customFormCheck({}, input, async () => "{broken"), "unclear");
});
