import assert from "node:assert/strict";
import test from "node:test";
import { createGuards, newGuardState } from "../src/agent-based/agent-guards.js";
import { buildSystem } from "../src/agent-based/agent-prompt.js";
import { ruleAgent } from "../src/rule-based/rule-agent.js";
import { candidateContext } from "../src/shared/candidate-context.js";
import "../src/page-control/phone.js";
import "../src/rule-based/profile-answer.js";

const el = (ref, role, name, extra = {}) => ({ ref, role, name, value: "", required: true, ...extra });
const page = (elements, extra = {}) => ({
  url: "https://jobs.example/apply",
  observation_id: "o1",
  text: "",
  elements,
  tabs: [],
  blockers: [],
  ...extra,
});

test("candidateContext exposes profile cover letter text and file availability", () => {
  const fromFile = candidateContext({ cover_letter_url: "/api/extension/cover-letter", cover_letter: "Extracted body" });
  assert.equal(fromFile.has_cover_letter_file, true);
  assert.equal(fromFile.cover_letter, "Extracted body");

  const fromTextOnly = candidateContext({ cover_letter: "Drafted body" });
  assert.equal(fromTextOnly.has_cover_letter_file, true);
  assert.equal(fromTextOnly.cover_letter, "Drafted body");

  const empty = candidateContext({});
  assert.equal(empty.has_cover_letter_file, false);
  assert.equal("cover_letter" in empty, false);
});

test("agent-guards allows cover_letter upload from profile cover_letter_url or profile cover_letter", () => {
  const obs = page([el("f1", "file", "Cover letter")]);

  const withFile = createGuards({ profile: { cover_letter_url: "/api/extension/cover-letter" }, job: null });
  assert.equal(withFile.vet({ type: "upload", ref: "f1", file: "cover_letter" }, obs, newGuardState()).ok, true);

  const withDrafted = createGuards({ profile: { cover_letter: "Dear Hiring Manager..." }, job: null });
  assert.equal(withDrafted.vet({ type: "upload", ref: "f1", file: "cover_letter" }, obs, newGuardState()).ok, true);
});

test("buildSystem includes profile cover letter availability and text", () => {
  const sys = buildSystem(
    { full_name: "Ada", cover_letter: "Dear Hiring Manager, I build compilers.", cover_letter_url: "/api/extension/cover-letter" },
    { title: "Engineer", company: "Acme" },
  );
  assert.match(sys, /"has_cover_letter_file":true/);
  assert.match(sys, /Dear Hiring Manager, I build compilers\./);
});

test("profileAnswer uses app cover letter first, then falls back to profile cover letter", () => {
  const { profileAnswer } = globalThis.JobHuntProfile;
  assert.equal(
    profileAnswer("Cover letter", { cover_letter: "Profile letter" }, { cover_letter: "Tailored letter" })?.value,
    "Tailored letter",
  );
  assert.equal(
    profileAnswer("Cover letter", { cover_letter: "Profile letter" }, null)?.value,
    "Profile letter",
  );
});

test("ruleAgent attaches profile cover letter file and fills cover letter textarea", async () => {
  const profile = {
    full_name: "Ada Lovelace",
    email: "ada@example.com",
    resume_url: "/api/extension/resume",
    cover_letter_url: "/api/extension/cover-letter",
    cover_letter: "Dear Hiring Manager, I would love to join your engineering team.",
  };
  const step = ruleAgent(profile, { title: "Backend Engineer", company: "Acme" }, { fillOptional: true });
  const fields = [
    el("e1", "file", "Resume/CV", { required: true }),
    el("e2", "file", "Cover Letter", { required: false }),
    el("e3", "textarea", "Cover Letter", { required: false }),
  ];
  const seen = [];
  for (let i = 0; i < 3; i++) {
    const res = await step({ observation: page(fields), results: [] });
    assert.equal(res.status, "continue");
    assert.equal(res.actions.length, 1);
    const act = res.actions[0];
    seen.push(act);
    const target = fields.find((f) => f.ref === act.ref);
    target.value = act.type === "upload" ? "attached.pdf" : act.text;
  }
  assert.ok(seen.some((a) => a.type === "upload" && a.ref === "e1" && a.file === "resume"));
  assert.ok(seen.some((a) => a.type === "upload" && a.ref === "e2" && a.file === "cover_letter"));
  assert.ok(seen.some((a) => a.type === "type" && a.ref === "e3" && a.text.includes("join your engineering team")));
});
