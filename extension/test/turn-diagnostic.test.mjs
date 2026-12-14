import assert from "node:assert/strict";
import { test } from "node:test";
import { turnDiagnostic } from "../src/shared/turn-diagnostic.js";

const obs = (extra = {}) => ({
  url: "https://jobs.example.test/apply/7?token=secret#step2",
  blockers: [],
  elements: [
    { ref: "e1", role: "textbox", name: "Full name", value: "Jane Doe", required: true },
    { ref: "p1", role: "textbox", name: "Password", input_type: "password", value: "hunter2" },
    { ref: "e2", role: "link", name: "Privacy" },
  ],
  diagnostics: {
    console: Array.from({ length: 60 }, (_, i) => ({ level: "error", text: `boom ${i}` })),
    network: [{ status: 500, method: "POST", url: "https://jobs.example.test/api" }],
  },
  ...extra,
});

test("keeps control states and the page's errors, never labels or values", () => {
  const facts = turnDiagnostic(obs(), 3);
  assert.equal(facts.page_url, "https://jobs.example.test/apply/7");
  assert.equal(facts.step, 3);
  assert.deepEqual(facts.password_refs, ["p1"]);
  assert.equal(facts.sensitive, false);
  assert.deepEqual(facts.structure.map((e) => e.role), ["textbox", "textbox", "other"]);
  assert.deepEqual(facts.structure.map((e) => e.value_present), [true, false, false]);
  assert.equal(facts.console.length, 50);
  assert.equal(facts.console.at(-1).text, "boom 59");
  assert.equal(facts.network[0].status, 500);
  const text = JSON.stringify(facts);
  for (const secret of ["Jane", "hunter2", "Full name", "token=secret"]) assert.ok(!text.includes(secret), secret);
});

test("a sign-in or verification page is marked sensitive", () => {
  assert.equal(turnDiagnostic(obs({ blockers: ["login"] }), 0).sensitive, true);
  assert.equal(turnDiagnostic(obs({ blockers: ["captcha"] }), 0).sensitive, true);
});

test("an observation without diagnostics still gives bounded facts", () => {
  const facts = turnDiagnostic({ url: "not a url?x=1" }, NaN);
  assert.equal(facts.page_url, "not a url");
  assert.equal(facts.step, 0);
  assert.deepEqual([facts.structure, facts.console, facts.network], [[], [], []]);
});
