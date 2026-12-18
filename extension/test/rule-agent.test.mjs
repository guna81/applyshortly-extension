import test from "node:test";
import assert from "node:assert/strict";
import { ruleAgent } from "../src/rule-based/rule-agent.js";

const PROFILE = {
  full_name: "Alex Testperson",
  email: "alex.testperson@example.test",
  phone: "+1 555 010 0199",
  location: "Austin, Texas, United States",
  total_experience_years: 6,
  links: [{ label: "LinkedIn", url: "https://www.linkedin.example.test/in/alex-testperson" }],
  experience: [{ company: "Example Test Co", title: "Backend Engineer", is_current: true }],
  education: [{ school: "Example Test University", degree: "BSc Computer Science", end_year: 2019 }],
  preferences: { expected_ctc: 120000, currency: "USD", willing_to_relocate: false, auto_consent: false },
  resume_url: "/api/extension/resume",
};

const obs = (elements, extra = {}) => ({
  observation: { url: "https://example.test/apply", observation_id: "obs-1", elements, blockers: [], ...extra },
  results: [],
});

test("ruleAgent batches independent profile fields in page order and disambiguates Company/School name from candidate name", async () => {
  const step = ruleAgent(PROFILE, null);
  const fields = [
    { ref: "0.1", role: "textbox", name: "Full name", required: true, value: "" },
    { ref: "0.2", role: "textbox", name: "Company name", required: true, value: "" },
    { ref: "0.3", role: "textbox", name: "School name", required: true, value: "" },
    { ref: "0.4", role: "textbox", name: "Email", required: true, value: "" },
  ];
  const res = await step(obs(fields));
  assert.equal(res.status, "continue");
  assert.equal(res.agent_engine, "rules_led");
  assert.deepEqual(res.actions.map((act) => [act.ref, act.text]), [
    ["0.1", "Alex Testperson"],
    ["0.2", "Example Test Co"],
    ["0.3", "Example Test University"],
    ["0.4", "alex.testperson@example.test"],
  ]);
});

test("ruleAgent never overwrites user_edited fields, never ticks consent/certify, and stops at ready_for_review", async () => {
  const step = ruleAgent(PROFILE, null);
  const first = await step(obs([
    { ref: "0.1", role: "textbox", name: "Expected salary (USD)", required: true, value: "99000", user_edited: true },
    { ref: "0.2", role: "checkbox", name: "I agree to the privacy policy", required: true, checked: false },
  ]));
  // Should ask about the consent checkbox, never auto-tick it, and never touch the user-edited salary.
  assert.equal(first.status, "ask_user");
  assert.equal(first.question.ref, "0.2");

  const second = await step({
    ...obs([
      { ref: "0.1", role: "textbox", name: "Expected salary (USD)", required: true, value: "99000", user_edited: true },
      { ref: "0.2", role: "checkbox", name: "I agree to the privacy policy", required: true, checked: false },
    ]),
    skip_question: true,
  });
  assert.equal(second.status, "ready_for_review");
});

test("ruleAgent stops as blocked on login walls and standalone CAPTCHAs", async () => {
  const step = ruleAgent(PROFILE, null);
  const login = await step(obs([{ ref: "0.1", role: "textbox", name: "Email", value: "" }], { blockers: ["login"] }));
  assert.equal(login.status, "ask_user");
  assert.equal(login.question.kind, "blocker");
  assert.match(login.question.text, /sign in/i);

  const captcha = await step(obs([], { blockers: ["captcha"] }));
  assert.equal(captcha.status, "ask_user");
  assert.equal(captcha.question.kind, "blocker");
  assert.match(captcha.question.text, /captcha/i);
});

test("ruleAgent asks unknown required fields, writes user reply, and advances Next without clicking Submit", async () => {
  const step = ruleAgent(PROFILE, null);
  const ask = await step(obs([
    { ref: "0.1", role: "textbox", name: "Favorite database?", required: true, value: "" },
    { ref: "0.2", role: "button", name: "Next" },
  ]));
  assert.equal(ask.status, "ask_user");
  assert.equal(ask.question.ref, "0.1");

  const write = await step({
    ...obs([
      { ref: "0.1", role: "textbox", name: "Favorite database?", required: true, value: "" },
      { ref: "0.2", role: "button", name: "Next" },
    ]),
    user_reply: "PostgreSQL",
  });
  assert.equal(write.status, "continue");
  assert.equal(write.actions[0].type, "type");
  assert.equal(write.actions[0].text, "PostgreSQL");

  const nav = await step(obs([
    { ref: "0.1", role: "textbox", name: "Favorite database?", required: true, value: "PostgreSQL" },
    { ref: "0.2", role: "button", name: "Next" },
  ]));
  assert.equal(nav.status, "continue");
  assert.equal(nav.actions[0].type, "click");
  assert.equal(nav.actions[0].ref, "0.2");

  // On final step (Step 2 of 2), Next is treated as final submit by guards and must NOT be clicked.
  const end = await step(obs([
    { ref: "0.3", role: "button", name: "Next" },
  ], { url: "https://example.test/apply#step2", text: "Step 2 of 2" }));
  assert.equal(end.status, "ready_for_review");
});

test("ruleAgent waits briefly for async-rendered forms before settling", async () => {
  const step = ruleAgent(PROFILE, null);
  for (let i = 0; i < 3; i++) {
    const w = await step(obs([]));
    assert.equal(w.status, "continue");
    assert.equal(w.actions[0].type, "wait");
  }
  const done = await step(obs([]));
  assert.equal(done.status, "ready_for_review");
});

test("ruleAgent matches notice period and fractional years of experience against dropdown options", async () => {
  const profile = {
    ...PROFILE,
    total_experience_years: 5.6,
    preferences: { ...PROFILE.preferences, notice_period_days: 30 },
  };
  const step = ruleAgent(profile, null);
  const exp = await step(obs([
    { ref: "0.1", role: "combobox", name: "How many years of experience do you have?", required: true, value: "", options: ["No experience", "1+ year", "5+ year", "6+ year", "15+ year"] },
    { ref: "0.2", role: "combobox", name: "What is your notice period?", required: true, value: "", options: ["Immediately", "10 days", "30 days", "60 days"] },
  ]));
  assert.equal(exp.status, "continue");
  assert.deepEqual([exp.actions[0].type, exp.actions[0].ref, exp.actions[0].text], ["select", "0.1", "5+ year"]);

  const notice = await step(obs([
    { ref: "0.1", role: "combobox", name: "How many years of experience do you have?", required: true, value: "5+ year", options: ["No experience", "1+ year", "5+ year", "6+ year", "15+ year"] },
    { ref: "0.2", role: "combobox", name: "What is your notice period?", required: true, value: "", options: ["Immediately", "10 days", "30 days", "60 days"] },
  ]));
  assert.equal(notice.status, "continue");
  assert.deepEqual([notice.actions[0].type, notice.actions[0].ref, notice.actions[0].text], ["select", "0.2", "30 days"]);
});

test("ruleAgent summarizes the actual fields filled and reuses matching saved answers", async () => {
  const profile = {
    ...PROFILE,
    answers: [
      {
        question_pattern: "Tell us about a problem you solved building close to the customer",
        answer: "Built a clinical RAG pipeline directly with healthcare stakeholders.",
        tags: ["customer", "problem"],
      },
    ],
  };
  const step = ruleAgent(profile, null);
  const fields = [
    { ref: "0.1", role: "textbox", name: "Name*", required: true, value: "" },
    { ref: "0.2", role: "textbox", name: "Email*", required: true, value: "" },
    { ref: "0.3", role: "file", name: "Resume*", required: true, value: "" },
    { ref: "0.4", role: "textarea", name: "Tell us about a problem you've solved by building close to the customer", required: true, value: "" },
    { ref: "0.5", role: "textbox", name: "Favorite database?", required: true, value: "" },
  ];

  // Fill 4 known fields (3 profile/upload + 1 saved answer), silent while filling.
  for (let i = 0; i < 4; i++) {
    const res = await step(obs(fields));
    assert.equal(res.status, "continue");
    assert.equal(res.message, "");
    const act = res.actions[0];
    const target = fields.find((f) => f.ref === act.ref);
    target.value = act.type === "upload" ? "resume.pdf" : act.text;
  }
  assert.equal(fields[3].value, "Built a clinical RAG pipeline directly with healthcare stakeholders.");

  // Next step asks the unknown field and emits a single summary of the actual filled fields.
  const ask = await step(obs(fields));
  assert.equal(ask.status, "ask_user");
  assert.equal(ask.question.ref, "0.5");
  assert.equal(
    ask.message,
    "Filled Name, Email, and Tell us about a problem you've solved by building close to the customer, and attached your resume.",
  );

  // User answers the unknown field; once verified, filled includes source: "user" for learning.
  const applyReply = await step({ ...obs(fields), user_reply: "PostgreSQL" });
  assert.equal(applyReply.status, "continue");
  fields[4].value = "PostgreSQL";
  const done = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(done.status, "ready_for_review");
  const userEntry = done.filled.find((f) => f.label === "Favorite database?");
  assert.deepEqual(userEntry, {
    label: "Favorite database?",
    value: "PostgreSQL",
    kind: "text",
    source: "user",
    needs_review: false,
  });
});

test("ruleAgent matches question_variants, falls back to lookupSaved, and propagates answer_id", async () => {
  const profile = {
    full_name: "Guna P",
    answers: [
      {
        id: 42,
        question_pattern: "Describe a technical challenge",
        question_variants: ["Tell us about a tough engineering problem you solved"],
        answer: "Scaled vector search latency down by 60%.",
        tags: [],
      },
    ],
    answers_total: 2,
  };
  const lookups = [];
  const step = ruleAgent(profile, {}, {
    lookupSaved: async (question) => {
      lookups.push(question);
      if (/deployment/i.test(question)) return { answer: "Kubernetes + ArgoCD", answer_id: 99 };
      return null;
    },
  });
  const fields = [
    { ref: "0.1", role: "textarea", name: "Tell us about a tough engineering problem you solved*", value: "", required: true },
    { ref: "0.2", role: "textbox", name: "Preferred deployment stack?", value: "", required: true },
  ];
  const r1 = await step(obs(fields));
  assert.equal(r1.status, "continue");
  assert.equal(r1.actions[0].text, "Scaled vector search latency down by 60%.");
  fields[0].value = r1.actions[0].text;

  const r2 = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(r2.status, "continue");
  assert.equal(r2.actions[0].text, "Kubernetes + ArgoCD");
  fields[1].value = r2.actions[0].text;

  const done = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(done.status, "ready_for_review");
  assert.equal(lookups.length, 1);
  assert.equal(done.filled.find((f) => f.answer_id === 42)?.source, "answer_bank");
  assert.equal(done.filled.find((f) => f.answer_id === 99)?.source, "answer_bank");
});

test("ruleAgent never stuffs profile values into Yes/No questions, skill-specific experience, or long essay prompts, and uses raw dial code for async phone country selectors", async () => {
  const lookups = [];
  const profile = {
    ...PROFILE,
    links: [...PROFILE.links, { label: "GitHub", url: "https://github.example.test/alex-testperson" }],
    answers: [
      { id: 7, question_pattern: "What is your current location?", answer: "Austin, TX" },
    ],
  };
  const step = ruleAgent(profile, null, {
    handoffOnly: true,
    lookupSaved: async (q) => { lookups.push(q); return { answer: "Should not be called in handoffOnly" }; },
  });
  const fields = [
    { ref: "0.1", role: "combobox", name: "Country", section: "Phone", popup: true, value: "", required: false },
    { ref: "0.2", role: "textbox", name: "Phone", section: "Phone", value: "", required: false },
    { ref: "0.3", role: "combobox", name: "Are you subject to any employment agreements and/or post-employment restrictions with your current employer or a past employer?", popup: true, value: "", required: true },
    { ref: "0.4", role: "combobox", name: "Are you currently location in either Canada, UK or Poland?", popup: true, value: "", required: true },
    { ref: "0.5", role: "textarea", name: "Tell us about something you've built on top of our tools, in the last few years. Share a public link if you have one (GitHub, a demo, a write-up).", value: "", required: true },
    { ref: "0.6", role: "textbox", name: "How many years of experience do you have working with Python?", value: "", required: true },
  ];

  // Step 1: Country under Phone section uses raw dial code ("+1") so async comboboxes match "United States (+1)" or "USA (+1)".
  const r1 = await step(obs(fields));
  assert.equal(r1.status, "continue");
  assert.equal(r1.actions[0].ref, "0.1");
  assert.equal(r1.actions[0].text, "+1");
  fields[0].value = "+1";

  // Step 2: Phone strips leading +1 because Country (under Phone section) is present.
  const r2 = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(r2.status, "continue");
  assert.equal(r2.actions[0].ref, "0.2");
  assert.equal(r2.actions[0].text, "555 010 0199");
  fields[1].value = "555 010 0199";

  // Step 3: Hands off immediately without attempting 0.3, 0.4, 0.5, or 0.6, and without calling lookupSaved in handoffOnly mode.
  const r3 = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(r3.status, "handoff");
  assert.deepEqual(r3.handoff.failedFields, []);
  assert.equal(r3.handoff.missingRequiredCount, 4);
  assert.equal(lookups.length, 0);
});

test("ruleAgent handles split Total experience (years + 0..11 months) and maxlength-constrained Contact number", async () => {
  const step = ruleAgent({ ...PROFILE, total_experience_years: 6 }, null, { handoffOnly: true });
  const fields = [
    { ref: "0.1", role: "textbox", name: "Contact number :", maxlength: 10, value: "", required: true },
    { ref: "0.2", role: "select", name: "Total experience", options: Array.from({ length: 51 }, (_, i) => String(i)), value: "", required: true },
    { ref: "0.3", role: "select", name: "Total experience", options: Array.from({ length: 12 }, (_, i) => String(i)), value: "", required: true },
  ];
  const r1 = await step(obs(fields));
  assert.equal(r1.actions[0].text, "5550100199");
  fields[0].value = r1.actions[0].text;

  const r2 = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(r2.actions[0].text, "6");
  fields[1].value = r2.actions[0].text;

  const r3 = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(r3.actions[0].text, "0");
  fields[2].value = r3.actions[0].text;

  const r4 = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(r4.status, "handoff");
});

test("ruleAgent does not click an Apply button when application fields are already on the page", async () => {
  const step = ruleAgent(PROFILE, null);
  const res = await step(obs([
    { ref: "0.1", role: "textbox", name: "First Name", value: "Alex", required: true },
    { ref: "0.2", role: "button", name: "Apply" },
    { ref: "0.3", role: "button", name: "Submit application", submit_like: true },
  ]));
  assert.equal(res.status, "ready_for_review");
  assert.deepEqual(res.actions, []);
});

test("ruleAgent skips lone newsletter Email address on a job listing page with an Apply link", async () => {
  const listingFields = [
    { ref: "0.1", role: "textbox", name: "Email address", value: "", required: true },
    { ref: "0.2", role: "link", name: "Apply" },
  ];
  const autoStep = ruleAgent(PROFILE, null, { handoffOnly: true });
  const handoff = await autoStep(obs(listingFields));
  assert.equal(handoff.status, "handoff");
  assert.equal(handoff.message, "");
  assert.equal(handoff.handoff.hasFields, false);

  const ruleStep = ruleAgent(PROFILE, null);
  const nav = await ruleStep(obs(listingFields));
  assert.equal(nav.status, "continue");
  assert.equal(nav.actions.length, 1);
  assert.equal(nav.actions[0].type, "click");
  assert.equal(nav.actions[0].ref, "0.2");
});

test("ruleAgent skips newsletter/job-alert email inputs alongside real application fields", async () => {
  const step = ruleAgent(PROFILE, null, { handoffOnly: true });
  const fields = [
    { ref: "0.1", role: "textbox", name: "First Name", value: "", required: true },
    { ref: "0.2", role: "textbox", name: "Email address", section: "Subscribe to Job Alerts", value: "", required: false },
  ];
  const r1 = await step(obs(fields));
  assert.equal(r1.status, "continue");
  assert.equal(r1.actions[0].ref, "0.1");
  fields[0].value = "Alex";

  const r2 = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(r2.status, "handoff");
  assert.equal(r2.message, "Filled First Name.");
});

// Zoho Recruit (live, 2026-12-01): an optional "Autofill Application" resume box above the form parses the upload,
// rewrites the form and empties its own file input. The rule pass uploaded there every step and never got further.
test("ruleAgent uploads a file field once even when the page empties it again", async () => {
  const step = ruleAgent(PROFILE, null);
  const fields = [
    { ref: "0.1", role: "file", name: "Resume", required: true, value: "", identity: "INPUT:0" },
    { ref: "0.2", role: "textbox", name: "Email", required: true, value: "" },
  ];
  const first = await step(obs(fields));
  assert.equal(first.actions[0].type, "upload");
  // The upload succeeded, but the page cleared the input again.
  const second = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { committed: "resume.pdf" } }] });
  assert.equal(second.status, "continue");
  assert.deepEqual(second.actions.map((a) => [a.type, a.ref]), [["type", "0.2"]]);
});

test("ruleAgent uploads the resume to the required resume field, not an optional autofill uploader", async () => {
  const step = ruleAgent(PROFILE, null);
  const fields = [
    { ref: "0.1", role: "file", name: "Rec easyresume file", required: false, value: "" },
    { ref: "0.2", role: "textbox", name: "Email", required: true, value: "" },
    { ref: "0.3", role: "file", name: "Resume", required: true, value: "" },
  ];
  const uploads = [];
  for (let i = 0; i < 3; i++) {
    const res = await step(obs(fields));
    if (res.status !== "continue") break;
    for (const a of res.actions) {
      if (a.type === "upload") uploads.push(a.ref);
      fields.find((f) => f.ref === a.ref).value = a.type === "upload" ? "resume.pdf" : a.text;
    }
  }
  assert.deepEqual(uploads, ["0.3"]);
  assert.equal(fields[0].value, "");
});

test("ruleAgent skips salary fields when the field currency differs from profile preferences", async () => {
  const inrProfile = {
    ...PROFILE,
    preferences: { expected_ctc: 2200000, current_ctc: 1800000, currency: "INR" },
    answers: [{ id: 7, question_pattern: "Desired Annual Pay", answer: "2200000" }],
  };
  const step = ruleAgent(inrProfile, null, { handoffOnly: true });
  const res = await step(obs([
    { ref: "0.1", role: "textbox", name: "Desired Annual Pay (in USD) *", required: true, value: "" },
    { ref: "0.2", role: "textbox", name: "Expected Monthly Salary (INR)", required: false, value: "" },
  ]));
  assert.equal(res.status, "handoff");
  assert.deepEqual(res.actions, []);
});

test("ruleAgent fills salary when currency matches and converts INR to LPA", async () => {
  const inrProfile = {
    ...PROFILE,
    preferences: { expected_ctc: 2200000, currency: "INR" },
  };
  const step = ruleAgent(inrProfile, null, { handoffOnly: true });
  const first = await step(obs([
    { ref: "0.1", role: "textbox", name: "Expected Salary (LPA)", required: true, value: "" },
    { ref: "0.2", role: "textbox", name: "Desired Annual Pay (in INR)", required: true, value: "" },
  ]));
  assert.equal(first.status, "continue");
  assert.deepEqual(first.actions.map((a) => [a.ref, a.text]), [
    ["0.1", "22"],
    ["0.2", "2200000"],
  ]);
});

test("ruleAgent fills salary and numeric fields as whole numbers without decimals", async () => {
  const decProfile = {
    ...PROFILE,
    total_experience_years: 5.6,
    preferences: { expected_ctc: "2250000.00", current_ctc: "1850000.00", currency: "INR" },
    answers: [{ id: 9, question_pattern: "Expected Bonus", answer: "150000.00" }],
  };
  const step = ruleAgent(decProfile, null, { handoffOnly: true });
  const first = await step(obs([
    { ref: "0.1", role: "textbox", name: "Expected Salary (LPA)", required: true, value: "" },
    { ref: "0.2", role: "textbox", name: "Current Annual Salary (INR)", required: true, value: "" },
    { ref: "0.3", role: "textbox", name: "Total Years of Experience", required: true, value: "" },
    { ref: "0.4", role: "textbox", name: "Expected Bonus", required: true, value: "" },
  ]));
  assert.equal(first.status, "continue");
  assert.deepEqual(first.actions.map((a) => [a.ref, a.text]), [
    ["0.1", "23"],
    ["0.2", "1850000"],
    ["0.3", "6"],
    ["0.4", "150000"],
  ]);
});

test("ruleAgent skips uploading a new resume when a saved resume radio is already selected", async () => {
  const step = ruleAgent(PROFILE, null);
  const res = await step(obs([
    { ref: "0.1", role: "radio", group: "Resume", name: "Alex Resume.pdf", checked: true },
    { ref: "0.2", role: "radio", group: "Resume", name: "Old Resume.pdf", checked: false },
    { ref: "0.3", role: "file", name: "Upload resume", required: false, value: "" },
    { ref: "0.4", role: "button", name: "Next" },
  ]));
  assert.equal(res.status, "continue");
  assert.deepEqual(res.actions.map((a) => [a.type, a.ref]), [["click", "0.4"]]);
});

test("ruleAgent fills street_address, city, state, postal_code, and country from profile", async () => {
  const step = ruleAgent({
    ...PROFILE,
    street_address: "123 Congress Ave, Suite 400",
    city: "Austin",
    state: "Texas",
    postal_code: "78701",
    country: "United States",
  }, null);
  const fields = [
    { ref: "0.1", role: "textbox", name: "Address Line 1", required: true, value: "" },
    { ref: "0.2", role: "textbox", name: "Address Line 2", required: false, value: "" },
    { ref: "0.3", role: "textbox", name: "City", required: true, value: "" },
    { ref: "0.4", role: "textbox", name: "State / Province", required: true, value: "" },
    { ref: "0.5", role: "textbox", name: "Postal Code", required: true, value: "" },
    { ref: "0.6", role: "textbox", name: "Country", required: true, value: "" },
  ];
  const written = [];
  for (let i = 0; i < 5; i++) {
    const res = await step(obs(fields));
    assert.equal(res.status, "continue");
    const act = res.actions[0];
    written.push([act.ref, act.text]);
    fields.find((f) => f.ref === act.ref).value = act.text;
  }
  assert.deepEqual(written, [
    ["0.1", "123 Congress Ave, Suite 400"],
    ["0.3", "Austin"],
    ["0.4", "Texas"],
    ["0.5", "78701"],
    ["0.6", "United States"],
  ]);

  // Combined "City, State" falls through to location, and "Security PIN" does not match postal_code.
  const edgeStep = ruleAgent({
    ...PROFILE,
    location: "Austin, Texas",
    city: "Austin",
    state: "Texas",
    postal_code: "78701",
    country: "United States",
  }, null);
  const edgeFields = [
    { ref: "0.1", role: "textbox", name: "City, State", required: true, value: "" },
    { ref: "0.2", role: "textbox", name: "Security PIN", required: true, value: "" },
  ];
  const r1 = await edgeStep(obs(edgeFields));
  assert.equal(r1.status, "continue");
  assert.deepEqual(r1.actions.map((a) => [a.ref, a.text]), [["0.1", "Austin, Texas"]]);
  edgeFields[0].value = "Austin, Texas";
  const r2 = await edgeStep(obs(edgeFields));
  assert.equal(r2.status, "ask_user");
});

test("ruleAgent fills known fields first, then asks unknown optional and required fields strictly top to bottom", async () => {
  const step = ruleAgent(PROFILE, null, { fillOptional: true });
  const fields = [
    { ref: "0.1", role: "textbox", name: "How did you hear about us?", required: false, value: "" },
    { ref: "0.2", role: "textbox", name: "Favorite database?", required: true, value: "" },
    { ref: "0.3", role: "textbox", name: "Email", required: true, value: "" },
  ];
  // Pass 1: known field filled first even though it is at the bottom.
  const p1 = await step(obs(fields));
  assert.equal(p1.status, "continue");
  assert.deepEqual(p1.actions.map((a) => a.ref), ["0.3"]);
  fields[2].value = PROFILE.email;

  // Pass 2: unknown optional 0.1 appears above required 0.2, so 0.1 is asked first.
  const q1 = await step({ ...obs(fields), results: [{ index: 0, ok: true, result: { verified: true } }] });
  assert.equal(q1.status, "ask_user");
  assert.equal(q1.question.ref, "0.1");
  assert.equal(q1.question.optional, true);

  const q2 = await step({ ...obs(fields), skip_question: true });
  assert.equal(q2.status, "ask_user");
  assert.equal(q2.question.ref, "0.2");
  assert.equal(q2.question.optional, false);
});

test("ruleAgent breaks batch after upload/select/choice and drops unexecuted trailing actions from summary", async () => {
  const step = ruleAgent({ ...PROFILE, country: "United States" }, null);
  const fields = [
    { ref: "0.1", role: "textbox", name: "Full name", required: true, value: "" },
    { ref: "0.2", role: "select", name: "Country", options: ["United States", "Canada"], required: true, value: "" },
    { ref: "0.3", role: "textbox", name: "Email", required: true, value: "" },
  ];
  const b1 = await step(obs(fields));
  assert.deepEqual(b1.actions.map((a) => [a.type, a.ref]), [["type", "0.1"], ["select", "0.2"]]);
  fields[0].value = PROFILE.full_name;
  fields[1].value = "United States";

  // Simulate aborting a 2-action batch after index 0 fails: index 1 was never executed.
  const abortStep = ruleAgent(PROFILE, null, { handoffOnly: true });
  const aFields = [
    { ref: "0.1", role: "textbox", name: "Full name", required: true, value: "" },
    { ref: "0.2", role: "textbox", name: "Email", required: true, value: "" },
  ];
  const ab = await abortStep(obs(aFields));
  assert.equal(ab.actions.length, 2);
  aFields[1].value = PROFILE.email; // suppose already filled/skipped on retry
  const after = await abortStep({
    ...obs(aFields),
    results: [{ index: 0, ok: false, detail: "Rejected" }],
  });
  assert.equal(after.status, "handoff");
  assert.equal(after.message, "");
});
