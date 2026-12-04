import assert from "node:assert/strict";
import test from "node:test";
import { candidateContext } from "../src/shared/candidate-context.js";
import "../src/page-control/phone.js";
import "../src/rule-based/profile-answer.js";

test("candidateContext includes profile languages when present", () => {
  const ctx = candidateContext({
    full_name: "Ada Lovelace",
    languages: [
      { language: "English", proficiency: "Native or bilingual" },
      { language: "French", proficiency: "Professional working" },
    ],
  });
  assert.deepEqual(ctx.languages, [
    { language: "English", proficiency: "Native or bilingual" },
    { language: "French", proficiency: "Professional working" },
  ]);

  const empty = candidateContext({ full_name: "Ada Lovelace", languages: [] });
  assert.equal("languages" in empty, false);
});

test("profileAnswer resolves spoken languages and language proficiency deterministically", () => {
  const { profileAnswer } = globalThis.JobHuntProfile;
  const profile = {
    languages: [
      { language: "English", proficiency: "Native or bilingual" },
      { language: "German", proficiency: "Limited working" },
      { language: "Hindi", proficiency: null },
    ],
  };

  assert.equal(profileAnswer("English proficiency", profile)?.value, "Native or bilingual");
  assert.equal(profileAnswer("Level of German", profile)?.value, "Limited working");
  assert.equal(profileAnswer("Are you fluent in English?", profile)?.value, "Yes (Native or bilingual)");
  assert.equal(profileAnswer("Are you fluent in German?", profile), null);
  assert.equal(profileAnswer("Do you speak Hindi?", profile)?.value, "Yes");
  assert.equal(
    profileAnswer("Languages spoken", profile)?.value,
    "English (Native or bilingual), German (Limited working), Hindi",
  );
  assert.equal(profileAnswer("Programming languages", profile), null);
});
