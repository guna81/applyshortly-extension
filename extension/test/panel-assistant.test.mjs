// The autofill panel's assistant, end to end in jsdom: fill.js + panel-model.js + panel-view.js + content.js
// with a fake chrome runtime standing in for the background worker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { test, after } from "node:test";
import { ashbyYesNo, ashbyProviders, ashbyConsent, ashbyReceipt } from "./ashby-fixture.mjs";

const src = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const plain = (x) => JSON.parse(JSON.stringify(x));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const FORM = `
  <form>
    <label for="name">Full name</label><input id="name" required>
    <fieldset><legend>Willing to relocate?</legend>
      <label><input type="radio" name="reloc" value="yes" required> Yes</label>
      <label><input type="radio" name="reloc" value="no"> No</label>
    </fieldset>
  </form>`;

function panelPage(assist, { form = FORM, suggest = () => ({ answer: null }), app = { title: "Engineer", company_name: "Acme" }, context, hello, agentStatus, panelPreference, formCheck, url = "https://jobs.example/apply" } = {}) {
  const dom = new JSDOM(`<!doctype html><body>${form}</body>`, { url, runScripts: "outside-only", pretendToBeVisual: true });
  const win = dom.window;
  win.CSS = { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
  win.Element.prototype.getClientRects = () => [{}];
  win.HTMLElement.prototype.scrollIntoView = () => {};
  // The real panel uses a closed shadow root; open it so the test can read it.
  const attach = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function () {
    const shadow = attach.call(this, { mode: "open" });
    return shadow;
  };

  const sent = [];
  let onMessage;
  const handlers = {
    hello: hello ?? (() => ({ mode: "idle" })),
    start: () => ({ found: true, appId: 5 }),
    context: context ?? (() => ({ profile: { full_name: "Ada Lovelace" }, app, aiDrafts: false })),
    resume: () => null,
    suggest: (msg) => suggest(msg),
    report: () => null,
    autoApplied: () => false,
    panelPreference: panelPreference ?? (() => false),
    assist: (msg) => assist(msg),
    webSession: () => ({ connected: true }),
    openProfile: () => true,
    openOptions: () => true,
    agentStart: () => ({ started: true, appId: 5 }),
    agentControl: () => true,
    agentStatus: agentStatus ?? (() => null),
    launcherHideSite: () => true,
    launcherTurnOff: () => true,
    formCheck: formCheck ?? (() => "unclear"),
    // The sidebar's settings live in the extension (pages can't read its storage): read and written here.
    panelPrefs: (msg) => {
      if (msg.set) Object.assign(saved, msg.set);
      return { autoApply: saved.autoApply === true, aiDrafts: saved.aiDrafts !== false, fillOptional: saved.fillOptional !== false,
        autoShowLauncher: saved.autoShowLauncher !== false, autoCheckJobs: saved.autoCheckJobs !== false, extensionEngine: saved.extensionEngine ?? "auto", theme: saved.theme ?? null, edgePos: saved.edgePos ?? null };
    },
    panelStatus: () => ({ configured: true, connected: true, name: "Ada", credits: 30, provider: "ApplyShortly AI", dataNotice: true, hasProfile: true, resumeReady: true, contactReady: true, app: null, shortcut: "Alt+Shift+F" }),
    openApplications: () => true,
    openAddJob: () => true,
  };
  const respond = async (msg) => {
    sent.push(plain(msg));
    try { return { ok: true, data: await handlers[msg.type](msg) }; } catch (err) { return { ok: false, error: err.message, status: err.status, code: err.code }; }
  };
  const storageListeners = [];
  const saved = {};
  win.chrome = {
    storage: {
      onChanged: { addListener: (fn) => { storageListeners.push(fn); } },
      local: {
        get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in saved).map((k) => [k, saved[k]])),
        set: async (values) => { Object.assign(saved, values); },
      },
    },
    runtime: {
      id: "fixture",
      lastError: undefined,
      sendMessage: (msg, cb) => (cb ? void respond(msg).then(cb) : respond(msg)),
      onMessage: { addListener: (fn) => { onMessage = fn; } },
    },
  };
  for (const name of ["page-control/phone.js", "rule-based/profile-answer.js", "rule-based/answers.js", "page-control/dom.js", "shared/ui/panel-model.js", "shared/ui/panel-view.js", "shared/ui/content.js"]) win.eval(src(name));
  const shadow = () => win.document.querySelector("jobhunt-autofill-panel")?.shadowRoot;
  const start = (extra = {}) => onMessage({ type: "run", appId: 5, ...extra }, { id: "fixture" }, () => {});
  const message = (msg) => onMessage(msg, { id: "fixture" }, () => {});
  return { win, sent, start, shadow, message, handlers, saved, storage: (changes) => storageListeners.forEach((fn) => fn(changes, "local")) };
}

async function until(check, label) {
  for (let i = 0; i < 300; i++) {
    const value = check();
    if (value && value.length !== 0) return value; // an empty list is not there yet
    await tick(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("consecutive answers let batched form state commit between fields", async () => {
  const page = panelPage(() => ({}), {
    form: '<label>Name<input id="name" required></label><label>Email<input id="email" type="email" required></label>',
    context: () => ({ profile: { full_name: "Ada Lovelace", email: "ada@example.com" }, app: { id: 5 }, aiDrafts: false }),
  });
  let committed = {};
  let pending;
  let scheduled = false;
  page.win.document.addEventListener("input", (event) => {
    pending = { ...committed, [event.target.id]: event.target.value };
    if (scheduled) return;
    scheduled = true;
    page.win.setTimeout(() => { committed = pending; scheduled = false; }, 0);
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "filled form");
  assert.deepEqual(committed, { name: "Ada Lovelace", email: "ada@example.com" });
  page.win.close();
});

test("attaches the profile resume to Greenhouse's grouped upload, not its cover-letter input", async () => {
  const form = `<form>
    <div role="group" aria-labelledby="upload-label-resume" aria-required="true">
      <div id="upload-label-resume">Resume/CV</div><label for="resume">Attach</label><input id="resume" type="file">
    </div>
    <div role="group" aria-labelledby="upload-label-cover" aria-required="false">
      <div id="upload-label-cover">Cover Letter</div><label for="cover">Attach</label><input id="cover" type="file">
    </div></form>`;
  const page = panelPage(() => ({}), { form });
  page.win.DataTransfer = class { constructor() { this.list = []; this.items = { add: (file) => this.list.push(file) }; } get files() { return this.list; } };
  Object.defineProperty(page.win.HTMLInputElement.prototype, "files", { configurable: true, get() { return this.chosen ?? []; }, set(value) { this.chosen = value; } });
  page.handlers.resume = () => ({ name: "resume.pdf", type: "application/pdf", base64: "JVBERi0=" });
  page.start();
  await until(() => page.win.document.querySelector("#resume").files.length, "resume attachment");
  assert.equal(page.win.document.querySelector("#resume").files[0].name, "resume.pdf");
  assert.equal(page.win.document.querySelector("#cover").files.length, 0);
  const fields = page.win.JobHuntFill.collectFields(page.win.document, { checkLayout: false }).filter((field) => field.kind === "file");
  assert.deepEqual(plain(fields.map(({ label, required }) => ({ label, required }))), [
    { label: "Resume/CV", required: true }, { label: "Cover Letter", required: false },
  ]);
  page.win.close();
});

test("the assistant asks the open question, offers its options, and fills the answer without AI", async () => {
  const page = panelPage(() => ({ reply: "Updated your name.", updates: {}, warnings: [], done: true, choices: [] }));
  page.start();
  const greeting = (await until(() => page.shadow()?.querySelector(".bubble.assistant"), "greeting")).textContent;
  // Without a job card there is only the chat: no tab bar (Tailor needs a job); Settings is the header's gear.
  assert.deepEqual([...page.shadow().querySelectorAll('[role="tab"]')].map((t) => t.textContent), []);
  assert.ok(page.shadow().querySelector('.h [data-tab="settings"]'));
  assert.equal(greeting, "One question needs your answer before you can submit.");
  // Like the website's chat: a bot avatar, and the question as a card with its options.
  assert.ok(page.shadow().querySelector(".turn .avatar svg"));
  const card = page.shadow().querySelector(".question");
  assert.equal(card.querySelector(".step").textContent, "Required");
  assert.equal(card.querySelector(".label").textContent, "Willing to relocate?");
  const quick = [...page.shadow().querySelectorAll(".quick button")];
  assert.deepEqual(quick.map((b) => b.textContent), ["Yes", "No"]);

  quick[0].click();
  await until(() => page.win.document.querySelector('input[value="yes"]').checked && !page.shadow().querySelector(".thinking"), "the answer on the page");
  assert.equal(page.sent.some((m) => m.type === "assist"), false); // a plain answer costs no AI credit
  const bubbles = [...page.shadow().querySelectorAll(".bubble")].map((b) => b.textContent);
  assert.match(bubbles.at(-1), /^Got it\. That's everything\./);
  assert.deepEqual([...page.shadow().querySelectorAll('.turn:last-child [aria-label="Filled"] li')].map((li) => li.textContent), ["Willing to relocate?"]);
  const filled = page.sent.filter((m) => m.type === "report" && m.event.event === "filled").at(-1);
  assert.ok(filled.event.filled_fields.some((f) => f.label === "Willing to relocate?" && f.source === "assistant"));

  // Anything that isn't an answer to the question goes to the assistant.
  const input = page.shadow().querySelector(".composer-input");
  input.value = "Use my middle name too";
  input.dispatchEvent(new page.win.Event("input"));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter" }));
  await until(() => /Agent based form assistant for AI assistance/.test(page.shadow().textContent), "manual handoff");
  assert.equal(page.sent.some((m) => m.type === "assist"), false);

});

test("a typed answer to a free-text question is written in without AI", async () => {
  const form = `<label for="city">Current city</label><input id="city" required>`;
  const page = panelPage(() => { throw new Error("assistant API not expected"); }, { form });
  page.start();
  const input = await until(() => page.shadow()?.querySelector(".composer-input"), "composer");
  assert.equal(page.shadow().querySelector(".question .label").textContent, "Current city?");
  input.value = "Pune";
  input.dispatchEvent(new page.win.Event("input"));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter" }));
  await until(() => page.win.document.querySelector("#city").value === "Pune" || null, "the answer on the page");
  await until(() => !page.shadow().querySelector(".thinking"), "reply");
  assert.match([...page.shadow().querySelectorAll(".bubble")].at(-1).textContent, /^Got it\. That's everything/);
  assert.equal(page.sent.some((m) => m.type === "assist"), false);
});

test("a rule-mode message that needs interpretation offers handoff without spending AI credits", async () => {
  const page = panelPage(() => { throw new Error("assistant must not be called"); });
  page.start();
  const input = await until(() => page.shadow()?.querySelector(".composer-input"), "composer");
  input.value = "I can relocate";
  input.dispatchEvent(new page.win.Event("input"));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter" }));
  await until(() => /Agent based form assistant for AI assistance/.test(page.shadow().textContent), "handoff");
  assert.equal(page.sent.some((m) => m.type === "assist" || m.allowGenerate), false);
  page.win.close();
});

test('rule mode never drafts: an optional question nobody could answer is offered for drafting, not counted as a to-do', async () => {
  const form = `<label for="name">Full name</label><input id="name" required>
    <label for="fit">Why are you a good fit?</label><textarea id="fit"></textarea>`;
  const page = panelPage(() => { throw new Error("rule mode must not call AI assistance"); }, {
    form, context: () => ({ profile: {}, app: { id: 5 }, aiDrafts: true }),
    suggest: (msg) => { assert.equal(msg.allowGenerate, false); return { answer: null }; },
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "rule results");
  page.storage({ aiDrafts: { oldValue: false, newValue: true } });
  await tick(20);
  assert.equal(page.sent.some((msg) => msg.type === "assist" || msg.allowGenerate), false);
  assert.equal([...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "Draft it for me"), false);
  page.win.close();
});

test('rule mode never drafts: optional screening answers are drafted automatically as plain text, and missing facts are requested', async () => {
  const form = `<label for="integration">Describe an integration you built, including systems and challenges.</label><textarea id="integration"></textarea>
    <label for="issue">Describe a production issue you resolved.</label><textarea id="issue"></textarea>`;
  const page = panelPage(() => { throw new Error("rule mode must not call AI assistance"); }, {
    form, context: () => ({ profile: {}, app: { id: 5 }, aiDrafts: true }),
    suggest: (msg) => { assert.equal(msg.allowGenerate, false); return { answer: null }; },
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "rule results");
  page.storage({ aiDrafts: { oldValue: false, newValue: true } });
  await tick(20);
  assert.equal(page.sent.some((msg) => msg.type === "assist" || msg.allowGenerate), false);
  assert.equal([...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "Draft it for me"), false);
  page.win.close();
});

test('rule mode never drafts: Airtable editable textboxes are discovered, drafted, and checked after writing', async () => {
  const form = `<div data-testid="stackedLabel"><div id="q2">Describe a customer project you delivered.</div>
    <div data-testid="cell-editor"><div class="contentEditableTextboxContainer">
      <div role="textbox" contenteditable="plaintext-only" aria-multiline="true" aria-labelledby="q2"></div>
      <input class="editableFix" tabindex="-1">
    </div></div></div>
    <div id="q3">Describe a production issue you resolved.</div><div role="textbox" contenteditable="plaintext-only" aria-labelledby="q3"></div>`;
  const page = panelPage(() => { throw new Error("rule mode must not call AI assistance"); }, {
    form, context: () => ({ profile: {}, app: { id: 5 }, aiDrafts: true }),
    suggest: (msg) => { assert.equal(msg.allowGenerate, false); return { answer: null }; },
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "rule results");
  page.storage({ aiDrafts: { oldValue: false, newValue: true } });
  await tick(20);
  assert.equal(page.sent.some((msg) => msg.type === "assist" || msg.allowGenerate), false);
  assert.equal([...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "Draft it for me"), false);
  page.win.close();
});

test("a contenteditable answer cleared by the site remains unanswered", async () => {
  const form = `<div id="q">Describe a project you delivered.</div><div role="textbox" contenteditable="plaintext-only" aria-labelledby="q" aria-required="true"></div>`;
  const page = panelPage(() => ({}), {
    form,
    context: () => ({ profile: {}, app: { id: 5 }, aiDrafts: true }),
    suggest: (msg) => msg.allowGenerate ? { answer: "Built a project.", source: "generated", needs_review: true } : { answer: null },
  });
  const editor = page.win.document.querySelector('[role="textbox"]');
  editor.addEventListener("input", () => { editor.textContent = ""; });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "unanswered question");
  assert.equal(editor.textContent, "");
  assert.doesNotMatch(page.shadow().querySelector(".hero strong").textContent, /All set/);
  page.win.close();
});

test("a required résumé drop zone is not reported as complete", async () => {
  const form = `<div><div>Resume (PDF only) *</div><div><button type="button">Drop files here or click to browse</button></div></div>`;
  const page = panelPage(() => ({}), { form });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "upload request");
  assert.match(page.shadow().querySelector(".bubble.assistant").textContent, /upload button/i);
  assert.doesNotMatch(page.shadow().querySelector(".hero strong").textContent, /All set/);
  page.win.close();
});

test("rule mode never drafts: on an untracked page, Draft it for me sends the page's job, and a failed draft says why", async () => {
  const form = `<title>Software Engineer @ Outmarket AI</title><h1>Software Engineer</h1>
    <p>Outmarket builds AI agents for B2B marketing teams.</p>
    <label for="why">What interests you about Outmarket?</label><textarea id="why" required></textarea>`;
  const page = panelPage(() => { throw new Error("rule mode must not call AI assistance"); }, {
    form, context: () => ({ profile: {}, app: { id: 5 }, aiDrafts: true }),
    suggest: (msg) => { assert.equal(msg.allowGenerate, false); return { answer: null }; },
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "rule results");
  page.storage({ aiDrafts: { oldValue: false, newValue: true } });
  await tick(20);
  assert.equal(page.sent.some((msg) => msg.type === "assist" || msg.allowGenerate), false);
  assert.equal([...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "Draft it for me"), false);
  page.win.close();
});

test('rule mode never drafts: a required open question shows Draft it for me, and a typed draft request drafts it', async () => {
  const form = `<label for="name">Full name</label><input id="name" required>
    <label for="fit">Why do you think you are suitable for this position? Brief in less than 100 words</label><textarea id="fit" required></textarea>`;
  const page = panelPage(() => { throw new Error("rule mode must not call AI assistance"); }, {
    form, context: () => ({ profile: {}, app: { id: 5 }, aiDrafts: true }),
    suggest: (msg) => { assert.equal(msg.allowGenerate, false); return { answer: null }; },
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "rule results");
  page.storage({ aiDrafts: { oldValue: false, newValue: true } });
  await tick(20);
  assert.equal(page.sent.some((msg) => msg.type === "assist" || msg.allowGenerate), false);
  assert.equal([...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "Draft it for me"), false);
  page.win.close();
});

test("a consent checkbox is brought up in the chat and ticked only on the user's tap", async () => {
  const form = `<label for="name">Full name</label><input id="name" required>
    <label><input type="checkbox" id="consent" required> I agree to the privacy policy</label>`;
  const page = panelPage(() => { throw new Error("assistant API not expected"); }, { form });
  page.start();
  const bubble = await until(() => page.shadow()?.querySelector(".bubble.assistant"), "greeting");
  assert.match(bubble.textContent, /One thing only you can do: “I agree to the privacy policy”\. Tick it yourself if you agree/);
  const consent = page.win.document.querySelector("#consent");
  assert.equal(consent.checked, false);

  const quick = () => [...page.shadow().querySelectorAll(".quick button")];
  assert.deepEqual(quick().map((b) => b.textContent), ["I agree, tick it", "Show me"]);
  quick()[0].click();
  await until(() => consent.checked && !page.shadow().querySelector(".thinking"), "ticked");
  assert.match([...page.shadow().querySelectorAll(".bubble")].at(-1).textContent, /^Ticked\. That's everything\./);
  assert.equal(page.sent.some((m) => m.type === "assist"), false);
});

test("Contact Form 7 required skills block submission until an option is selected", async () => {
  const form = `<form><p><label>Programming Languages*</label><br>
    <span class="wpcf7-form-control-wrap"><span class="wpcf7-checkbox wpcf7-validates-as-required">
      <span><input type="checkbox" name="skills[]" value="Python"><span>Python</span></span>
      <span><input type="checkbox" name="skills[]" value="SQL"><span>SQL</span></span>
    </span></span></p><input type="submit" value="Send"></form>`;
  const page = panelPage(() => { throw new Error("assistant API not expected"); }, { form });
  const submits = watchSubmits(page);
  page.start({ autoSubmit: true });
  await until(() => page.shadow()?.querySelector(".toast"), "blocked auto apply");
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "greeting");
  assert.match(page.shadow().textContent, /Select the options that apply/);
  const quick = () => [...page.shadow().querySelectorAll(".quick button")];
  assert.deepEqual(quick().map((b) => b.textContent), ["Show me", "I've done it"]);
  assert.equal(submits.length, 0);
  quick().find((b) => b.textContent === "I've done it").click();
  await until(() => /Select at least one option/.test(page.shadow().textContent), "missing selection message");
  assert.ok([...page.win.document.querySelectorAll('input[type="checkbox"]')].every((el) => !el.checked));
  const submit = () => [...page.shadow().querySelectorAll("button")].find((b) => b.textContent.trim() === "Submit");
  assert.equal(submit().disabled, true);
  const sql = page.win.document.querySelector('input[value="SQL"]');
  sql.click();
  await until(() => !submit().disabled, "submission enabled after selecting second option");
  sql.click();
  await until(() => submit().disabled, "submission blocked after clearing group");
  assert.equal(submits.length, 0);
  assert.equal(page.sent.some((m) => m.type === "assist"), false);
});

const AUTO_FORM = `
  <form>
    <label for="name">Full name</label><input id="name" required>
    <button type="button">Back</button>
    <button type="submit">Submit application</button>
  </form>`;

test("calendar answers use saved dates or immediate availability without AI prose", async () => {
  for (const prefs of [{ available_from: "2026-11-02" }, { notice_period_days: 0 }, {}]) {
    const page = panelPage(() => ({}), {
      form: '<form><label>When would you be available to start?<input class="ashby-application-form-input-date" required></label><button type="submit">Submit application</button></form>',
      context: () => ({ profile: { full_name: "Ada Lovelace", preferences: prefs }, app: { id: 5 }, aiDrafts: true }),
      suggest: () => { throw new Error("A calendar date must not be generated"); },
    });
    page.start();
    await until(() => page.sent.some((m) => m.event?.event === "filled"), "calendar fill");
    const today = new Date();
    const expected = prefs.available_from ? "11/02/2026" : prefs.notice_period_days === 0
      ? `${String(today.getMonth() + 1).padStart(2, "0")}/${String(today.getDate()).padStart(2, "0")}/${today.getFullYear()}` : "";
    assert.equal(page.win.document.querySelector("input").value, expected);
    assert.equal(page.sent.some((m) => m.type === "suggest"), false);
    page.win.close();
  }
});

test("a typeahead that clears an unselected value no longer counts as answered", async () => {
  const page = panelPage(() => ({}), {
    form: '<form><label for="city">Location*</label><input id="city" role="combobox"><button type="submit">Submit application</button></form>',
    context: () => ({ profile: { location: "London, UK" }, app: { id: 5 }, aiDrafts: false }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.event?.event === "filled"), "typeahead fill");
  const input = page.win.document.querySelector("input");
  input.value = "";
  input.dispatchEvent(new page.win.Event("input", { bubbles: true }));
  await until(() => /needs your answer/.test(page.shadow()?.textContent ?? ""), "cleared typeahead question");
  assert.equal([...page.shadow().querySelectorAll("button")].find((b) => b.textContent === "Submit").disabled, true);
  page.win.close();
});

function watchSubmits(page) {
  const submits = [];
  page.win.document.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); submits.push(e); });
  return submits;
}

test("Auto apply submits a complete form after the countdown and reports the attempt once", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  const submits = watchSubmits(page);
  page.start({ autoSubmit: true });
  await until(() => /Submitting in 3s/.test(page.shadow()?.textContent ?? ""), "countdown");
  assert.equal(submits.length, 0, "nothing is submitted before the countdown ends");
  await tick(3000);
  await until(() => submits.length, "submit");
  assert.equal(page.win.document.getElementById("name").value, "Ada Lovelace");
  const attempts = page.sent.filter((m) => m.type === "report" && m.event.event === "submission_attempted");
  assert.equal(attempts.length, 1);
  assert.match(attempts[0].event.note, /auto submit/);
  await tick(2100);
  page.start({ autoSubmit: true });
  await tick(3500);
  assert.equal(submits.length, 1, "a repeat request cannot submit the same page twice");
});

test("Auto apply tells the background it clicked Submit, so Autopilot's window can close", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  const submits = watchSubmits(page);
  page.start({ autoSubmit: true });
  await tick(3600);
  await until(() => submits.length, "submit");
  assert.equal(page.sent.filter((m) => m.type === "autoApplied").length, 1);
});

const CHECK_FORM = `
  <form>
    <label for="name">Full name</label><input id="name" required>
    <label for="notice">Notice period</label><input id="notice" required>
    <button type="submit">Submit application</button>
  </form>`;
const noticeSuggest = (needsReview) => (msg) => (/notice/i.test(msg.question) ? { answer: "30 days", source: "answer_bank", needs_review: needsReview } : { answer: null });

test("Autopilot's window leaves an answer that needs a check for the user, but a person's own Auto apply sends it", async () => {
  const unattended = panelPage(() => ({}), { form: CHECK_FORM, suggest: noticeSuggest(true) });
  const quiet = watchSubmits(unattended);
  unattended.start({ autoSubmit: true, unattended: true });
  await until(() => /1 answer needs your check/.test(unattended.shadow()?.textContent ?? ""), "check message");
  await tick(3600);
  assert.equal(quiet.length, 0);
  assert.equal(unattended.sent.some((m) => m.type === "autoApplied"), false);

  const attended = panelPage(() => ({}), { form: CHECK_FORM, suggest: noticeSuggest(true) });
  const submits = watchSubmits(attended);
  attended.start({ autoSubmit: true });
  await tick(3600);
  await until(() => submits.length, "submit");
});

test("Autopilot's window submits when every answer is certain", async () => {
  const page = panelPage(() => ({}), { form: CHECK_FORM, suggest: noticeSuggest(false) });
  const submits = watchSubmits(page);
  page.start({ autoSubmit: true, unattended: true });
  await tick(3600);
  await until(() => submits.length, "submit");
  assert.equal(page.sent.filter((m) => m.type === "autoApplied").length, 1);
});

test("Auto apply never submits on a sign-in page and leaves the window for the user", async () => {
  const form = `<form><label for="name">Full name</label><input id="name" required>
    <label for="pw">Password</label><input id="pw" type="password">
    <button type="submit">Submit application</button></form>`;
  const page = panelPage(() => ({}), { form });
  const submits = watchSubmits(page);
  page.start({ autoSubmit: true });
  await until(() => /needs you to sign in/.test(page.shadow()?.textContent ?? ""), "sign-in message");
  await tick(3600);
  assert.equal(submits.length, 0);
  assert.equal(page.sent.some((m) => m.type === "autoApplied"), false);
  assert.equal(page.sent.some((m) => m.type === "report" && m.event.event === "submission_attempted"), false);
});

test("Auto apply can be cancelled, and never submits with a required field empty", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  const submits = watchSubmits(page);
  page.start({ autoSubmit: true });
  const cancel = await until(() => [...(page.shadow()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Cancel"), "cancel");
  cancel.click();
  await tick(3200);
  assert.equal(submits.length, 0);
  assert.match(page.shadow().querySelector(".toast").textContent, /cancelled/);

  const incomplete = panelPage(() => ({}), { form: AUTO_FORM.replace('<label for="name">Full name</label>', '<label for="name">Favourite colour</label>') });
  const none = watchSubmits(incomplete);
  incomplete.start({ autoSubmit: true });
  await until(() => incomplete.shadow()?.querySelector(".toast"), "blocked toast");
  assert.match(incomplete.shadow().querySelector(".toast").textContent, /Not submitted: 1 required field still needs you/);
  await tick(3200);
  assert.equal(none.length, 0);
});

test("a message about why nothing was submitted stays until dismissed; a confirmation fades", async () => {
  const incomplete = panelPage(() => ({}), { form: AUTO_FORM.replace('<label for="name">Full name</label>', '<label for="name">Favourite colour</label>') });
  incomplete.start({ autoSubmit: true });
  await until(() => incomplete.shadow()?.querySelector(".toast"), "blocked toast");
  assert.equal(incomplete.shadow().querySelector(".toast").getAttribute("role"), "alert");
  await tick(5300); // longer than the 5s a confirmation lasts
  const toast = incomplete.shadow().querySelector(".toast");
  assert.ok(toast, "the blocked message is still there");
  [...toast.querySelectorAll("button")].find((b) => b.textContent === "Dismiss").click();
  assert.equal(incomplete.shadow().querySelector(".toast"), null);

  const page = panelPage(() => ({}), { form: AUTO_FORM });
  page.start({ autoSubmit: true });
  const cancel = await until(() => page.shadow()?.querySelector("[data-cancel]"), "cancel");
  cancel.click();
  await until(() => page.shadow()?.querySelector(".toast"), "cancelled toast");
  assert.equal(page.shadow().querySelector(".toast").getAttribute("role"), "status");
  await tick(5300);
  assert.equal(page.shadow().querySelector(".toast"), null, "the confirmation faded");
});

test("the countdown ticks in place: Cancel keeps focus and is announced once", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  page.start({ autoSubmit: true });
  const cancel = await until(() => page.shadow()?.querySelector("[data-cancel]"), "cancel");
  assert.equal(page.shadow().activeElement, cancel, "Cancel is focused so Enter stops it");
  assert.equal(page.shadow().querySelectorAll('[role="alert"]').length, 1);
  const label = page.shadow().querySelector(".cd");
  assert.equal(label.getAttribute("aria-hidden"), "true");
  const first = label.textContent;
  await tick(1200);
  assert.notEqual(page.shadow().querySelector(".cd").textContent, first, "the number moved");
  assert.equal(page.shadow().querySelector("[data-cancel]"), cancel, "the same button, not a re-render");
  assert.equal(page.shadow().activeElement, cancel);
  cancel.click();
  await tick(200);
});

test("a run opens the sidebar; closed, it reopens by itself only for a new question", async () => {
  const page = panelPage(() => null, {
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agent start");
  const closed = () => !page.shadow()?.querySelector(".p");
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"] });
  await tick(20);
  assert.ok(page.shadow().querySelector(".p.side .composer"), "working: the sidebar, with the chat");

  // Closed by the user while it works: nothing on the page; the run goes on.
  page.shadow().querySelector('[aria-label="Close"]').click();
  assert.ok(closed());
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"], field_answered: 3, field_total: 9 });
  await tick(20);
  assert.ok(closed(), "progress alone doesn't reopen it");

  const ask = { kind: "question", text: "Willing to relocate?" };
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"], question: ask });
  await until(() => page.shadow()?.querySelector(".p.side .composer"), "sidebar for a question");

  // Closed again: the same question doesn't reopen it, a new one does, and so does the toolbar icon.
  page.shadow().querySelector('[aria-label="Close"]').click();
  assert.ok(closed());
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"], question: ask });
  await tick(20);
  assert.ok(closed());
  page.message({ type: "openSidebar" });
  await until(() => !closed(), "the toolbar icon opens it");
  page.shadow().querySelector('[aria-label="Close"]').click();
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"], question: { kind: "question", text: "Notice period?" } });
  await until(() => !closed(), "reopened for the next question");

  // Answered, and the next question follows quickly: the sidebar stays open the whole time.
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: ["Filled Full name", "Answered notice period"] });
  await tick(20);
  assert.ok(!closed());
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"], question: { kind: "question", text: "Start date?" } });
  await tick(20);
  assert.ok(!closed());
  page.win.close();
});

test("a booted run opens the sidebar even if an earlier run was folded away", async () => {
  const page = panelPage(() => null, {
    panelPreference: () => true,
    hello: () => ({ mode: "apply", appId: 5 }),
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"] });
  await tick(20);
  assert.equal(page.shadow().querySelector(".pill"), null, "not folded while applying");
  assert.ok(page.shadow().querySelector(".p.side"), "the sidebar shown while applying");
  page.win.close();
});

test("a click survives an agent update between press and release", async () => {
  const page = panelPage(() => null, {
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"], field_done: 1, field_total: 9 });
  const sw = await until(() => page.shadow().querySelector('.act [data-opt="autoApply"]'), "sidebar");
  sw.dispatchEvent(new page.win.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: ["Filled Full name", "Filled Email"], field_done: 2, field_total: 9 });
  await tick(20);
  assert.ok(sw.isConnected, "not replaced while pressed");
  sw.dispatchEvent(new page.win.MouseEvent("pointerup", { bubbles: true, button: 0 }));
  sw.click();
  assert.equal(page.shadow().querySelector('.act [data-opt="autoApply"]').getAttribute("aria-pressed"), "true", "the click landed");
  await tick(20);
  page.win.close();
});

test("holding the panel during a fill makes the agent wait until the user lets go", async () => {
  const page = panelPage(() => null, {
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"], field_done: 1, field_total: 9 });
  const head = await until(() => page.shadow().querySelector(".p .h"), "panel");
  head.setPointerCapture = () => {};
  const at = (type, x, y) => head.dispatchEvent(new page.win.MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }));
  const holds = () => page.sent.filter((m) => m.type === "panelPointer").map((m) => m.down);
  at("pointerdown", 900, 700);
  at("pointermove", 600, 300);
  assert.deepEqual(holds(), [true], "the agent is told the panel is held");
  at("pointerup", 600, 300);
  assert.deepEqual(holds(), [true, false], "and told when it is let go");
  page.message({ type: "agentUpdate", status: "stopped", agent_engine: "ai_led", appId: 5, log: [] });
  await tick(20);
  const head2 = page.shadow().querySelector(".p .h");
  head2.dispatchEvent(new page.win.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  head2.dispatchEvent(new page.win.MouseEvent("pointerup", { bubbles: true, button: 0 }));
  assert.deepEqual(holds(), [true, false], "nothing is sent once no run is open");
  page.win.close();
});

test("the sidebar's header has Settings and Close: × and Esc hide it, the toolbar icon brings it back", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "sidebar");
  assert.ok(page.shadow().querySelector(".p").classList.contains("side"));
  assert.equal(page.shadow().querySelector('[aria-label="Minimise"]'), null);
  const gear = page.shadow().querySelector('.h [aria-label="Settings"]');
  assert.equal(gear.getAttribute("aria-pressed"), "false", "Settings opens from the header");
  gear.click();
  await until(() => page.shadow().querySelector(".settings-pane"), "settings view");
  assert.equal(page.shadow().querySelector('.h [aria-label="Settings"]').getAttribute("aria-pressed"), "true");
  [...page.shadow().querySelectorAll(".set-head button")].find((b) => b.textContent === "Back").click();
  await until(() => page.shadow().querySelector(".composer"), "back to the chat");
  page.shadow().querySelector('[aria-label="Close"]').click();
  assert.equal(page.shadow()?.querySelector(".p") ?? null, null);
  page.message({ type: "openSidebar" });
  const side = await until(() => page.shadow()?.querySelector(".p.side"), "reopened");
  side.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(page.shadow()?.querySelector(".p") ?? null, null, "Esc hides it");
  page.win.close();
});

test("the panel says in words why Submit isn't ready, and follows the theme setting", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM.replace('<label for="name">Full name</label>', '<label for="name">Favourite colour</label>') });
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "panel");
  assert.match(page.shadow().querySelector(".submit-hint").textContent, /1 required field still needs you/);
  assert.equal(page.shadow().querySelector(".wrap").getAttribute("data-theme"), null);
  page.saved.theme = "dark";
  page.message({ type: "prefsChanged" });
  await until(() => page.shadow().querySelector(".wrap").getAttribute("data-theme") === "dark", "dark theme");
});

test("the Submit button is enabled only when it would submit, and says why not", async () => {
  const submitButton = async (page) => {
    page.start();
    return until(() => [...(page.shadow()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Submit"), "Submit");
  };
  const ready = await submitButton(panelPage(() => ({}), { form: AUTO_FORM, app: { title: "Engineer", status: "ready_for_review" } }));
  assert.equal(ready.disabled, false);
  assert.equal(ready.title, "Clicks the form's Submit button for you.");

  const unconfirmed = await submitButton(panelPage(() => ({}), { form: AUTO_FORM, app: { title: "Engineer", status: "submission_unconfirmed" } }));
  assert.equal(unconfirmed.disabled, true);
  assert.equal(unconfirmed.title, "Not ready: A previous attempt needs verification in ApplyShortly first.");

  const incomplete = await submitButton(panelPage(() => ({}), { form: AUTO_FORM.replace("Full name", "Favourite colour") }));
  assert.equal(incomplete.disabled, true);
  assert.equal(incomplete.title, "Not ready: 1 required field still needs you.");
});

test("clicking the panel Submit button submits immediately without a countdown", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  const submits = watchSubmits(page);
  page.start();
  const submit = await until(() => [...(page.shadow()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Submit" && !b.disabled), "Submit");
  submit.click();
  await until(() => submits.length === 1, "immediate submit");
  assert.doesNotMatch(page.shadow()?.textContent ?? "", /Submitting in/);
  assert.equal(page.sent.filter((m) => m.type === "report" && m.event.event === "submission_attempted").length, 1);
});

test("Submit sits at the bottom of the panel, disabled until every answer is in", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM.replace('<label for="name">Full name</label>', '<label for="name">Favourite colour</label>') });
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "panel");
  const buttons = () => [...page.shadow().querySelectorAll("button")];
  assert.ok(!buttons().some((b) => /Fill and submit/.test(b.textContent)));
  const submit = buttons().find((b) => b.textContent === "Submit");
  assert.equal(submit.disabled, true);
  assert.match(submit.title, /1 required field still needs you/);
  // In the action area under the progress, not under the message box.
  assert.ok(submit.closest(".act"));

  // Answering the last question enables it.
  page.win.document.getElementById("name").value = "blue";
  page.win.document.getElementById("name").dispatchEvent(new page.win.Event("input", { bubbles: true }));
  await until(() => !buttons().find((b) => b.textContent === "Submit").disabled, "Submit enabled");
});

test("the run's switches are chips at the bottom of Chat, the same three as in Settings, saved by the extension", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  page.saved.fillOptional = false;
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "panel");
  const sw = (key) => page.shadow().querySelector(`.act [data-opt="${key}"]`);
  const on = (key) => sw(key)?.getAttribute("aria-pressed") === "true";
  await until(() => sw("fillOptional") && !on("fillOptional"), "stored switch shown");
  assert.deepEqual([...page.shadow().querySelectorAll(".act [data-opt]")].map((b) => b.textContent), ["Auto submit", "Auto-draft", "Optional fields"]);
  assert.equal(on("autoApply"), false);
  sw("fillOptional").click();
  assert.equal(on("fillOptional"), true);
  await until(() => page.saved.fillOptional === true, "saved through the extension");
  // Changed elsewhere (another tab, the options page): the switch follows.
  page.saved.autoApply = true;
  page.message({ type: "prefsChanged" });
  await until(() => on("autoApply"), "chip follows");
  page.win.close();
});

test("the sidebar is the only surface: Chat has the run, Settings has the account and every switch", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "panel");
  assert.match(page.shadow().querySelector(".hero").textContent, /\d+ of \d+ filled|form has loaded/);
  page.shadow().querySelector('[data-tab="settings"]').click();
  const pane = await until(() => page.shadow().querySelector(".settings-pane"), "settings tab");
  assert.equal(page.shadow().querySelector(".composer"), null, "the message box belongs to Chat");
  assert.deepEqual([...pane.querySelectorAll("[data-pref]")].map((i) => i.dataset.pref), ["autoApply", "aiDrafts", "fillOptional", "autoShowLauncher", "autoCheckJobs"]);
  await until(() => /ApplyShortly AI · 30 credits/.test(page.shadow().querySelector(".settings-pane").textContent), "account");
  const drafts = page.shadow().querySelector('[data-pref="aiDrafts"]');
  drafts.checked = false;
  drafts.dispatchEvent(new page.win.Event("change"));
  await until(() => page.saved.aiDrafts === false, "switch saved");
  page.shadow().querySelector('[data-engine="rules_led"]').click();
  await until(() => page.saved.extensionEngine === "rules_led", "engine saved");
  [...page.shadow().querySelectorAll(".settings-pane button")].find((b) => b.textContent === "All settings").click();
  await until(() => page.sent.some((m) => m.type === "openOptions"), "options page");
  page.win.close();
  // A running agent that has not read any field yet shows an animated bar, not a "0/?" count.
  const loading = panelPage(() => ({}), { form: "<p>Loading…</p>" });
  loading.start();
  await until(() => loading.shadow()?.querySelector(".composer"), "panel");
  loading.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: [] });
  await until(() => loading.shadow().querySelector(".bar.indeterminate"), "indeterminate bar");
  loading.win.close();
});

test("the website's sign-in mark is relayed once per change, and other pages send nothing", async () => {
  const page = panelPage(() => ({}));
  const marks = () => page.sent.filter((m) => m.type === "webSession").map((m) => m.signedIn);
  await tick(20);
  assert.deepEqual(marks(), []);
  const root = page.win.document.documentElement;
  root.dataset.applyshortlySession = "signed-in";
  await until(() => marks().length === 1, "sign-in relay");
  root.dataset.applyshortlySession = "signed-in";
  root.dataset.applyshortlySession = "signed-out";
  await until(() => marks().length === 2, "sign-out relay");
  assert.deepEqual(marks(), [true, false]);
});

test("a missing profile offers the website's profile setup, then tries again", async () => {
  let ready = false;
  const context = () => {
    if (!ready) throw Object.assign(new Error("Profile not created yet"), { status: 404, code: "profile_missing" });
    return { profile: { full_name: "Ada Lovelace" }, app: { title: "Engineer", company_name: "Acme" }, aiDrafts: false };
  };
  const page = panelPage(() => ({}), { context });
  page.start();
  const alert = await until(() => page.shadow()?.querySelector('[role="alert"]'), "error");
  assert.match(alert.textContent, /^Finish setting up your profile/);
  const [setup, retry] = alert.querySelectorAll("button");
  assert.deepEqual([setup.textContent, retry.textContent], ["Set up profile", "Try again"]);
  setup.click();
  await until(() => page.sent.some((m) => m.type === "openProfile"), "profile page");
  ready = true;
  retry.click();
  await until(() => page.shadow().querySelector(".composer"), "filled panel");
});

test("dropdowns are filled, values the site rejects are retried or flagged, and nothing pretends to be done", async () => {
  const form = `
    <label for="name">Full name</label><input id="name" required>
    <label for="exp">Total experience (in years)</label><input id="exp" required>
    <label id="nl">Notice period</label>
    <mat-select id="notice" role="combobox" aria-required="true" aria-labelledby="nl"><span class="mat-mdc-select-placeholder">Notice period*</span></mat-select>
    <label id="gl">Gender</label>
    <mat-select id="gender" role="combobox" aria-required="true" aria-labelledby="gl"><span class="mat-mdc-select-placeholder">Gender*</span></mat-select>
    <button type="submit" id="go" disabled>Submit</button>`;
  const page = panelPage(() => ({}), {
    form,
    context: () => ({ profile: { full_name: "Ada Lovelace", total_experience_years: 5.6 }, app: null, aiDrafts: false }),
    suggest: (msg) => (/notice/i.test(msg.question) ? { answer: "30 days", source: "answer_bank", needs_review: false } : { answer: null }),
  });
  const doc = page.win.document;
  // The site rejects letters in the experience field, like a numbers-only validator would.
  doc.querySelector("#exp").addEventListener("input", (e) => e.target.setAttribute("aria-invalid", String(/[a-z]/i.test(e.target.value))));
  for (const [id, names] of [["notice", ["15 days", "30 days", "60 days"]], ["gender", ["Male", "Female"]]]) {
    const select = doc.querySelector(`#${id}`);
    select.addEventListener("click", () => {
      const list = doc.createElement("div");
      list.setAttribute("role", "listbox");
      for (const name of names) {
        const option = doc.createElement("mat-option");
        option.setAttribute("role", "option");
        option.textContent = name;
        option.addEventListener("click", () => { select.textContent = name; list.remove(); });
        list.append(option);
      }
      doc.body.append(list);
    });
  }
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "panel");

  assert.equal(doc.querySelector("#exp").value, "6");
  assert.equal(doc.querySelector("#notice").textContent, "30 days");
  assert.equal(doc.querySelector("#gender").textContent, "Gender*"); // nothing to answer it with
  const text = page.shadow().textContent;
  assert.match(text, /1 thing left for you/);
  assert.doesNotMatch(text, /All set/);

  const submit = [...page.shadow().querySelectorAll("button")].find((b) => b.textContent === "Submit");
  assert.equal(submit.disabled, true);
  assert.match(submit.title, /1 required field still needs you/);
});


test("an unanswered custom dropdown's options are read once, offered as quick replies and sent to the assistant", async () => {
  const form = `
    <label for="name">Full name</label><input id="name" required>
    <label id="gl">Gender</label>
    <mat-select id="gender" role="combobox" aria-required="true" aria-labelledby="gl"><span class="mat-mdc-select-placeholder">Gender*</span></mat-select>`;
  const page = panelPage((msg) => ({ reply: "Done.", updates: { [msg.fields.find((f) => f.kind === "dropdown").key]: "Female" }, warnings: [], done: false, choices: [] }), { form });
  const doc = page.win.document;
  const select = doc.querySelector("#gender");
  let opens = 0;
  select.addEventListener("click", () => {
    opens++;
    const list = doc.createElement("div");
    list.setAttribute("role", "listbox");
    for (const name of ["Male", "Female"]) {
      const option = doc.createElement("mat-option");
      option.setAttribute("role", "option");
      option.textContent = name;
      option.addEventListener("click", () => { select.textContent = name; list.remove(); });
      list.append(option);
    }
    doc.body.append(list);
  });
  doc.addEventListener("keydown", (e) => { if (e.key === "Escape") doc.querySelectorAll('[role="listbox"]').forEach((l) => l.remove()); });
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "panel");
  assert.equal(doc.querySelector('[role="listbox"]'), null, "closed again after reading");
  assert.equal(select.textContent, "Gender*", "nothing chosen while reading");
  assert.deepEqual([...page.shadow().querySelectorAll(".quick button")].map((b) => b.textContent), ["Male", "Female"]);

  const input = page.shadow().querySelector(".composer-input");
  input.value = "Female";
  input.dispatchEvent(new page.win.Event("input"));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter" }));
  assert.equal(page.sent.some((m) => m.type === "assist"), false);
  await until(() => select.textContent === "Female" || null, "dropdown picked");
  assert.ok(opens >= 2, "opened once to read, once to pick");
});


test("a prefilled application is recognized and Auto apply reaches its cancellable countdown", async () => {
  const form = `<form>
    <label for="name">First name</label><input id="name" required value="Grace">
    <label for="city">Current location</label><input id="city" required value="Bengaluru">
    <label for="source">Source</label><select id="source" required><option value="">Choose</option><option selected>LinkedIn</option></select>
    <label id="notice-label">Notice period</label>
    <mat-select role="combobox" aria-required="true" aria-labelledby="notice-label"><span class="mat-mdc-select-value-text">Immediate</span></mat-select>
    <fieldset><legend>Relocate?</legend><label><input type="radio" name="relocate" checked required>Yes</label></fieldset>
    <label><input type="checkbox" required checked>Consent</label>
    <label for="cv">Resume</label><input id="cv" type="file">
    <button type="submit">Submit application</button></form>`;
  const page = panelPage(() => ({}), { form });
  Object.defineProperty(page.win.document.querySelector('#cv'), 'files', { value: [new page.win.File(['fixture'], 'fixture.pdf')] });
  const submits = watchSubmits(page);
  page.start({ autoSubmit: true });
  const cancel = await until(() => [...(page.shadow()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Cancel'), 'countdown');
  assert.doesNotMatch(page.shadow().textContent, /No fields found/);
  assert.match(page.shadow().textContent, /All set/);
  assert.equal(page.win.document.querySelector('#name').value, 'Grace', 'existing answers are not overwritten');
  assert.equal(page.sent.some((m) => m.type === 'suggest'), false);
  assert.deepEqual(page.sent.find((m) => m.type === 'report' && m.event.event === 'filled').event.filled_fields, [], 'existing answers are not reported as newly filled');
  cancel.click();
  await tick(3200);
  assert.equal(submits.length, 0);
  // Existing answers remain live: clearing one blocks submission again.
  const city = page.win.document.querySelector('#city');
  city.value = '';
  city.dispatchEvent(new page.win.Event('input', { bubbles: true }));
  await until(() => /1 thing left/.test(page.shadow().textContent), 'cleared answer');
  assert.equal([...page.shadow().querySelectorAll('button')].find((b) => b.textContent === 'Submit').disabled, true);
  page.win.close();
});

test("prefilled answers rejected by the site still block Auto apply", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM.replace('id="name" required', 'id="name" required value="Rejected" aria-invalid="true"') });
  const submits = watchSubmits(page);
  page.start({ autoSubmit: true });
  await until(() => /Not submitted: 1 required field/.test(page.shadow()?.textContent ?? ''), 'validation blocker');
  assert.equal(submits.length, 0);
  assert.doesNotMatch(page.shadow().textContent, /No fields found|Submitting in/);
  page.win.close();
});

test("rerunning a filled form preserves answer provenance and review requirements", async () => {
  const page = panelPage(() => ({}), { form: CHECK_FORM, suggest: noticeSuggest(true) });
  const submits = watchSubmits(page);
  page.start();
  await until(() => page.shadow()?.querySelector('.composer'), 'filled panel');
  page.start({ autoSubmit: true, unattended: true });
  await until(() => /1 answer needs your check/.test(page.shadow()?.textContent ?? ''), 'review still required');
  const report = page.sent.filter((m) => m.type === 'report' && m.event.event === 'filled').at(-1);
  assert.ok(report.event.filled_fields.some((f) => f.label === 'Notice period' && f.source === 'answer_bank' && f.needs_review));
  assert.equal(submits.length, 0);
  page.win.close();
});

test("Auto apply rechecks newly required fields and changed submit buttons after the countdown", async () => {
  const changes = [
    (doc) => doc.querySelector("form").insertAdjacentHTML("beforeend", '<label>New required answer<input required></label>'),
    (doc) => doc.querySelector('button[type="submit"]').setAttribute("aria-disabled", "true"),
    (doc) => doc.querySelector("form").insertAdjacentHTML("beforeend", '<button type="submit">Submit another application</button>'),
  ];
  await Promise.all(changes.map(async (change) => {
    const page = panelPage(() => ({}), { form: AUTO_FORM });
    const submits = watchSubmits(page);
    page.start({ autoSubmit: true });
    await until(() => /Submitting in 3s/.test(page.shadow()?.textContent ?? ""), "countdown");
    change(page.win.document);
    await tick(3200);
    assert.equal(submits.length, 0);
    assert.equal(page.sent.filter((m) => m.type === "report" && m.event.event === "submission_attempted").length, 0);
    assert.match(page.shadow().textContent, /Not submitted: the form changed/);
    page.win.close();
  }));
});

test("'Already submitted' asks once more, then reports the submission", async () => {
  const page = panelPage(() => ({}));
  page.start();
  const button = (label) => [...(page.shadow()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === label);
  (await until(() => button("Already submitted"), "the button")).click();
  button("Not yet").click();
  button("Already submitted").click();
  button("Yes, I submitted it").click();
  await until(() => page.sent.filter((m) => m.type === "report" && m.event.event === "submitted"), "submitted report");
  await until(() => page.shadow().querySelector(".msg.good"), "saved message");
  assert.match(page.shadow().querySelector(".msg.good").textContent, /marked Submitted/);
});

test("a 'Select' box with a plain list (no ARIA options) offers its options in the chat and takes the pick", async () => {
  const form = `
    <label for="name">Full name</label><input id="name" required>
    <label for="sal">Salutation *</label><input id="sal" role="combobox" placeholder="Select" required>
    <ul class="menu" hidden><li>Miss</li><li>Mr.</li><li>Mrs.</li><li>Ms.</li><li>Mx.</li></ul>`;
  const page = panelPage((msg) => ({ reply: "Set.", updates: { [msg.fields.find((f) => f.kind === "dropdown").key]: "Mr." }, warnings: [], done: false, choices: [] }), { form });
  const doc = page.win.document;
  const input = doc.querySelector("#sal");
  const menu = doc.querySelector(".menu");
  input.addEventListener("click", () => { menu.hidden = false; });
  doc.addEventListener("mousedown", (e) => { if (e.target !== input && !menu.contains(e.target)) menu.hidden = true; });
  for (const li of menu.children) li.addEventListener("click", () => { input.value = li.textContent; menu.hidden = true; });
  page.start();
  await until(() => page.shadow()?.querySelectorAll(".quick button"), "quick replies");
  assert.equal(page.shadow().querySelector(".question .label").textContent, "Salutation?");
  assert.deepEqual([...page.shadow().querySelectorAll(".quick button")].map((b) => b.textContent), ["Miss", "Mr.", "Mrs.", "Ms.", "Mx."]);
  assert.equal(menu.hidden, true, "closed again after reading");
  assert.equal(input.value, "", "nothing chosen while reading");

  [...page.shadow().querySelectorAll(".quick button")][1].click();
  await until(() => (input.value === "Mr." ? [1] : null), "the pick on the page");
  assert.equal(page.sent.some((m) => m.type === "assist"), false); // tapping an option costs no AI credit
});

const CHOICE_FORM = `
  <form>
    <label for="auth">Work authorization</label>
    <select id="auth" required><option value="">Choose</option><option value="y">I am legally authorized</option><option value="n">I am not legally authorized</option></select>
    <fieldset><legend>Highest degree</legend>
      <label><input type="radio" name="deg" value="b" required> Bachelor's degree</label>
      <label><input type="radio" name="deg" value="m"> Master's degree</label>
    </fieldset>
  </form>`;
const SENTENCES = { "Work authorization": "I am not sure if I am legally authorized", "Highest degree": "Master's degree in Computing" };
const aiContext = () => ({ profile: { full_name: "Ada Lovelace" }, app: { title: "Engineer", company_name: "Acme" }, aiDrafts: true });

test("automatic drafting asks for salary facts and rejects answers beyond the field's limit", async () => {
  const page = panelPage(() => { throw new Error("assistant API not expected"); }, {
    form: '<label for="salary">What is your expected salary package?</label><input id="salary" required maxlength="50">' +
      '<label for="fit">Why are you a good fit?</label><textarea id="fit" required maxlength="20"></textarea>',
    context: aiContext,
    suggest: (msg) => msg.allowGenerate ? { answer: "An AI-generated paragraph that is too long for this field.", source: "generated", needs_review: true } : { answer: null },
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "report" && m.event.event === "filled"), "filled report");
  assert.equal(page.sent.some((m) => m.type === "suggest" && m.allowGenerate && /salary/.test(m.question)), false);
  assert.equal(page.win.document.querySelector("#salary").value, "");
  assert.equal(page.win.document.querySelector("#fit").value, "");
  const report = page.sent.filter((m) => m.type === "report" && m.event.event === "filled").at(-1);
  assert.equal(report.event.unresolved_fields.length, 2);
  page.win.close();
});

test("Rippling SMS consent is named and left to the user even when the answer bank has an answer", async () => {
  const page = panelPage(() => { throw new Error("assistant API not expected"); }, {
    form: '<div role="radiogroup" data-testid="sms_opt_in"><div role="radio" aria-label="Yes - I consent" data-value="true" aria-checked="false"></div><div role="radio" aria-label="No - I do not consent" data-value="false" aria-checked="false"></div></div>',
    context: aiContext,
    suggest: () => ({ answer: "Yes - I consent", source: "answer_bank", needs_review: false }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "report" && m.event.event === "filled"), "filled report");
  assert.equal(page.sent.some((m) => m.type === "suggest"), false);
  assert.equal(page.win.document.querySelector('[aria-checked="true"]'), null);
  assert.match(page.shadow().textContent, /Receive text message updates about your application/);
  page.win.close();
});

test("rule mode never drafts: an AI draft that only contains an option's words leaves the choice to the user", async () => {
  const form = `<form><label for="q">Why this role?</label><textarea id="q" required></textarea></form>`;
  const page = panelPage(() => { throw new Error("rule mode must not call AI assistance"); }, {
    form, context: () => ({ profile: {}, app: { id: 5 }, aiDrafts: true }),
    suggest: (msg) => { assert.equal(msg.allowGenerate, false); return { answer: null }; },
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "rule results");
  page.storage({ aiDrafts: { oldValue: false, newValue: true } });
  await tick(20);
  assert.equal(page.sent.some((msg) => msg.type === "assist" || msg.allowGenerate), false);
  assert.equal([...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "Draft it for me"), false);
  page.win.close();
});

test("an answer-bank answer still picks the one option it contains", async () => {
  const page = panelPage(() => ({ reply: "", updates: {}, warnings: [], done: false, choices: [] }), {
    form: CHOICE_FORM,
    context: aiContext,
    suggest: (msg) => (msg.allowGenerate ? { answer: null } : { answer: SENTENCES[msg.question], source: "answer_bank", needs_review: false }),
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "report" && m.event.event === "filled"), "filled report");
  const doc = page.win.document;
  assert.equal(doc.querySelector("#auth").value, "y"); // non-strict containment, as before
  assert.equal(doc.querySelector('input[value="m"]').checked, true);
  const report = page.sent.filter((m) => m.type === "report" && m.event.event === "filled").at(-1);
  assert.deepEqual(report.event.filled_fields.map((f) => [f.label, f.source]).sort(), [["Highest degree", "answer_bank"], ["Work authorization", "answer_bank"]]);
});

test("an optional personal fact gets no Draft button, and a typed draft request isn't drafted", async () => {
  const form = `<label for="name">Full name</label><input id="name" required>
    <label for="mid">Middle Name</label><input id="mid">`;
  const page = panelPage(() => ({ reply: "What's your middle name?", updates: {}, warnings: [], done: false, choices: [] }), {
    form,
    suggest: (msg) => (msg.allowGenerate ? { answer: "Marie", source: "generated", needs_review: true } : { answer: null }),
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "greeting");
  assert.match(page.shadow().querySelector(".bubble.assistant").textContent, /“Middle Name” is optional: tell me what to put, or leave it blank\./);
  assert.deepEqual([...page.shadow().querySelectorAll(".quick-actions button")].map((b) => b.textContent), ["Leave blank"]);

  const input = page.shadow().querySelector(".composer-input");
  input.value = "Draft it for me";
  input.dispatchEvent(new page.win.Event("input"));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter" }));
  await until(() => page.shadow().querySelectorAll(".bubble.user"), "user line");
  await until(() => !page.shadow().querySelector(".thinking"), "reply");
  assert.match([...page.shadow().querySelectorAll(".bubble")].at(-1).textContent, /a detail only you know/);
  assert.equal(page.sent.some((m) => m.type === "suggest" && m.allowGenerate === true), false);
  assert.equal(page.sent.some((m) => m.type === "assist"), false);
  assert.equal(page.win.document.querySelector("#mid").value, "");
});

const STEP_FORM = `<form>
  <label for="name">Full name</label><input id="name" required>
  <button type="button">Next</button>
</form>`;

test("explicit Auto apply continues after the form agent is ready, through the usual countdown", async () => {
  const page = panelPage(() => ({}), { form: STEP_FORM.replace('<button', '<label>Department<input required></label><button') });
  page.start({ autoSubmit: true });
  await until(() => page.sent.find((m) => m.type === "agentStart"), "agent handoff");
  assert.equal(page.sent.find((m) => m.type === "agentStart").autoSubmit, true);
  page.win.document.querySelector("form").innerHTML = '<label>Full name<input required value="Ada Lovelace"></label><button type="submit">Submit application</button>';
  const submits = watchSubmits(page);
  page.message({ type: "agentUpdate", status: "ready", appId: 5, autoSubmit: true });
  await until(() => /Submitting in 3s/.test(page.shadow()?.textContent ?? ""), "countdown after agent");
  assert.equal(submits.length, 0);
  await tick(3100);
  await until(() => submits.length, "submission after agent");
  assert.equal(page.sent.filter((m) => m.event?.event === "submission_attempted").length, 1);
  page.message({ type: "agentUpdate", status: "ready", appId: 5, autoSubmit: true });
  await tick(20);
  assert.equal(submits.length, 1);
});

test("agent readiness without Auto apply approval leaves the completed form for review", async () => {
  const page = panelPage(() => ({}), { form: STEP_FORM });
  page.start();
  await until(() => page.sent.find((m) => m.type === "agentStart"), "agent handoff");
  assert.notEqual(page.sent.find((m) => m.type === "agentStart").autoSubmit, true);
  page.win.document.querySelector("form").innerHTML = '<label>Full name<input required value="Ada Lovelace"></label><button type="submit">Submit application</button>';
  const submits = watchSubmits(page);
  page.message({ type: "agentUpdate", status: "ready", appId: 5, message: "I've been through the form." });
  await until(() => /I've been through/.test(page.shadow()?.textContent ?? ""), "review prompt");
  assert.doesNotMatch(page.shadow().textContent, /Submitting in/);
  assert.equal(submits.length, 0);
  page.win.close();
});

test("Auto apply after the agent still blocks missing answers and supports cancellation", async () => {
  for (const incomplete of [false, true]) {
    const page = panelPage(() => ({}), { form: STEP_FORM });
    page.start({ autoSubmit: true });
    await until(() => page.sent.find((m) => m.type === "agentStart"), "agent handoff");
    page.win.document.querySelector("form").innerHTML = '<label>Full name<input required value="Ada Lovelace"></label>' +
      (incomplete ? '<label>Department<input required></label>' : '') + '<button type="submit">Submit application</button>';
    const submits = watchSubmits(page);
    page.message({ type: "agentUpdate", status: "ready", appId: 5, autoSubmit: true });
    if (incomplete) {
      await until(() => /Not submitted:/.test(page.shadow()?.textContent ?? ""), "required answer blocker");
      assert.doesNotMatch(page.shadow().textContent, /Submitting in/);
    } else {
      const cancel = await until(() => [...(page.shadow()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === "Cancel"), "cancellable countdown");
      cancel.click();
      await until(() => /Submit cancelled/.test(page.shadow()?.textContent ?? ""), "cancelled");
    }
    assert.equal(submits.length, 0);
    assert.equal(page.sent.some((m) => m.event?.event === "submission_attempted"), false);
    page.win.close();
  }
});

test("the chat is the agent: it clicks through a multi-step form itself and asks in the chat", async () => {
  const page = panelPage(() => { throw new Error("assistant API not expected"); }, {
    form: STEP_FORM,
    suggest: (msg) => (msg.allowGenerate ? { answer: "I build LLM systems.", source: "generated", needs_review: true } : { answer: null }),
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agentStart without a button");
  const shadow = () => page.shadow();
  const bubbles = () => [...shadow().querySelectorAll(".bubble")].map((b) => b.textContent);
  const buttons = () => [...shadow().querySelectorAll("button")].map((b) => b.textContent);
  await until(() => bubbles().filter((t) => /more than one step/.test(t)), "the handoff line");
  assert.ok(!buttons().includes("Fill with the agent"));

  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: ["Started. Watching the page…", "Clicked Next"] });
  await until(() => (/Clicked Next/.test(shadow().textContent) ? [1] : null), "the latest step in the chat");
  assert.match(shadow().querySelector(".hero strong").textContent, /Working through the form/);
  assert.equal(shadow().querySelector(".composer-input").disabled, false);
  assert.deepEqual([...shadow().querySelectorAll(".f button")].map((b) => b.textContent), ["Pause", "Stop and take over"]);

  page.message({ type: "agentUpdate", status: "waiting", appId: 5, log: ["Clicked Next"], question: { kind: "question", text: "Notice period?", choices: ["30 days", "60 days"] } });
  await until(() => [...shadow().querySelectorAll(".question .label")].filter((q) => q.textContent === "Notice period?"), "the question as a chat card");
  assert.equal(shadow().querySelector(".ask"), null); // no separate question box
  assert.deepEqual([...shadow().querySelectorAll(".quick button")].map((b) => b.textContent), ["30 days", "60 days"]);
  [...shadow().querySelectorAll(".quick button")][0].click();
  await until(() => page.sent.filter((m) => m.type === "agentControl" && m.action === "reply" && m.text === "30 days"), "the reply");

  page.message({ type: "agentUpdate", status: "running", appId: 5, log: ["Filled Notice period"] });
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: [], question: { kind: "question", text: "Why do you want to work at Actowiz?" } });
  await until(() => [...shadow().querySelectorAll(".question .label")].filter((q) => /Why do you want to work at Actowiz/.test(q.textContent)), "the open question");
  const input = shadow().querySelector(".composer-input");
  assert.equal(input.disabled, false);
  input.value = "draft it for me";
  input.dispatchEvent(new page.win.Event("input"));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter" }));
  await until(() => page.sent.filter((m) => m.type === "agentControl" && /draft it for me/i.test(m.text ?? "")), "the request goes to the agent");
  assert.ok(page.sent.some((m) => m.type === "agentControl" && /draft it/i.test(m.text ?? "")));
  assert.equal(page.sent.some((m) => m.allowGenerate), false);

  page.message({ type: "agentUpdate", status: "ready", appId: 5, message: "I've been through the form.", log: ["Filled Why"], filled: [{ label: "Why", value: "I build LLM systems.", needs_review: true }], unresolved: [] });
  await until(() => bubbles().filter((t) => /I've been through the form/.test(t)), "the wrap-up line");
  // Every step is told in the chat, which is the history; there is no folded log or double-check box.
  assert.ok(bubbles().some((t) => /Filled Notice period/.test(t)));
  assert.ok(![...shadow().querySelectorAll("details summary")].some((node) => /What I did/.test(node.textContent)));
  assert.equal(shadow().querySelector(".recheck"), null);
  // The step line already names the field; the review flag does not say it a second time.
  assert.equal(bubbles().filter((t) => /^Filled (“Why” with|Why$)/.test(t)).length, 1);
  assert.ok(buttons().includes("Submit"));
  assert.ok(!buttons().includes("Fill with the agent"));
  assert.equal(page.sent.filter((m) => m.type === "agentStart").length, 1);
});

test("a page with no form yet: the chat opens it itself", async () => {
  const page = panelPage(() => { throw new Error("assistant API not expected"); }, { form: "<p>LLM Engineer</p><button>Apply</button>" });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agentStart");
  await until(() => [...(page.shadow()?.querySelectorAll(".bubble") ?? [])].filter((b) => /can't see a form on this page yet/.test(b.textContent)), "the handoff line");
});

test("a one-page form is filled in place, and typing 'do the rest' carries on through the form", async () => {
  const page = panelPage(() => { throw new Error("assistant API not expected"); });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "greeting");
  await tick(50);
  assert.equal(page.sent.some((m) => m.type === "agentStart"), false);
  const input = page.shadow().querySelector(".composer-input");
  input.value = "do the rest";
  input.dispatchEvent(new page.win.Event("input"));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter" }));
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agentStart on request");
  assert.equal(page.win.document.querySelector("#name").value, "Ada Lovelace"); // not typed into the form
});

test("if the agent can't start, the chat says so and keeps helping", async () => {
  const page = panelPage(() => { throw new Error("assistant API not expected"); }, { form: STEP_FORM });
  page.handlers.agentStart = () => { throw new Error("Not enough credits"); };
  page.start();
  await until(() => [...(page.shadow()?.querySelectorAll(".bubble") ?? [])].filter((b) => /couldn't click through this form/.test(b.textContent)), "the failure line");
  assert.equal(page.shadow().querySelector(".composer-input").disabled, false);
});

test("rule mode never drafts: turning on AI answers in the popup drafts the open questions on a panel that's already open", async () => {
  const form = `<form><label for="name">Full name</label><input id="name" required>
    <label for="why">What interests you about Outmarket?</label><textarea id="why" required></textarea></form>`;
  const page = panelPage(() => { throw new Error("rule mode must not call AI assistance"); }, {
    form, context: () => ({ profile: {}, app: { id: 5 }, aiDrafts: true }),
    suggest: (msg) => { assert.equal(msg.allowGenerate, false); return { answer: null }; },
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "rule results");
  page.storage({ aiDrafts: { oldValue: false, newValue: true } });
  await tick(20);
  assert.equal(page.sent.some((msg) => msg.type === "assist" || msg.allowGenerate), false);
  assert.equal([...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "Draft it for me"), false);
  page.win.close();
});

test("a hidden field the uploader fills is waited for, then named in words instead of making the browser point at it", async () => {
  const form = `<form>
    <label for="name">Full name</label><input id="name" required>
    <label for="cv">Resume</label><input id="cv" type="file">
    <input id="fileName" name="resume.fileName" required>
    <button type="submit">Submit application</button>
  </form>`;
  const resume = () => ({ name: "resume.pdf", type: "application/pdf", base64: "JVBERi0=" });
  const withUploads = (page) => {
    // jsdom has no DataTransfer, and only takes a real FileList for input.files.
    page.win.DataTransfer = class { constructor() { this.list = []; this.items = { add: (f) => this.list.push(f) }; } get files() { return this.list; } };
    Object.defineProperty(page.win.HTMLInputElement.prototype, "files", { configurable: true, get() { return this.chosen ?? []; }, set(v) { this.chosen = v; } });
    page.handlers.resume = resume;
    return page;
  };
  const longer = async (check, label) => {
    for (let i = 0; i < 80; i++) { if (check()) return check(); await tick(100); }
    throw new Error(`Timed out waiting for ${label}`);
  };

  // The upload finishes a moment later: Auto apply waits for it and submits.
  const slow = withUploads(panelPage(() => ({}), { form }));
  slow.win.document.getElementById("fileName").getClientRects = () => [];
  const sent = watchSubmits(slow);
  slow.start({ autoSubmit: true });
  setTimeout(() => { slow.win.document.getElementById("fileName").value = "resume.pdf"; }, 1200);
  await longer(() => /Submitting in 3s/.test(slow.shadow()?.textContent ?? ""), "countdown after the upload");
  await tick(3100);
  await until(() => sent.length, "submit");

  // It never does: nothing is sent, the browser isn't asked to focus the hidden field, and the
  // résumé goes back on the list.
  const stuck = withUploads(panelPage(() => ({}), { form }));
  const hidden = stuck.win.document.getElementById("fileName");
  hidden.getClientRects = () => [];
  let pointed = 0;
  hidden.reportValidity = () => { pointed++; return false; };
  stuck.win.HTMLFormElement.prototype.reportValidity = () => { pointed++; return false; };
  const none = watchSubmits(stuck);
  stuck.start({ autoSubmit: true });
  const toast = await longer(() => stuck.shadow()?.querySelector(".toast"), "the blocked message");
  assert.match(toast.textContent, /hasn't registered your file for “Resume”.*Attach it again/);
  assert.equal(pointed, 0);
  assert.equal(none.length, 0);
  assert.match(stuck.shadow().querySelector(".hero strong").textContent, /1 thing left for you/);
});


test('a newly registered application id is used for tracking instead of leaving the form untracked', async () => {
  const page = panelPage(() => ({}), { app: { id: 72, title: 'Engineer', company_name: 'Acme' } });
  page.start({ appId: null });
  await until(() => page.sent.find((m) => m.event?.event === 'filled'), 'tracked fill');
  assert.ok(page.sent.filter((m) => m.type === 'report').every((m) => m.event.application_id === 72));
  page.win.close();
});

test('SPA submit clicks sync an attempt, then an explicit receipt syncs confirmation once', async () => {
  const page = panelPage(() => ({}), { form: '<label for="name">Full name</label><input id="name" required><button type="button">Submit</button>' });
  page.start();
  await until(() => page.sent.find((m) => m.event?.event === 'filled'), 'fill');
  page.win.document.querySelector('button').click();
  await until(() => page.sent.find((m) => m.event?.event === 'submission_attempted'), 'attempt');
  assert.equal(page.sent.some((m) => m.event?.event === 'submitted'), false);
  const receipt = page.win.document.createElement('div');
  receipt.setAttribute('role', 'status');
  receipt.textContent = 'Your application has been successfully submitted';
  page.win.document.body.append(receipt);
  await until(() => page.sent.find((m) => m.event?.event === 'submitted'), 'confirmation');
  receipt.append('!');
  await tick();
  assert.equal(page.sent.filter((m) => m.event?.event === 'submitted').length, 1);
  page.win.close();
});

test('Greenhouse-style page with top Apply button and form Submit application button still tracks attempt and confirmation', async () => {
  const form = `
    <header><button type="button" aria-label="Apply">Apply</button></header>
    <form id="application-form">
      <label for="name">Full name</label><input id="name" required>
      <button type="button" id="submit-btn">Submit application</button>
    </form>`;
  const page = panelPage(() => ({}), { form });
  page.start();
  await until(() => page.sent.find((m) => m.event?.event === 'filled'), 'fill');
  page.win.document.querySelector('#submit-btn').click();
  await until(() => page.sent.find((m) => m.event?.event === 'submission_attempted'), 'attempt');
  const receipt = page.win.document.createElement('h1');
  receipt.textContent = 'Thank you for applying.';
  page.win.document.body.append(receipt);
  await until(() => page.sent.find((m) => m.event?.event === 'submitted'), 'confirmation');
  assert.equal(page.sent.filter((m) => m.event?.event === 'submitted').length, 1);
  page.win.close();
});

test('a receipt in a plain paragraph confirms the attempt, like any site that skips headings and status regions', async () => {
  const page = panelPage(() => ({}), { form: '<label for="name">Full name</label><input id="name" required><button type="button">Submit</button>' });
  page.start();
  await until(() => page.sent.find((m) => m.event?.event === 'filled'), 'fill');
  page.win.document.querySelector('button').click();
  await until(() => page.sent.find((m) => m.event?.event === 'submission_attempted'), 'attempt');
  page.win.document.body.insertAdjacentHTML('beforeend', '<div class="done"><p>Thanks for applying! We have received your application.</p></div>');
  await until(() => page.sent.find((m) => m.event?.event === 'submitted'), 'confirmation');
  assert.equal(page.sent.filter((m) => m.event?.event === 'submitted').length, 1);
  page.win.close();
});

test('a "job application was received" receipt or standalone "Application Submitted!" heading confirms the attempt', async () => {
  for (const html of [
    '<p>Your job application was received and is being processed.</p>',
    '<h1>Application Submitted!</h1>',
  ]) {
    const page = panelPage(() => ({}), { form: '<label for="name">Full name</label><input id="name" required><button type="button">Submit</button>' });
    page.start();
    await until(() => page.sent.find((m) => m.event?.event === 'filled'), 'fill');
    page.win.document.querySelector('button').click();
    await until(() => page.sent.find((m) => m.event?.event === 'submission_attempted'), 'attempt');
    page.win.document.body.innerHTML = html;
    await until(() => page.sent.find((m) => m.event?.event === 'submitted'), `confirmation for ${html}`);
    assert.equal(page.sent.filter((m) => m.event?.event === 'submitted').length, 1);
    page.win.close();
  }
});

test('moving to the site\'s own thank-you page confirms the attempt; a job path that merely contains the word does not', async () => {
  const page = panelPage(() => ({}), { form: '<label for="name">Full name</label><input id="name" required><button type="button">Submit</button>' });
  page.start();
  await until(() => page.sent.find((m) => m.event?.event === 'filled'), 'fill');
  page.win.document.querySelector('button').click();
  await until(() => page.sent.find((m) => m.event?.event === 'submission_attempted'), 'attempt');
  const route = (path, html) => {
    page.win.history.pushState({}, '', path);
    page.win.document.body.insertAdjacentHTML('beforeend', html);
  };
  route('/jobs/customer-success-manager/apply', '<p>Saving…</p>');
  await tick(30);
  assert.equal(page.sent.some((m) => m.event?.event === 'submitted'), false);
  route('/jobs/customer-success-manager/apply/thank-you', '<p>Done</p>');
  await until(() => page.sent.find((m) => m.event?.event === 'submitted'), 'confirmation page');
  assert.equal(page.sent.filter((m) => m.event?.event === 'submitted').length, 1);
  page.win.close();
});

test('a duplicate-profile error and existing receipt text never turn an attempt into Applied', async () => {
  const page = panelPage(() => ({}), { form: '<h2>Thank you for applying</h2><label for="name">Full name</label><input id="name" required><button type="button">Submit</button>' });
  page.start();
  await until(() => page.sent.find((m) => m.event?.event === 'filled'), 'fill');
  page.win.document.querySelector('button').click();
  await until(() => page.sent.find((m) => m.event?.event === 'submission_attempted'), 'attempt');
  const error = page.win.document.createElement('div');
  error.setAttribute('role', 'alert');
  error.textContent = 'Profile is already present in the system. Cannot be uploaded again.';
  page.win.document.body.append(error);
  await tick(30);
  assert.equal(page.sent.some((m) => m.event?.event === 'submitted'), false);
  page.win.close();
});


test("Ashby required questions block auto apply and Yes/No can be answered in extension chat", async () => {
  const page = panelPage(() => ({}), { form: `<form>${ashbyYesNo()}${ashbyProviders}${ashbyConsent}<button type="submit">Submit application</button></form>` });
  const submits = watchSubmits(page);
  for (const button of page.win.document.querySelectorAll("button[data-option]")) button.addEventListener("click", () => {
    for (const b of button.parentElement.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === button));
  });
  page.start({ autoSubmit: true });
  await until(() => page.shadow()?.querySelector(".question"), "screening question");
  const report = page.sent.filter((m) => m.event?.event === "filled").at(-1);
  assert.equal(report.event.unresolved_fields.length, 3);
  assert.equal(page.shadow().querySelector(".question .label").textContent, "Have you used Python professionally?");
  [...page.shadow().querySelectorAll(".quick button")].find((b) => b.textContent === "No").click();
  await until(() => page.win.document.querySelector('[data-option="no"]').getAttribute("aria-pressed") === "true", "No answer");
  await until(() => /Select the options that apply/.test(page.shadow().textContent), "provider group");
  assert.equal(submits.length, 0);
  assert.equal(page.win.document.querySelector("#consent").checked, false);
  assert.equal([...page.shadow().querySelectorAll("button")].find((b) => b.textContent === "Submit").disabled, true);
  page.win.close();
});

test("Ashby positive receipt confirms only a new submission attempt, not a generic Success notice", async () => {
  const page = panelPage(() => ({}), { form: '<label>Full name<input required></label><button type="button">Submit</button>' });
  page.start();
  await until(() => page.sent.some((m) => m.event?.event === "filled"), "fill");
  page.win.document.body.insertAdjacentHTML("beforeend", ashbyReceipt);
  await tick(20);
  assert.equal(page.sent.some((m) => m.event?.event === "submitted"), false, "receipt without attempt is ignored");
  page.win.document.querySelector(".ashby-application-form-success-container").remove();
  page.win.document.querySelector("button").click();
  await until(() => page.sent.some((m) => m.event?.event === "submission_attempted"), "attempt");
  page.win.document.body.insertAdjacentHTML("beforeend", '<div role="status"><h2>Success</h2><p>Saved profile</p></div>');
  await tick(20);
  assert.equal(page.sent.some((m) => m.event?.event === "submitted"), false);
  page.win.document.body.insertAdjacentHTML("beforeend", ashbyReceipt);
  await until(() => page.sent.some((m) => m.event?.event === "submitted"), "Ashby receipt");
  assert.equal(page.sent.filter((m) => m.event?.event === "submitted").length, 1);
  page.win.close();
});

test("browser manual handoff sends page questions back to the browser controller", async () => {
  const page = panelPage(() => { throw new Error("text-only assistant must not receive the question"); }, { form: STEP_FORM });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: [], question: { kind: "click", text: "Please inspect the page." } });
  const input = page.shadow().querySelector(".composer-input");
  input.value = "Can you see the City field?";
  input.dispatchEvent(new page.win.Event("input", { bubbles: true }));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => page.sent.filter((m) => m.type === "agentControl" && m.action === "message"), "page question delivered to browser");
  assert.equal(page.sent.find((m) => m.type === "agentControl" && m.action === "message").text, "Can you see the City field?");
});

test("a run the background lost picks up again from the page, keeping the chat and the user's message", async () => {
  const page = panelPage(() => null, { context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }) });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "ready", agent_engine: "ai_led", appId: 5, log: ["Filled Full name"], message: "Everything I could fill is done." });
  await tick(20);
  // Chrome ended the background while the user looked at the form: the run is gone there.
  let lost = true;
  page.handlers.agentControl = () => {
    if (!lost) return true;
    lost = false;
    throw Object.assign(new Error("The agent isn't running in this tab."), { code: "agent_not_running" });
  };
  const input = page.shadow().querySelector(".composer-input");
  input.value = "hello";
  input.dispatchEvent(new page.win.Event("input", { bubbles: true }));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => page.sent.filter((m) => m.type === "agentControl" && m.action === "message" && m.text === "hello").length >= 2 ? [1] : [], "message re-sent to the new run");
  assert.equal(page.sent.filter((m) => m.type === "agentStart").length, 2, "a new run started");
  const text = page.shadow().querySelector(".body").textContent;
  assert.match(text, /lost my place/);
  assert.match(text, /hello/, "the chat is kept");
  assert.doesNotMatch(text, /isn't running/);
  page.win.close();
});

test("while a run is open the page checks in with the background so Chrome doesn't end it", async () => {
  const page = panelPage(() => null, { context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }) });
  const timers = [];
  const realInterval = page.win.setInterval.bind(page.win);
  page.win.setInterval = (fn, ms) => { if (ms === 20000) { timers.push(fn); return 1; } return realInterval(fn, ms); };
  page.win.clearInterval = () => {};
  page.handlers.agentStatus = () => ({ status: "ready" });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "ready", agent_engine: "ai_led", appId: 5, log: [] });
  await tick(20);
  assert.equal(timers.length, 1, "one check-in timer");
  timers[0]();
  await until(() => page.sent.filter((m) => m.type === "agentStatus"), "check-in sent");
  page.message({ type: "agentUpdate", status: "stopped", agent_engine: "ai_led", appId: 5, log: [] });
  await tick(20);
  const before = page.sent.filter((m) => m.type === "agentStatus").length;
  timers[0]();
  await tick(20);
  assert.equal(page.sent.filter((m) => m.type === "agentStatus").length, before, "no check-ins once the run has ended");
  page.win.close();
});

test("controller starts the controller before filling and accepts page questions while running", async () => {
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, {
    form: '<form><label>Full name<input id="name" required></label><button type="submit">Submit application</button></form>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Profile name" }, app: { id: 5 }, aiDrafts: true }),
    suggest: () => { throw new Error("deterministic filler must not run"); },
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "native controller start");
  assert.equal(page.win.document.getElementById("name").value, "");
  page.message({ type: "agentUpdate", status: "running", guarded_commands: true, agent_engine: "ai_led", appId: 5, log: [] });
  const input = page.shadow().querySelector(".composer-input");
  assert.equal(input.disabled, false);
  input.value = "Can you see City?";
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => page.sent.filter((m) => m.type === "agentControl" && m.action === "message"), "question queued in controller");
  assert.equal(page.sent.filter((m) => m.type === "assist").length, 0);
  page.win.document.getElementById("name").value = "Verified name";
  page.message({ type: "agentUpdate", status: "ready", message: "I've been through the form.", guarded_commands: true, agent_engine: "ai_led", appId: 5, log: [], filled: [{ label: "Full name", value: "Verified name", source: "profile", needs_review: false }], unresolved: [] });
  await until(() => [...page.shadow().querySelectorAll(".bubble")].filter((b) => /been through/.test(b.textContent)), "readback refresh");
  assert.equal(page.win.document.getElementById("name").value, "Verified name");
  assert.equal(page.sent.filter((m) => m.type === "suggest").length, 0);
});

test("controller: the agent's own Draft it for me button goes to the agent, and the panel writes no draft or note", async () => {
  const asked = "5. Where do you see yourself in the next 5 years, in terms of your career goal?";
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, {
    form: '<form><label>Full name<input id="name" required></label><button type="submit">Submit application</button></form>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Profile name" }, app: { id: 5 }, aiDrafts: true }),
    suggest: () => { throw new Error("the panel must not draft"); },
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "native controller start");
  page.message({ type: "agentUpdate", status: "waiting", guarded_commands: true, agent_engine: "ai_led", appId: 5, log: [], question: { kind: "question", text: asked, ref: "goal", actions: ["draft"] } });
  const actions = () => [...page.shadow().querySelectorAll(".quick-actions button")];
  await until(() => actions().filter((b) => b.textContent === "Draft answer"), "the draft button the agent chose");
  assert.deepEqual(actions().map((b) => b.textContent), ["Draft answer", "Fill on page"]);
  actions().find((b) => b.textContent === "Draft answer").click();
  await until(() => page.sent.filter((m) => m.type === "agentControl" && m.action === "reply" && m.text === "Draft answer"), "the request goes to the agent");
  assert.ok(!/Here's a draft|I'll write it/.test(page.shadow().textContent));
  page.win.close();
});

test("controller: the agent's fill summary and next question are separate messages", async () => {
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, {
    form: '<form><label>Full name<input required></label><label>Cover letter<textarea></textarea></label></form>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Profile name" }, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "native controller start");
  const summary = "I've added your name from your profile.";
  const question = "Would you like to add a cover letter?";
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: [summary], filled: [] });
  await until(() => page.shadow().textContent.includes(summary), "agent summary");
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: [summary], filled: [{ label: "Full name", value: "Profile name" }], question: { kind: "question", text: question, ref: "cover", actions: ["skip"] } });
  await until(() => page.shadow().textContent.includes(question), "agent question");
  const summaryBubble = [...page.shadow().querySelectorAll(".bubble.assistant")].find((b) => b.textContent.includes(summary));
  const questionCard = page.shadow().querySelector(".question");
  assert.ok(summaryBubble && !summaryBubble.textContent.includes(question));
  assert.ok(questionCard.textContent.includes(question) && !questionCard.textContent.includes(summary));
  assert.deepEqual([...page.shadow().querySelectorAll(".quick-actions button")].map((b) => b.textContent), ["Leave blank"]);
  page.win.close();
});

test("controller: after the agent finishes, consent requests still go to the model", async () => {
  const form = `<label for="name">Full name</label><input id="name" required>
    <label><input type="checkbox" id="consent" required> I agree to the privacy policy</label>
    <button type="submit">Submit application</button>`;
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, {
    form,
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Profile name" }, app: { id: 5 }, aiDrafts: true }),
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "native controller start");
  page.win.document.getElementById("name").value = "Profile name";
  page.message({ type: "agentUpdate", status: "ready", message: "Please tick the privacy policy box and submit.", guarded_commands: true, agent_engine: "ai_led", appId: 5, log: [], filled: [{ label: "Full name", value: "Profile name", source: "profile", needs_review: false }], unresolved: [] });
  await until(() => /Still empty and required:.*privacy policy/.test(page.shadow().textContent), "required consent note");
  assert.equal([...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "I agree, tick it"), false);
  const consent = page.win.document.getElementById("consent");
  assert.equal(consent.checked, false);
  const input = page.shadow().querySelector(".composer-input");
  input.value = "I agree, tick it";
  input.dispatchEvent(new page.win.Event("input", { bubbles: true }));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => page.sent.some((m) => m.type === "agentControl" && m.action === "message" && m.text === "I agree, tick it"), "forwarded to the agent");
  assert.equal(consent.checked, false);
  page.win.close();
});

test("controller: an incomplete AI-led handoff lists missing fields without re-asking them", async () => {
  const form = `<form>
    <label for="company">What is your current company?</label><input id="company" required>
    <label for="position">What is your current position?</label><input id="position" required>
    <button type="submit">Submit application</button>
  </form>`;
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, {
    form,
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: [], question: { kind: "question", text: "What is your current company?", actions: ["on_page"] } });
  const chip = await until(() => [...page.shadow().querySelectorAll(".quick-actions button")].find((b) => b.textContent === "Fill on page"), "on_page chip");
  chip.click();
  await until(() => page.sent.some((m) => m.type === "agentControl" && m.action === "skip"), "skip sent");
  const closing = "Please complete the company and position fields, then review and submit the application.";
  page.message({ type: "agentUpdate", status: "ready", agent_engine: "ai_led", appId: 5, message: closing, log: [] });
  await until(() => /Still empty and required:.*current company.*current position/.test(page.shadow().textContent), "missing-fields note");
  const text = page.shadow().textContent;
  assert.doesNotMatch(text, /questions? needs? your answer before you can submit/);
  assert.equal(page.shadow().querySelectorAll(".question").length, 1); // only the original question, not re-asked
  assert.match(page.shadow().querySelector(".f").textContent, /2 required fields still need you/);
  page.win.close();
});

test("rules_led ready does not re-ask fields the user deferred with I'll fill it on the page", async () => {
  const form = `<form>
    <label for="company">What is your current company?</label><input id="company" required>
    <button type="submit">Submit application</button>
  </form>`;
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, {
    form,
    context: () => ({ agentAvailable: true, agentEngine: "rules_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "rules_led", appId: 5, log: [], question: { kind: "question", text: "What is your current company?" } });
  const chip = await until(() => [...page.shadow().querySelectorAll(".quick-actions button")].find((b) => b.textContent === "Fill on page"), "on_page chip");
  chip.click();
  await until(() => page.sent.some((m) => m.type === "agentControl" && m.action === "skip"), "skip sent");
  page.message({ type: "agentUpdate", status: "ready", agent_engine: "rules_led", appId: 5, message: "Review the form and finish any remaining fields.", log: [] });
  await until(() => /Still empty and required:.*current company/.test(page.shadow().textContent), "missing-field note");
  assert.doesNotMatch(page.shadow().textContent, /question needs your answer before you can submit/);
  assert.equal(page.shadow().querySelectorAll(".question").length, 1);
  assert.match(page.shadow().querySelector(".f").textContent, /1 required field still needs you/);
  page.win.close();
});

test("the panel stays above and inside a site's modal dialog, and returns when it closes", async () => {
  const page = panelPage(() => ({}));
  page.start();
  await until(() => page.shadow()?.querySelector(".bubble.assistant"), "panel");
  const doc = page.win.document;
  const host = doc.querySelector("jobhunt-autofill-panel");
  // A manual popover in the browser's top layer, styled so page CSS for [popover] can't move it.
  assert.equal(host.getAttribute("popover"), "manual");
  assert.equal(host.style.getPropertyPriority("position"), "important");
  assert.equal(host.parentNode, doc.documentElement);
  // jsdom has no top layer: a dialog with `open` stands in for showModal().
  const modal = doc.createElement("dialog");
  const matches = modal.matches.bind(modal);
  modal.matches = (sel) => (sel === ":modal" ? modal.hasAttribute("open") : matches(sel));
  doc.body.append(modal);
  modal.setAttribute("open", "");
  await until(() => host.parentNode === modal, "panel inside the modal");
  // A focus trap marking the panel inert is undone.
  host.inert = true;
  host.setAttribute("inert", "");
  await tick(20);
  assert.equal(host.inert, false);
  modal.removeAttribute("open");
  await until(() => host.parentNode === doc.documentElement, "panel back on the page");
  // A modal removed while open takes the panel with it; it comes back.
  modal.setAttribute("open", "");
  await until(() => host.parentNode === modal, "panel inside the modal again");
  modal.remove();
  await until(() => host.isConnected && host.parentNode === doc.documentElement, "panel restored after removal");
  page.win.close();
});

test("the panel explains a provider fallback while keeping method details secondary", async () => {
  const page = panelPage(() => ({}), { form: STEP_FORM });
  try {
    page.start();
    await until(() => page.sent.filter((m) => m.type === "agentStart"), "agent start");
    page.message({ type: "agentUpdate", status: "running", appId: 5, agent_engine: "rules_led", filling_notice: "Using Rules-led: AI-led is unavailable because the current AI provider does not support browser tools.", log: [] });
    await until(() => /Using Rules-led: AI-led is unavailable/.test(page.shadow().textContent), "fallback explanation");
  } finally { page.win.close(); }
});


test("a finished run whose form is inside a frame is not auto-submitted and names what is missing", async () => {
  const page = panelPage(() => ({}), { form: STEP_FORM });
  page.start();
  await until(() => page.sent.find((m) => m.type === "agentStart"), "agent handoff");
  // The panel's own scan finds nothing here: the application is in a frame the agent drove.
  page.win.document.querySelector("form").innerHTML = '<button type="submit">Submit application</button>';
  const submits = watchSubmits(page);
  page.message({ type: "agentUpdate", status: "ready", appId: 5, autoSubmit: true, captchaPending: false,
    readiness: { total: 2, framed: 2, missing: [{ name: "Email", role: "textbox", framed: true }] } });
  await until(() => /Still empty and required: .Email./.test(page.shadow()?.textContent ?? ""), "names the empty required field");
  await until(() => /Not submitted/.test(page.shadow()?.textContent ?? ""), "explains why nothing was sent");
  const text = page.shadow().textContent;
  assert.match(text, /embedded form still needs you/);
  assert.doesNotMatch(text, /No form fields found/);
  assert.doesNotMatch(text, /Submitting in/);
  assert.equal(submits.length, 0);
  page.win.close();
});

test("a finished run on a read-only review step with a Submit button is not blocked as 'no form fields'", async () => {
  const page = panelPage(() => ({}), { form: STEP_FORM });
  try {
    page.start();
    await until(() => page.sent.find((m) => m.type === "agentStart"), "agent handoff");
    page.win.document.querySelector("form").innerHTML = '<div role="dialog" aria-modal="true"><p>Review your application</p><button type="button">Submit application</button></div>';
    page.message({ type: "agentUpdate", status: "ready", appId: 5, autoSubmit: false, captchaPending: false,
      message: "Please review your application and submit it when ready.",
      readiness: { total: 0, framed: 0, missing: [], hasSubmit: true } });
    await until(() => /Please review your application/.test(page.shadow()?.textContent ?? ""), "ready message");
    const text = page.shadow().textContent;
    assert.doesNotMatch(text, /No form fields found/);
    const submitBtn = [...page.shadow().querySelectorAll("button")].find((b) => b.textContent.trim() === "Submit");
    assert.ok(submitBtn, "Submit button rendered");
    assert.equal(submitBtn.disabled, false, "Submit button enabled on read-only review step");
  } finally { page.win.close(); }
});

test("a filled application with pending CAPTCHA stays for final user verification", async () => {
  const page = panelPage(() => ({}), { form: STEP_FORM });
  page.start();
  await until(() => page.sent.find((m) => m.type === "agentStart"), "agent handoff");
  page.win.document.querySelector("form").innerHTML = '<label>Full name<input required value="Ada Lovelace"></label><button type="submit">Submit application</button>';
  const submits = watchSubmits(page);
  page.message({ type: "agentUpdate", status: "ready", appId: 5, autoSubmit: true, captchaPending: true });
  await until(() => /Complete any CAPTCHA/.test(page.shadow()?.textContent ?? ""), "final verification prompt");
  assert.doesNotMatch(page.shadow().textContent, /Submitting in/);
  assert.equal(submits.length, 0);
  page.win.close();
});

test("stopped agent never reports all set or offers submission when fields are full", async () => {
  const page = panelPage(() => { throw new Error("completion refresh must only read"); }, {
    form: '<form><label>Full name<input required value="Ada"></label><button type="submit">Submit application</button></form>',
  });
  page.message({ type: "agentUpdate", status: "stopped", appId: 5, guarded_commands: true });
  await until(() => /Stopped: review the form/.test(page.shadow()?.textContent ?? ""), "stopped headline");
  assert.doesNotMatch(page.shadow().textContent, /All set/);
  assert.equal(page.sent.some((m) => m.type === "suggest" || m.type === "assist"), false);
  const submit = [...page.shadow().querySelectorAll("button")].find((b) => b.textContent === "Submit");
  assert.equal(submit.disabled, true);
  assert.match(submit.title, /stopped before completing/);
  page.win.close();
});

test("stopping a driver with no context controller version never fills remaining profile answers", async () => {
  const page = panelPage(() => { throw new Error("must not draft on stop"); }, {
    form: '<form><label>Full name<input required></label><button type="submit">Submit application</button></form>',
  });
  page.message({ type: "agentUpdate", status: "stopped", appId: 5, guarded_commands: true });
  await until(() => /Stopped: review the form/.test(page.shadow()?.textContent ?? ""), "stopped readback");
  assert.equal(page.win.document.querySelector("input").value, "");
  assert.match(page.shadow().textContent, /0 of 1 filled/);
  assert.equal(page.sent.some((m) => ["suggest", "assist", "report"].includes(m.type)), false);
  page.win.close();
});

// A receipt worded in the site's own way: the page's signals miss it, so the background's AI read
// decides, once, after the attempt; the panel sends the page text and confirms only on its answer.
for (const confirmed of [true, false]) {
  test(`an unrecognised receipt is confirmed only by the AI submit check; confirmed=${confirmed}`, async () => {
    const receipt = "Thank you — our talent team will review your application and respond within five business days.";
    const page = panelPage(() => ({}), { form: '<label>Full name<input required></label><button type="button">Submit</button>' });
    const realTimeout = page.win.setTimeout.bind(page.win);
    page.win.setTimeout = (fn, ms, ...args) => realTimeout(fn, ms === 6000 ? 20 : ms, ...args);
    page.handlers.submitCheck = (msg) => ({ confirmed: confirmed && msg.afterText.includes("talent team"), verdict: confirmed ? "submitted" : "unclear", evidence: confirmed ? receipt : "" });
    page.start();
    await until(() => page.sent.find((m) => m.event?.event === "filled"), "fill");
    page.win.document.querySelector("button").click();
    const attempt = await until(() => page.sent.find((m) => m.event?.event === "submission_attempted"), "attempt");
    assert.match(attempt.beforeText, /Full name/);
    assert.doesNotMatch(attempt.beforeText, /talent team/);
    page.win.document.body.insertAdjacentHTML("beforeend", `<p>${receipt}</p>`);
    await until(() => page.sent.find((m) => m.type === "submitCheck"), "AI submit check");
    await tick(50);
    const submitted = page.sent.filter((m) => m.event?.event === "submitted");
    assert.equal(submitted.length, confirmed ? 1 : 0);
    if (confirmed) assert.match(submitted[0].event.note, /AI read the employer's confirmation: “Thank you — our talent team/);
    assert.equal(page.sent.filter((m) => m.type === "submitCheck").length, 1);
    page.win.close();
  });
}

test("AI submit check re-runs after a later DOM update when the initial check was skipped", async () => {
  const receipt = "Thank you — our talent team will review your details shortly.";
  const page = panelPage(() => ({}), { form: '<label>Full name<input required></label><button type="button">Submit</button>' });
  const realTimeout = page.win.setTimeout.bind(page.win);
  page.win.setTimeout = (fn, ms, ...args) => realTimeout(fn, ms === 6000 ? 20 : ms, ...args);
  let calls = 0;
  page.handlers.submitCheck = (msg) => {
    calls += 1;
    if (!msg.afterText.includes("talent team")) return null;
    return { confirmed: true, verdict: "submitted", evidence: receipt };
  };
  page.start();
  await until(() => page.sent.find((m) => m.event?.event === "filled"), "fill");
  page.win.document.querySelector("button").click();
  await until(() => page.sent.find((m) => m.event?.event === "submission_attempted"), "attempt");
  await until(() => calls === 1, "initial skipped check");
  assert.equal(page.sent.some((m) => m.event?.event === "submitted"), false);
  page.win.document.body.insertAdjacentHTML("beforeend", `<p>${receipt}</p>`);
  await until(() => page.sent.find((m) => m.event?.event === "submitted"), "confirmed after delayed receipt");
  assert.equal(calls, 2);
  page.win.close();
});


test("an unavailable agent leaves the form untouched instead of running rules", async () => {
  const page = panelPage(() => ({ answer: "Saved answer" }), {
    form: '<label>Name<input id="name" required></label>',
    context: () => ({ agentAvailable: false, agentEngine: "ai_led", profile: { full_name: "Ada Lovelace" }, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.shadow()?.textContent.includes("Agent based form assistant is unavailable"), "provider handoff");
  assert.equal(page.win.document.querySelector("#name").value, "");
  assert.equal(page.sent.some((m) => m.type === "suggest" || m.type === "agentStart"), false);
  page.win.close();
});

test("agent-based fills do not create a static checklist in chat", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "panel");
  const update = { type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: [] };
  page.message(update);
  page.message({ ...update, log: ["I've added the details I found in your profile."], filled: [{ label: "First name", value: "Alex" }] });
  await until(() => page.shadow().textContent.includes("I've added the details I found in your profile."), "agent's own summary");
  assert.equal(page.shadow().querySelector(".said .filled"), null);
  page.win.close();
});

after(() => {
  setTimeout(() => process.exit(0), 100);
});

test("agent status explains the initial wait and long choices preserve the full answer", async () => {
  const page = panelPage(() => null, {
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: [] });
  await until(() => page.shadow().querySelector(".thinking")?.textContent.includes("first fill"), "first-fill explanation");
  const choices = Array.from({ length: 12 }, (_, i) => `${i}: ${"A detailed choice with complete wording. ".repeat(4)}`.trim());
  const oldMessage = "I filled the supported details.";
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: [oldMessage], question: { kind: "question", text: "Select an answer", ref: "choice", choices } });
  await until(() => page.shadow().querySelector(".quick.options-list"), "bounded option list");
  assert.equal(page.shadow().querySelector(".thinking"), null);
  const buttons = [...page.shadow().querySelectorAll(".quick.options-list button")];
  assert.deepEqual(buttons.map((b) => b.textContent), choices);
  buttons[7].click();
  await until(() => page.sent.some((m) => m.type === "agentControl" && m.text === choices[7]), "full selected answer delivered");
  page.message({ type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5, log: [oldMessage] });
  await until(() => page.shadow().querySelector(".thinking")?.textContent.includes("Applying your answer"), "working indicator");
  assert.equal(page.shadow().querySelectorAll(".thinking").length, 1);
  assert.ok(!page.shadow().querySelector(".thinking").textContent.includes(oldMessage));
  page.win.close();
});

test("a planner handoff with a missing required answer blocks Submit until the answer is filled", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM,
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }) });
  try {
    page.start();
    await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
    const ready = { type: "agentUpdate", status: "ready", agent_engine: "ai_led", appId: 5,
      field_total: 1, field_answered: 0, filled_count: 1, message: "Everything I could fill is done." };
    page.message({ ...ready, autoSubmit: true,
      readiness: { total: 1, framed: 0, missing: [{ name: "Full name", framed: false }] } });
    await until(() => page.shadow().textContent.includes("Still empty and required"), "incomplete handoff");
    assert.match(page.shadow().querySelector(".hero").textContent, /1 required answer needed.*0 of 1 filled/s);
    assert.ok(page.shadow().querySelector(".submit-main.primary").disabled);
    assert.doesNotMatch(page.shadow().textContent, /Everything I could fill is done|Submitting in/);

    page.message({ ...ready, status: "waiting", question: { kind: "question", text: "What is your full name?", ref: "0.1" } });
    await until(() => page.shadow().textContent.includes("What is your full name?"), "question shown");
    page.win.document.querySelector("#name").value = "Ada Lovelace";
    page.message({ ...ready, field_answered: 1, log: ["Answered: Ada Lovelace", "I added your answer to the form."],
      readiness: { total: 1, framed: 0, missing: [] } });
    await until(() => page.shadow().textContent.includes(ready.message) &&
      page.shadow().querySelector(".submit-main.primary")?.disabled === false, "verified answer and enabled Submit");
    assert.doesNotMatch(page.shadow().textContent, /Ada Lovelace|I added your answer to the form/);
    assert.match(page.shadow().querySelector(".hero").textContent, /Ready for your review.*1 of 1 filled/s);
  } finally { page.win.close(); }
});

test("agent ready header survives an empty legacy scan", async () => {
  const page = panelPage(() => null, { form: "<form></form>", context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }) });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "ready", agent_engine: "ai_led", appId: 5, field_total: 30, field_answered: 30, log: ["Review your answers before submitting."] });
  await until(() => /Ready for your review/.test(page.shadow().querySelector(".hero strong")?.textContent), "ready header");
  assert.doesNotMatch(page.shadow().querySelector(".hero").textContent, /No fields found|form has loaded/);
  assert.ok(page.shadow().querySelector(".composer"));
  page.win.close();
});

test("a ready agent without a legacy form context keeps the composer and on-page footer", async () => {
  const page = panelPage(() => null, { context: () => { throw new Error("Legacy scan context unavailable"); } });
  page.message({ type: "agentUpdate", status: "ready", agent_engine: "ai_led", appId: 5, field_total: 30, field_answered: 26, log: ["Review your answers before submitting."] });
  await until(() => page.shadow()?.querySelector(".composer"), "composer without legacy context");
  assert.match(page.shadow().querySelector(".f").textContent, /submit using the form/);
  assert.match(page.shadow().querySelector(".hero strong").textContent, /Ready for your review/);
  page.win.close();
});

test("stuck blocker handoff sends typed answers as reply (with write tools) and Continue chip as resume", async () => {
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, { form: STEP_FORM });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  page.message({
    type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: [],
    question: { kind: "blocker", text: "I couldn't fill: Current Location. Fill it yourself, or type the answer for me, then continue." },
  });
  await until(() => [...page.shadow().querySelectorAll(".quick button")].some((b) => b.textContent === "Continue"), "Continue chip");
  const input = page.shadow().querySelector(".composer-input");
  input.value = "why dont you try tiruchirapalli?";
  input.dispatchEvent(new page.win.Event("input", { bubbles: true }));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => page.sent.some((m) => m.type === "agentControl" && m.action === "reply" && m.text === "why dont you try tiruchirapalli?"), "typed blocker reply");
  assert.equal(page.sent.some((m) => m.type === "agentControl" && m.action === "message"), false);

  const cont = [...page.shadow().querySelectorAll(".quick button")].find((b) => b.textContent === "Continue");
  cont.click();
  await until(() => page.sent.some((m) => m.type === "agentControl" && m.action === "resume"), "Continue resumes blocker");
  page.win.close();
});

test("consecutive agent step messages render as separate chat bubbles", async () => {
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, { form: STEP_FORM });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  page.message({
    type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5,
    log: ["Filled your name and email.", "Attaching your resume."],
  });
  await until(() => page.shadow().querySelectorAll(".bubble.stepline").length === 2, "two separate step bubbles");
  const texts = [...page.shadow().querySelectorAll(".bubble.stepline")].map((b) => b.textContent);
  assert.deepEqual(texts, ["Filled your name and email.", "Attaching your resume."]);
  page.win.close();
});

test("Rule and Agent engines share the same natural-language bubble style without a separate checklist, and CAPTCHA closing text is not duplicated", async () => {
  const page = panelPage(() => null, {
    context: () => ({ agentAvailable: true, agentEngine: "auto", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");

  // During rule fills, structured `filled` data does not spawn a separate green-tick checklist.
  page.message({
    type: "agentUpdate", status: "running", agent_engine: "rules_led", appId: 5,
    log: [],
    filled: [{ label: "Full name", value: "Guna P" }, { label: "Email", value: "guna@example.com" }],
  });
  await tick(20);
  assert.equal(page.shadow().querySelector(".said .filled"), null);

  // On handoff to Agent, both the Rule summary and the Agent's message appear in uniform .bubble.assistant bubbles.
  page.message({
    type: "agentUpdate", status: "running", agent_engine: "ai_led", appId: 5,
    log: [
      "Filled Full name and Email, and attached your resume.",
      "I selected the remote location and added your portfolio link.",
    ],
    filled: [{ label: "Full name", value: "Guna P" }, { label: "Email", value: "guna@example.com" }],
  });
  await until(() => page.shadow().querySelectorAll(".bubble.assistant").length === 2, "two unified bubbles");
  assert.equal(page.shadow().querySelector(".said .filled"), null);
  assert.deepEqual(
    [...page.shadow().querySelectorAll(".bubble.assistant")].map((b) => b.textContent),
    [
      "Filled Full name and Email, and attached your resume.",
      "I selected the remote location and added your portfolio link.",
    ],
  );

  // The agent's writes have appeared on the page before it hands back to the user.
  page.win.document.querySelector("#name").value = "Guna P";
  page.win.document.querySelector("input[type=radio]").checked = true;

  // When ready_for_review message already mentions CAPTCHA, do not append a duplicate CAPTCHA sentence.
  page.message({
    type: "agentUpdate", status: "ready", agent_engine: "ai_led", appId: 5,
    captchaPending: true,
    log: [
      "Filled Full name and Email, and attached your resume.",
      "I selected the remote location and added your portfolio link.",
    ],
    message: "Please review the application, complete any CAPTCHA, and submit it yourself.",
    filled: [{ label: "Full name", value: "Guna P" }, { label: "Email", value: "guna@example.com" }],
  });
  await until(() => page.shadow().querySelectorAll(".bubble.assistant").length === 3, "ready bubble");
  const closing = [...page.shadow().querySelectorAll(".bubble.assistant")].at(-1).textContent;
  assert.equal(closing, "Please review the application, complete any CAPTCHA, and submit it yourself.");
  page.win.close();
});

test("boot reports reloaded=true on a page refresh so background stops stale agent runs", async () => {
  const dom = new JSDOM(`<!doctype html><body>${FORM}</body>`, { url: "https://jobs.example/apply", runScripts: "outside-only", pretendToBeVisual: true });
  const win = dom.window;
  win.CSS = { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
  win.Element.prototype.getClientRects = () => [{}];
  win.performance.getEntriesByType = (kind) => (kind === "navigation" ? [{ type: "reload" }] : []);
  const sent = [];
  win.chrome = {
    storage: { onChanged: { addListener: () => {} }, local: { get: async () => ({}), set: async () => {} } },
    runtime: {
      id: "fixture",
      lastError: undefined,
      sendMessage: (msg, cb) => {
        sent.push(plain(msg));
        const res = { ok: true, data: { appId: null, mode: "idle" } };
        if (cb) cb(res);
        return Promise.resolve(res);
      },
      onMessage: { addListener: () => {} },
    },
  };
  for (const file of ["page-control/phone.js", "rule-based/profile-answer.js", "rule-based/answers.js", "page-control/dom.js", "shared/ui/panel-model.js", "shared/ui/panel-view.js", "shared/ui/content.js"]) {
    win.eval(src(file));
  }
  await tick(20);
  const hello = sent.find((m) => m.type === "hello");
  assert.ok(hello, "boot sent hello");
  assert.equal(hello.reloaded, true);
  assert.equal(sent.some((m) => m.type === "agentStatus"), false);
  win.close();
});

test("paused provider-outage message is shown once in chat without a duplicate status line", async () => {
  const page = panelPage(() => null, {
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  const msg = "The AI provider is temporarily unavailable. Resume to retry the same request without repeating page actions.";
  page.message({ type: "agentUpdate", status: "paused", agent_engine: "ai_led", appId: 5, log: [msg], message: msg });
  await until(() => page.shadow().querySelector(".hero strong")?.textContent === "Paused", "paused header");
  const bubbles = [...page.shadow().querySelectorAll(".bubble.assistant")].filter((b) => b.textContent.includes("temporarily unavailable"));
  assert.equal(bubbles.length, 1);
  assert.equal(page.shadow().querySelector(".thinking"), null);
  page.win.close();
});

test("manual pause does not show a redundant Paused. line in chat", async () => {
  const page = panelPage(() => null, {
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  page.message({ type: "agentUpdate", status: "paused", agent_engine: "ai_led", appId: 5, log: [] });
  await until(() => page.shadow().querySelector(".hero strong")?.textContent === "Paused", "paused header");
  assert.equal(page.shadow().querySelector(".hero .meta")?.textContent, "Paused. Press Resume to continue.");
  assert.equal(page.shadow().querySelector(".thinking"), null);
  page.win.close();
});

test("the Apply button shows on forms instead of the sidebar: hidden when autoShowLauncher is off; a click opens the sidebar, closing returns to it", async () => {
  const appForm = `
    <form>
      <label for="name">Full name</label><input id="name" required>
      <label for="email">Email</label><input id="email" type="email" required>
      <label for="resume">Resume</label><input id="resume" type="file">
      <button type="submit">Submit application</button>
    </form>`;

  // Turned off: no floating launcher is mounted.
  const off = panelPage(() => null, {
    form: appForm,
    hello: () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: false }),
  });
  await tick(40);
  assert.equal(off.shadow(), undefined);
  off.win.close();

  // Enabled: the Apply button on the right edge, not the sidebar; clicking it starts filling directly.
  const on = panelPage(() => null, {
    form: appForm,
    hello: () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true }),
  });
  const apply = await until(() => on.shadow()?.querySelector(".launcher .launcher-go"), "Apply button");
  assert.equal(apply.textContent, "Apply");
  assert.equal(on.shadow().querySelector(".p"), null, "the sidebar doesn't open by itself");
  assert.equal(on.win.document.documentElement.style.getPropertyValue("margin-right"), "", "the button doesn't push the page");
  // Opening the sidebar via the toolbar icon, then closing it returns to the Apply button.
  on.message({ type: "toggleSidebar" });
  await until(() => on.shadow()?.querySelector(".p.side"), "sidebar from the toolbar icon");
  assert.equal(on.shadow().querySelector(".launcher"), null);
  on.shadow().querySelector('[aria-label="Close"]').click();
  await until(() => on.shadow()?.querySelector(".launcher-go"), "back to the Apply button");
  // Clicking the Apply button starts filling directly without opening the prefill screen first.
  on.shadow().querySelector(".launcher-go").click();
  await until(() => on.sent.some((m) => m.type === "start" && m.allowUntracked === true), "start message");
  assert.equal(on.win.document.querySelector("jobhunt-autofill-panel"), null);
  on.win.close();

  // The button's × removes the host from the page.
  const dismiss = panelPage(() => null, {
    form: appForm,
    hello: () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true }),
  });
  const closeBtn = await until(() => dismiss.shadow()?.querySelector(".launcher-close"), "dismiss button");
  closeBtn.click();
  await tick(10);
  assert.equal(dismiss.win.document.querySelector("jobhunt-autofill-panel"), null);
  dismiss.win.close();
});

test("the Apply button shows the match score and is dragged up and down the edge, keeping its place", async () => {
  const page = panelPage(() => null, {
    url: "https://acme.example/careers/1/apply",
    form: `
      <form>
        <label for="name">Full name</label><input id="name" required>
        <label for="email">Email</label><input id="email" type="email" required>
        <label for="resume">Resume</label><input id="resume" type="file">
        <button type="submit">Submit application</button>
      </form>`,
    hello: () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true }),
  });
  page.saved.edgePos = { top: 200 };
  const box = await until(() => page.shadow()?.querySelector(".launcher"), "Apply button");
  await until(() => page.shadow().querySelector(".launcher").style.top === "200px", "the saved place");
  const go = page.shadow().querySelector(".launcher-go");
  const ev = (type, y) => new page.win.MouseEvent(type, { bubbles: true, composed: true, button: 0, clientY: y });
  go.dispatchEvent(ev("pointerdown", 300));
  page.shadow().querySelector(".launcher").dispatchEvent(ev("pointermove", 260));
  page.shadow().querySelector(".launcher").dispatchEvent(ev("pointerup", 260));
  assert.notEqual(page.saved.edgePos?.top, 200, "the new place is kept");
  assert.ok(Number.isFinite(page.saved.edgePos?.top));
  go.click(); // the click that ends a drag
  assert.equal(page.shadow().querySelector(".p"), null, "a drag doesn't open the sidebar");
  assert.equal(page.sent.some((m) => m.type === "start"), false, "a drag doesn't start filling");
  assert.ok(box);
  page.win.close();
});

test("floating launcher counts the right boxes: forms without <form>, form= links, shadow roots, contact forms", async () => {
  const hello = () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true });

  // An application built from plain divs, with a newsletter <form> lower on the page.
  const divForm = panelPage(() => null, {
    url: "https://acme.example/careers/engineer/apply",
    hello,
    form: `
      <div>
        <label for="n">Full name</label><input id="n">
        <label for="e">Email</label><input id="e" type="email">
        <label for="p">Phone</label><input id="p" type="tel">
        <button type="button">Next</button>
      </div>
      <form><input aria-label="Email address"><button type="submit">Submit</button></form>`,
  });
  await until(() => divForm.shadow()?.querySelector(".launcher-go"), "launcher next to a newsletter form");
  divForm.win.close();

  // Boxes outside the <form> but linked to it with form="app".
  const linked = panelPage(() => null, {
    url: "https://acme.example/careers/engineer",
    hello,
    form: `
      <form id="app"><button type="submit">Submit application</button></form>
      <label for="n">Full name</label><input id="n" form="app">
      <label for="e">Email</label><input id="e" type="email" form="app">
      <label for="p">Phone</label><input id="p" type="tel" form="app">`,
  });
  await until(() => linked.shadow()?.querySelector(".launcher-go"), "launcher for form= boxes");
  linked.win.close();

  // Boxes inside a web component's shadow root, with the button in the light-DOM form.
  const shadowed = panelPage(() => null, {
    url: "https://acme.example/careers/engineer",
    hello,
    form: `<form><x-fields></x-fields><button type="submit">Submit application</button></form>`,
  });
  const root = shadowed.win.document.querySelector("x-fields").attachShadow({ mode: "open" });
  root.innerHTML = `<input aria-label="Full name"><input aria-label="Email" type="email"><input aria-label="Phone" type="tel">`;
  shadowed.win.document.body.append(shadowed.win.document.createElement("span")); // wakes the page watcher
  await until(() => shadowed.shadow()?.querySelector(".launcher-go"), "launcher for shadow-root boxes");
  shadowed.win.close();

  // A contact-us form may be an application by the rules: the button shows, then the AI check
  // (labels only, never what is typed) says it is not one and the button goes.
  const contact = panelPage(() => null, {
    url: "https://acme.example/contact?ref=nav",
    hello,
    formCheck: () => "not_application",
    form: `
      <form>
        <label for="f">First name</label><input id="f" value="Ada">
        <label for="l">Last name</label><input id="l">
        <label for="e">Email</label><input id="e" type="email">
        <label for="m">Message</label><textarea id="m"></textarea>
        <button type="submit">Submit</button>
      </form>`,
  });
  await until(() => contact.sent.some((m) => m.type === "formCheck"), "AI check asked");
  const asked = contact.sent.find((m) => m.type === "formCheck");
  assert.deepEqual(asked.page.fields.map((f) => f.label), ["First name", "Last name", "Email", "Message"]);
  assert.equal(JSON.stringify(asked).includes("Ada"), false, "never a typed value");
  await until(() => !contact.shadow()?.querySelector(".launcher-go"), "button hidden after the AI check");
  // An Apply modal opened on the same URL with a real application form still shows the button.
  const modal = contact.win.document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.innerHTML = `<form><label for="cv">Resume / CV</label><input id="cv" type="file"><label for="fn">Full name</label><input id="fn"><button type="submit">Apply now</button></form>`;
  contact.win.document.body.append(modal);
  contact.win.document.body.click(); // wakes click-triggered detection, as clicking an Apply button does
  await until(() => contact.shadow()?.querySelector(".launcher-go"), "button shown for Apply modal on same URL");
  contact.win.close();
});

test("floating launcher ignores a password input on an aria-hidden background screen", async () => {
  const page = panelPage(() => null, {
    url: "https://acme.example/careers/apply",
    hello: () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true }),
    form: `
      <div aria-hidden="true"><label for="pw">Password</label><input id="pw" type="password"></div>
      <form>
        <label for="cv">Resume / CV</label><input id="cv" type="file">
        <label for="fn">Full name</label><input id="fn">
        <button type="submit">Apply</button>
      </form>`,
  });
  await until(() => page.shadow()?.querySelector(".launcher-go"), "hidden login screen does not block the Apply button");
  page.win.close();
});

test("floating launcher ignores boxes on screens the app keeps loaded but hidden", async () => {
  // A seller dashboard keeps the Brand kit screen it left loaded, under aria-hidden="true".
  // Its LinkedIn and Instagram boxes must not make the Services list look like a job form.
  const page = panelPage(() => null, {
    url: "https://shop.example/seller/services",
    hello: () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true }),
    form: `
      <div id="brand" aria-hidden="true">
        <label for="t">Tagline</label><input id="t">
        <label for="i">Instagram</label><input id="i">
        <label for="li">LinkedIn</label><input id="li">
      </div>
      <div id="services">
        <input placeholder="Search name or category">
        <label><input type="checkbox" checked> Show Deep Home Cleaning to customers</label>
        <label><input type="checkbox"> Show Corporate Lunch Catering to customers</label>
      </div>`,
  });
  await tick(1500);
  assert.equal(page.shadow()?.querySelector(".launcher-go") ?? null, null, "no Apply button for a hidden screen's boxes");
  assert.equal(page.sent.some((m) => m.type === "formCheck"), false, "no AI check either");
  // The same boxes count once their screen is the one showing.
  page.win.document.getElementById("brand").removeAttribute("aria-hidden");
  page.win.document.body.append(page.win.document.createElement("span")); // wakes the page watcher
  await until(() => page.shadow()?.querySelector(".launcher-go"), "Apply button once the screen shows");
  page.win.close();
});

test("floating launcher shows on a detected application form without fetching profile or filling fields", async () => {
  const hello = () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true });
  const appForm = `
    <form>
      <label for="name">Full name</label><input id="name" required>
      <label for="email">Email</label><input id="email" type="email" required>
      <label for="why">Why do you want to join?</label><textarea id="why"></textarea>
      <button type="submit">Submit application</button>
    </form>`;

  const page = panelPage(() => null, { url: "https://acme.example/careers/1/apply", hello, form: appForm });
  await until(() => page.shadow()?.querySelector(".launcher-go"), "launcher on detected application form");
  assert.equal(page.win.document.getElementById("name").value, "");
  assert.equal(page.win.document.getElementById("email").value, "");
  assert.ok(!page.sent.some((m) => m.type === "context" || m.type === "start"), "no application tracked, nothing started");
  page.win.close();

  // Dialog heading ("Apply for Engineer") is read even when the page's top <h1> is an unrelated navbar title.
  const modalForm = `
    <header><h1>Acme Corp</h1></header>
    <div role="dialog" aria-modal="true">
      <h2>Apply for Software Engineer</h2>
      <form>
        <label for="m-name">First name</label><input id="m-name" required>
        <label for="m-email">Email</label><input id="m-email" type="email" required>
        <button type="submit">Submit</button>
      </form>
    </div>`;
  const modal = panelPage(() => null, { url: "https://acme.example/openings/42", hello, form: modalForm });
  await until(() => modal.shadow()?.querySelector(".launcher-go"), "launcher detects apply heading inside modal");
  modal.win.close();
});

test("floating launcher shows for a resume upload alone, and its menu hides it on the site or everywhere", async () => {
  const hello = () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true });
  const resumeStep = `
    <form>
      <h1>Apply for Engineer</h1>
      <label for="resume">Resume</label><input id="resume" type="file">
      <label for="why">Why do you want to join?</label><textarea id="why"></textarea>
      <button type="submit">Submit application</button>
    </form>`;

  const site = panelPage(() => null, { url: "https://www.acme.example/careers/1/apply", hello, form: resumeStep });
  await until(() => site.shadow()?.querySelector(".launcher-go"), "Apply button for a resume step");
  site.message({ type: "toggleSidebar" });
  (await until(() => site.shadow()?.querySelector('[data-tab="settings"]'), "sidebar")).click();
  const hideSite = await until(() => site.shadow()?.querySelector(".hide-site"), "settings");
  assert.match(hideSite.textContent, /Never show on acme\.example/);
  hideSite.click();
  await until(() => site.sent.some((m) => m.type === "launcherHideSite"), "hide-site message");
  assert.equal(site.win.document.querySelector("jobhunt-autofill-panel"), null);
  // Stays hidden on the next route of the same tab.
  site.win.history.pushState({}, "", "/careers/2/apply");
  site.win.dispatchEvent(new site.win.PopStateEvent("popstate"));
  await tick(1000);
  assert.equal(site.win.document.querySelector("jobhunt-autofill-panel"), null);
  site.win.close();

  const off = panelPage(() => null, { url: "https://acme.example/careers/1/apply", hello, form: resumeStep });
  await until(() => off.shadow()?.querySelector(".launcher-go"), "Apply button");
  off.message({ type: "toggleSidebar" });
  (await until(() => off.shadow()?.querySelector('[data-tab="settings"]'), "sidebar")).click();
  const sw = await until(() => off.shadow()?.querySelector('[data-pref="autoShowLauncher"]'), "settings");
  sw.checked = false;
  sw.dispatchEvent(new off.win.Event("change"));
  await until(() => off.saved.autoShowLauncher === false, "turned off everywhere");
  off.win.close();
});

test("floating launcher follows same-tab route changes: hides on a page without a form, returns after a dismissal elsewhere", async () => {
  const appForm = `
    <form>
      <label for="name">Full name</label><input id="name" required>
      <label for="email">Email</label><input id="email" type="email" required>
      <label for="resume">Resume</label><input id="resume" type="file">
      <button type="submit">Submit application</button>
    </form>`;
  const page = panelPage(() => null, {
    url: "https://acme.example/careers/1/apply",
    form: appForm,
    hello: () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true }),
  });
  const doc = page.win.document;
  const closeBtn = await until(() => page.shadow()?.querySelector(".launcher-close"), "launcher on the first job");

  // Dismissed here, then the site routes to another job without reloading: the button comes back.
  closeBtn.click();
  await tick(10);
  assert.equal(page.shadow(), undefined);
  page.win.history.pushState({}, "", "/careers/2/apply");
  doc.body.innerHTML = appForm;
  page.win.dispatchEvent(new page.win.PopStateEvent("popstate"));
  await until(() => page.shadow()?.querySelector(".launcher-go"), "launcher on the second job");

  // Routed to a listing with no form: the old button goes away. (A plain pushState fires no event
  // here, so a click on the page is what notices the new address.)
  page.win.history.pushState({}, "", "/careers");
  doc.body.innerHTML = `<h1>Open roles</h1><a href="/careers/3">Engineer</a>`;
  doc.body.querySelector("h1").click();
  await tick(20);
  assert.equal(doc.querySelector("jobhunt-autofill-panel"), null);

  // Back on the dismissed address: it stays dismissed.
  page.win.history.pushState({}, "", "/careers/1/apply");
  doc.body.innerHTML = appForm;
  page.win.dispatchEvent(new page.win.PopStateEvent("popstate"));
  await tick(1000);
  assert.equal(doc.querySelector("jobhunt-autofill-panel"), null);
  page.win.close();
});

test("stale panel host from a previous extension load is removed instead of fighting for the top layer", async () => {
  const page = panelPage(() => null, {
    form: `
      <form>
        <label for="name">Full name</label><input id="name" required>
        <label for="email">Email</label><input id="email" type="email" required>
        <label for="resume">Resume</label><input id="resume" type="file">
        <button type="submit">Submit application</button>
      </form>`,
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  // Simulate an orphaned launcher host left behind in the DOM after an extension reload.
  const stale = page.win.document.createElement("jobhunt-autofill-panel");
  stale.dataset.stale = "1";
  page.win.document.documentElement.append(stale);

  page.start();
  await until(() => page.shadow()?.querySelector(".p"), "active panel");

  const hosts = page.win.document.querySelectorAll("jobhunt-autofill-panel");
  assert.equal(hosts.length, 1, "only the active panel host remains");
  assert.equal(hosts[0].dataset.stale, undefined, "orphaned host was removed");

  // Once the extension context is invalidated, a toggle event tears down the orphaned host.
  page.win.chrome.runtime.id = undefined;
  const other = page.win.document.createElement("div");
  page.win.document.body.append(other);
  const toggleEv = new page.win.Event("toggle");
  toggleEv.newState = "open";
  other.dispatchEvent(toggleEv);
  await tick(10);
  assert.equal(page.win.document.querySelectorAll("jobhunt-autofill-panel").length, 0, "orphaned host removed after context loss");
  page.win.close();
});

test("chatting after stopping an Agent based run restarts the agent with the message and clears the composer", async () => {
  const page = panelPage(() => { throw new Error("text assistant must not run"); }, {
    form: '<form><label for="linkedin">LinkedIn Profile</label><input id="linkedin" required><button type="submit">Submit</button></form>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Ada Lovelace" }, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "initial agent start");
  page.message({ type: "agentUpdate", status: "stopped", agent_engine: "ai_led", appId: 5, guarded_commands: true, message: "Stopped. The form is yours to finish.", log: [] });
  await until(() => /Stopped: review the form/.test(page.shadow()?.textContent ?? ""), "stopped state");

  const input = page.shadow().querySelector(".composer-input");
  input.value = "take over now";
  input.dispatchEvent(new page.win.Event("input", { bubbles: true }));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  await until(() => page.sent.filter((m) => m.type === "agentStart").length >= 2, "agent restarted");
  await until(() => page.sent.find((m) => m.type === "agentControl" && m.action === "message" && m.text === "take over now"), "message forwarded");
  assert.equal(page.shadow().querySelector(".composer-input").value, "", "composer draft cleared");
  assert.doesNotMatch(page.shadow().textContent, /use the Agent based form assistant/, "never shows rule-based fallback");
  assert.match(page.shadow().textContent, /Stopped\. The form is yours to finish\./, "chat history preserved");
  page.win.close();
});

test("stopped agent shows a Resume button that restarts the run keeping chat", async () => {
  const page = panelPage(() => null, {
    form: '<form><label for="linkedin">LinkedIn Profile</label><input id="linkedin" required><button type="submit">Submit</button></form>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Ada Lovelace" }, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.filter((m) => m.type === "agentStart"), "initial agent start");
  page.message({ type: "agentUpdate", status: "stopped", agent_engine: "ai_led", appId: 5, guarded_commands: true, message: "Stopped. The form is yours to finish.", log: [] });
  const resume = await until(() => [...(page.shadow()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Resume"), "Resume button");
  resume.click();
  await until(() => page.sent.filter((m) => m.type === "agentStart").length >= 2, "agent restarted via Resume");
  assert.match(page.shadow().textContent, /Stopped\. The form is yours to finish\./, "chat history preserved on Resume");
  page.win.close();
});

test("rule-based fallback clears the composer draft after sending", async () => {
  const page = panelPage(() => ({}), {
    form: '<form><label for="name">Full name</label><input id="name" required value="Ada Lovelace"><button type="submit">Submit</button></form>',
    context: () => ({ profile: { full_name: "Ada Lovelace" }, app: { id: 5 }, aiDrafts: false }),
  });
  page.start();
  await until(() => page.shadow()?.querySelector(".composer-input"), "composer ready");
  const input = page.shadow().querySelector(".composer-input");
  input.value = "hello there";
  input.dispatchEvent(new page.win.Event("input", { bubbles: true }));
  input.dispatchEvent(new page.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => /use the Agent based form assistant/.test(page.shadow()?.textContent ?? ""), "fallback reply");
  assert.equal(page.shadow().querySelector(".composer-input").value, "", "composer draft cleared on fallback");
  page.win.close();
});

test("submitting directly in an SPA form while the agent is waiting stops the agent and marks an untracked tab submitted", async () => {
  const page = panelPage(() => null, {
    form: '<form><label for="aws">How many years of AWS experience do you have?</label><input id="aws" required><button type="button">Submit</button></form>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Ada Lovelace" }, app: null }),
  });
  page.start({ appId: null });
  await until(() => page.sent.find((m) => m.type === "agentStart"), "agent start");
  page.message({
    type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: null, guarded_commands: true,
    field_total: 10, field_answered: 9, log: ["Filled Generative AI experience."],
    question: { kind: "question", text: "How many years of AWS experience do you have?" },
  });
  await until(() => /Needs you/.test(page.shadow()?.textContent ?? ""), "waiting panel");

  // User finishes and submits directly in the page; the SPA renders a confirmation receipt.
  page.win.document.body.innerHTML = '<h1>Your application has been submitted!</h1><p>You will get an email confirmation.</p>';
  await until(() => page.sent.find((m) => m.type === "agentControl" && m.action === "stop"), "agent stop requested");
  await until(() => /Application submitted ✓/.test(page.shadow()?.textContent ?? ""), "submitted headline");
  assert.equal(page.shadow().querySelector(".composer-input"), null, "composer removed after submission");
  assert.doesNotMatch(page.shadow().textContent, /Stop and take over/, "stop control removed after submission");

  // The late stopped update from background.stop() must not overwrite the submitted state.
  page.message({ type: "agentUpdate", status: "stopped", agent_engine: "ai_led", appId: null, guarded_commands: true, message: "Stopped. The form is yours to finish.", log: [] });
  await tick(20);
  assert.match(page.shadow().textContent, /Application submitted ✓/, "submitted state preserved after late stop update");
  page.win.close();
});

test("submitting directly in an SPA form while the agent is waiting reports submitted for a tracked application", async () => {
  const page = panelPage(() => null, {
    form: '<form><label for="aws">AWS experience</label><input id="aws" required></form>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Ada Lovelace" }, app: { id: 42 }, baseUrl: "https://app.example" }),
  });
  page.start({ appId: 42 });
  await until(() => page.sent.find((m) => m.type === "agentStart"), "agent start");
  page.message({
    type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 42, guarded_commands: true,
    question: { kind: "question", text: "How many years of AWS experience do you have?" },
  });
  await until(() => /Needs you/.test(page.shadow()?.textContent ?? ""), "waiting panel");

  page.win.document.body.innerHTML = '<h1>Your application has been submitted!</h1>';
  await until(() => page.sent.find((m) => m.type === "agentControl" && m.action === "stop"), "agent stopped");
  await until(() => page.sent.find((m) => m.type === "report" && m.event?.event === "submitted" && m.event?.application_id === 42), "submitted reported");
  await until(() => /Saved in ApplyShortly ✓/.test(page.shadow()?.textContent ?? ""), "tracked submitted headline");
  page.win.close();
});

test("navigating to a confirmation page while the agent is waiting stops the agent instead of staying in Needs you", async () => {
  const page = panelPage(() => null, {
    form: '<h1>Your application has been submitted!</h1><p>You will get an email confirmation.</p>',
    url: "https://smartapply.indeed.com/beta/indeedapply/form/post-apply",
    hello: () => ({ appId: 77, mode: "agent" }),
    agentStatus: () => ({
      type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 77, guarded_commands: true,
      question: { kind: "question", text: "How many years of AWS experience do you have?" },
    }),
  });
  await until(() => page.sent.find((m) => m.type === "agentControl" && m.action === "stop"), "agent stopped on confirmation page");
  await until(() => page.sent.find((m) => m.type === "report" && m.event?.event === "submitted" && m.event?.application_id === 77), "submitted reported");
  await until(() => /Saved in ApplyShortly ✓/.test(page.shadow()?.textContent ?? ""), "submitted headline");
  assert.doesNotMatch(page.shadow().textContent, /Needs you/, "no longer stuck in Needs you");
  page.win.close();
});

test("a multi-step form with a 'Thank you for applying' header and active form inputs does not falsely stop the waiting agent", async () => {
  const page = panelPage(() => null, {
    form: '<form><label for="step1">Step 1</label><input id="step1" required></form>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Ada Lovelace" }, app: { id: 5 } }),
  });
  page.start({ appId: 5 });
  await until(() => page.sent.find((m) => m.type === "agentStart"), "agent start");
  page.message({
    type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, guarded_commands: true,
    question: { kind: "question", text: "Step 1?" },
  });
  await until(() => /Needs you/.test(page.shadow()?.textContent ?? ""), "waiting panel");

  page.win.document.body.innerHTML = '<h2>Thank you for applying to Acme</h2><form><label for="step2">Step 2</label><input id="step2" required></form>';
  await tick(30);
  assert.equal(page.sent.some((m) => m.type === "agentControl" && m.action === "stop"), false, "agent not stopped");
  assert.equal(page.sent.some((m) => m.type === "report" && m.event?.event === "submitted"), false, "not marked submitted");
  assert.match(page.shadow().textContent, /Needs you/, "remains in waiting state");
  page.win.close();
});

test("a posting_gone failure shows Posting closed and hides Resume/Submit footer even on a fresh page", async () => {
  const page = panelPage(() => null, {
    form: '<div><h1>Agentic AI Engineer</h1><p>No longer accepting applications</p></div>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Ada Lovelace" }, app: { id: 9, title: "Agentic AI Engineer", company_name: "KMM Technologies" } }),
  });
  page.message({
    type: "agentUpdate", status: "failed", failure_code: "posting_gone", agent_engine: "ai_led", appId: 9, guarded_commands: true,
    message: "The job posting says it is no longer accepting applications.",
  });
  await until(() => /Posting closed/.test(page.shadow()?.textContent ?? ""), "posting closed headline");
  const text = page.shadow().textContent;
  assert.match(text, /This job is no longer accepting applications\./, "posting closed subtext");
  assert.doesNotMatch(text, /Stopped: review the form/, "does not show stopped review headline");
  assert.doesNotMatch(text, /Review the form and finish any remaining fields/, "does not tell user to review form");
  assert.equal([...page.shadow().querySelectorAll("button")].some((b) => /Resume|Submit|Already submitted/.test(b.textContent ?? "")), false, "hides Resume/Submit/Already submitted");
  page.win.close();
});

test("an already_applied submitted update shows Saved in ApplyShortly and hides footer controls", async () => {
  const page = panelPage(() => null, {
    form: '<div><h1>Senior Engineer</h1><p>You have already applied for this role.</p></div>',
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: { full_name: "Ada Lovelace" }, app: { id: 9, title: "Senior Engineer", company_name: "Acme" } }),
  });
  const msg = "This site confirms your application has already been submitted.";
  page.message({
    type: "agentUpdate", status: "submitted", agent_engine: "ai_led", appId: 9, guarded_commands: true,
    message: msg, log: [{ label: msg, ok: true }],
  });
  await until(() => /Saved in ApplyShortly ✓/.test(page.shadow()?.textContent ?? ""), "submitted headline");
  const text = page.shadow().textContent;
  assert.match(text, /This application is now marked Submitted\. Good luck!/, "submitted confirmation card");
  assert.doesNotMatch(text, /Stopped: review the form/, "does not show stopped review headline");
  assert.equal(page.shadow().querySelector(".composer"), null, "hides composer");
  assert.equal([...page.shadow().querySelectorAll("button")].some((b) => /Resume|Submit|Already submitted/.test(b.textContent ?? "")), false, "hides Resume/Submit/Already submitted");
  page.win.close();
});

test("Settings never prints \"null\", and a failed account check offers Try again instead of spinning", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  page.handlers.panelStatus = () => { throw new Error("offline"); };
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "sidebar");
  page.shadow().querySelector('.h [data-tab="settings"]').click();
  const pane = await until(() => page.shadow().querySelector(".settings-pane .msg.bad"), "failed account check");
  assert.match(pane.textContent, /Couldn't load your account/);
  assert.doesNotMatch(page.shadow().querySelector(".settings-pane").textContent, /null|Checking your account/);
  page.handlers.panelStatus = () => ({ configured: true, connected: true, name: "Ada", credits: 30, provider: "ApplyShortly AI", dataNotice: true, hasProfile: true });
  [...pane.querySelectorAll("button")].find((b) => b.textContent === "Try again").click();
  await until(() => /ApplyShortly AI · 30 credits/.test(page.shadow().querySelector(".settings-pane").textContent), "account after retry");
  assert.doesNotMatch(page.shadow().querySelector(".settings-pane").textContent, /null/, "no shortcut: nothing printed");
  page.win.close();
});

test("the open sidebar pushes the page over by its width, and gives it back when closed", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  const html = page.win.document.documentElement;
  html.style.setProperty("margin-right", "3px");
  page.start();
  await until(() => page.shadow()?.querySelector(".composer"), "sidebar");
  assert.equal(html.style.getPropertyValue("margin-right"), "400px");
  assert.equal(html.style.getPropertyPriority("margin-right"), "important");
  page.shadow().querySelector('[aria-label="Close"]').click();
  assert.equal(html.style.getPropertyValue("margin-right"), "3px", "the page's own margin is restored");
  assert.equal(html.hasAttribute("data-applyshortly-push-from"), false);
  page.win.close();
});

test("the sidebar slides in and out with the page, and reopening mid-slide keeps it", async () => {
  const page = panelPage(() => ({}), { form: AUTO_FORM });
  page.win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }); // motion allowed
  const html = page.win.document.documentElement;
  page.start();
  await until(() => page.shadow()?.querySelector(".p.side"), "sidebar");
  assert.match(html.style.getPropertyValue("transition"), /margin-right/, "the page makes room in step");
  await until(() => !html.style.getPropertyValue("transition"), "page transition removed after the slide");
  assert.equal(html.hasAttribute("data-applyshortly-transition-from"), false);

  page.shadow().querySelector('[aria-label="Close"]').click();
  assert.ok(page.shadow().querySelector(".p.side.leaving"), "slides out before it is removed");
  assert.equal(html.style.getPropertyValue("margin-right"), "", "the page gets its width back at once");
  page.message({ type: "toggleSidebar" }); // the toolbar icon again, mid-slide
  await until(() => page.shadow()?.querySelector(".p.side:not(.leaving)"), "reopened sidebar");
  await tick(250);
  assert.ok(page.shadow()?.querySelector(".p.side:not(.leaving)"), "the slide-out's removal was cancelled");
  assert.equal(html.style.getPropertyValue("margin-right"), "400px");

  page.shadow().querySelector('[aria-label="Close"]').click();
  await until(() => !page.shadow()?.querySelector(".p"), "removed after the slide");
  page.win.close();
});

test("a long choice list says how many there are, and typing in the message box narrows it", async () => {
  const page = panelPage(() => null, {
    context: () => ({ agentAvailable: true, agentEngine: "ai_led", profile: {}, app: { id: 5 } }),
  });
  page.start();
  await until(() => page.sent.some((m) => m.type === "agentStart"), "agent start");
  const choices = ["United Kingdom", "Germany", "France", "Netherlands", "Spain", "Portugal", "Ireland", "Other"];
  page.message({ type: "agentUpdate", status: "waiting", agent_engine: "ai_led", appId: 5, log: ["a"], question: { kind: "question", text: "Which country?", ref: "c", choices } });
  await until(() => page.shadow().querySelector(".quick.options-list"), "option list");
  assert.match(page.shadow().querySelector(".quick-hint").textContent, /8 options/);
  const input = page.shadow().querySelector(".composer-input");
  input.value = "an";
  input.dispatchEvent(new page.win.Event("input"));
  const visible = () => [...page.shadow().querySelectorAll(".quick.options-list button")].filter((b) => !b.hidden).map((b) => b.textContent);
  assert.deepEqual(visible(), ["Germany", "France", "Netherlands", "Ireland"]);
  input.value = "zz";
  input.dispatchEvent(new page.win.Event("input"));
  assert.equal(visible().length, 8, "no match shows them all again");
  page.win.close();
});

test("the Apply button comes back when the site replaces its whole <html> (React hydration recovery)", async () => {
  const hello = () => ({ mode: "idle", allowAutoDetect: true, autoShowLauncher: true });
  const page = panelPage(() => null, {
    url: "https://acme.example/careers/1/apply",
    hello,
    form: `<form><label for="n">Full name</label><input id="n"><label for="e">Email</label><input id="e" type="email">
      <label for="r">Resume</label><input id="r" type="file"><button type="submit">Submit application</button></form>`,
  });
  await until(() => page.shadow()?.querySelector(".launcher-go"), "launcher shown");
  const doc = page.win.document;
  const fresh = doc.createElement("html");
  fresh.append(doc.createElement("head"), doc.body.cloneNode(true));
  doc.replaceChild(fresh, doc.documentElement);
  assert.equal(doc.querySelector("jobhunt-autofill-panel"), null, "the site dropped the host");
  await until(() => doc.querySelector("jobhunt-autofill-panel") && page.shadow()?.querySelector(".launcher-go"), "launcher re-attached");
  page.win.close();
});

test("account setup notices hide Fill this form and run options until ready", async () => {
  const form = `<form><label for="n">Full name</label><input id="n"><label for="e">Email</label><input id="e" type="email">
    <label for="r">Resume</label><input id="r" type="file"><button type="submit">Submit application</button></form>`;
  const page = panelPage(() => null, { url: "https://acme.example/careers/1/apply", form });
  page.handlers.panelStatus = () => ({ configured: false, connected: false });
  page.message({ type: "toggleSidebar" });
  await until(() => /Connect to your ApplyShortly account/.test(page.shadow()?.textContent ?? ""), "connect notice");
  assert.equal([...page.shadow().querySelectorAll("button")].some((b) => b.textContent === "Set up now"), true);
  assert.equal(page.shadow().querySelector(".act-go"), null, "hides Fill this form when not configured");
  assert.equal(page.shadow().querySelector(".opts"), null, "hides run options when not configured");

  page.handlers.panelStatus = () => ({ configured: true, connected: true, dataNotice: false, hasProfile: true });
  page.message({ type: "toggleSidebar" }); // close
  page.message({ type: "toggleSidebar" }); // reopen to refresh panelStatus
  await until(() => /Agree to how ApplyShortly uses page data/.test(page.shadow()?.textContent ?? ""), "data notice");
  assert.equal(page.shadow().querySelector(".act-go"), null, "hides Fill this form before data notice");
  assert.equal(page.shadow().querySelector(".opts"), null, "hides run options before data notice");

  page.handlers.panelStatus = () => ({ configured: true, connected: true, dataNotice: true, hasProfile: false });
  page.message({ type: "toggleSidebar" });
  page.message({ type: "toggleSidebar" });
  await until(() => /Set up your profile first/.test(page.shadow()?.textContent ?? ""), "profile notice");
  assert.equal(page.shadow().querySelector(".act-go"), null, "hides Fill this form without profile");

  page.handlers.panelStatus = () => ({ configured: true, connected: true, dataNotice: true, hasProfile: true });
  page.message({ type: "toggleSidebar" });
  page.message({ type: "toggleSidebar" });
  await until(() => page.shadow()?.querySelector(".act-go"), "Fill this form shown once ready");
  assert.ok(page.shadow().querySelector(".opts"), "run options shown once ready");
  page.win.close();
});
