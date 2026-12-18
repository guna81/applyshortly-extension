// The job card on a job posting, end to end in jsdom: job-card.js + panel-view.js + content.js with a
// fake chrome runtime standing in for the background worker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { test } from "node:test";

const src = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const plain = (x) => JSON.parse(JSON.stringify(x));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const POSTING = {
  "@context": "https://schema.org", "@type": "JobPosting", title: "Senior Platform Engineer",
  hiringOrganization: { name: "Initrode" },
  description: "Responsibilities: own the settlement pipeline. Requirements: Python and Kafka in production. ".repeat(12),
};

const CARD = {
  job_id: 5, title: "Senior Platform Engineer", company: "Initrode", location: "Berlin", status: "provisional",
  scores: { final: 58, keyword: 58, embedding: null, llm: null, weights: {}, provisional: true },
  filter_reasons: [], matched_skills: ["Python"], missing_skills: ["Kubernetes"], fit_summary: null, seniority_fit: null,
  llm: "available", llm_scores_left: 4,
  profile: { name: "Ada Lovelace", headline: "Senior Engineer", years: 7, top_skills: ["Python", "Kafka"] },
  application: null, billing_enabled: true, credits: 2.5,
};

function jobPage({ hello = { mode: "idle", allowAutoDetect: false, jobCheck: true }, html } = {}) {
  const body = html ?? `<script type="application/ld+json">${JSON.stringify(POSTING)}</script><h1>Senior Platform Engineer</h1>`;
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, {
    url: "https://boards.greenhouse.io/initrode/jobs/42", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const win = dom.window;
  win.CSS = { escape: (s) => String(s) };
  win.Element.prototype.getClientRects = () => [{}];
  const attach = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function () { return attach.call(this, { mode: "open" }); };
  const sent = [];
  let onMessage;
  const handlers = {
    hello: () => hello,
    jobCheck: () => CARD,
    jobScore: () => ({ ...CARD, status: "scored", llm: "done", scores: { ...CARD.scores, final: 86, llm: 92, provisional: false }, fit_summary: "Strong Python and Kafka match." }),
    jobTailor: (msg) => ({ ...CARD, status: "scored", llm: "done", scores: { ...CARD.scores, final: 86 },
      application: { id: 9, status: "saved", tailored_summary: null, cover_letter: msg.kind === "coverLetter" ? "Dear Initrode team," : null,
        tailoring: { resume: null, resume_approved: false, profile_changed: false, has_work_history: true,
          cover_letter_approved: msg.kind === "coverLetter" && msg.action === "approve",
          cover_letter_warnings: msg.kind === "coverLetter" ? ["Not found in your resume or the job posting: Hooli."] : [] } } }),
    webSession: () => ({}),
  };
  const respond = async (msg) => {
    sent.push(plain(msg));
    try { return { ok: true, data: await handlers[msg.type]?.(msg) }; } catch (err) { return { ok: false, error: err.message, status: err.status }; }
  };
  win.chrome = {
    storage: { onChanged: { addListener() {} }, local: { get: async () => ({}), set: async () => {} } },
    runtime: {
      id: "fixture", lastError: undefined,
      sendMessage: (msg, cb) => (cb ? void respond(msg).then(cb) : respond(msg)),
      onMessage: { addListener: (fn) => { onMessage = fn; } },
    },
  };
  for (const name of ["page-control/phone.js", "rule-based/profile-answer.js", "rule-based/answers.js", "page-control/dom.js",
    "shared/ui/panel-model.js", "shared/ui/job-card.js", "shared/ui/panel-view.js", "shared/ui/content.js"]) win.eval(src(name));
  const shadow = () => win.document.querySelector("jobhunt-autofill-panel")?.shadowRoot;
  const message = (msg) => onMessage(msg, { id: "fixture" }, () => {});
  return { win, sent, shadow, handlers, message };
}

async function until(check, label, tries = 400) {
  for (let i = 0; i < tries; i++) {
    const value = check();
    if (value) return value;
    await tick(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("a job posting gets its match score, the card, and tailoring after a credit check", async () => {
  const page = jobPage();
  await until(() => page.sent.some((m) => m.type === "jobScore"), "scored");
  await tick(20);
  assert.equal(page.shadow()?.querySelector(".p") ?? null, null, "a job page shows nothing on the page until the toolbar icon is clicked");
  const check = page.sent.find((m) => m.type === "jobCheck");
  assert.equal(check.page.title, "Senior Platform Engineer");
  assert.equal(check.page.company, "Initrode");
  assert.match(check.page.description, /settlement pipeline/);
  assert.ok(page.sent.some((m) => m.type === "jobScore" && m.jobId === 5));

  // The toolbar icon opens the sidebar: the score right under the header, then the tabs.
  page.message({ type: "toggleSidebar" });
  const side = await until(() => page.shadow()?.querySelector(".p.side .match-num")?.textContent === "86%" && page.shadow().querySelector(".p.side"), "sidebar");
  const match = side.querySelector("details.match");
  assert.equal(match.querySelector(".match-num").textContent, "86%");
  assert.match(match.querySelector("summary").textContent, /Strong match/);
  assert.match(match.querySelector("summary").textContent, /Strong Python and Kafka match\./);
  assert.equal(match.open, false, "the details stay folded until asked");
  const tabs = [...side.querySelectorAll('[role="tab"]')];
  assert.deepEqual(tabs.map((t) => [t.textContent, t.getAttribute("aria-selected")]), [["Chat", "false"], ["Tailor", "true"]],
    "a job page with no form opens on Tailor");
  assert.equal(side.querySelector('.h [data-tab="settings"]').getAttribute("aria-pressed"), "false", "Settings opens from the header's gear");

  // Tailor starts with the user's profile, then the summary for this job; "Why" unfolds only the fit and the skills.
  const glance = side.querySelector(".tailor-pane .jc-glance");
  assert.equal(glance.getAttribute("aria-label"), "Your profile");
  assert.equal(glance.querySelector(".jc-avatar").textContent, "AL");
  assert.equal(glance.querySelector(".jc-who b").textContent, "Ada Lovelace");
  assert.equal(glance.querySelector(".jc-who small").textContent, "Senior Engineer · 7 yrs experience");
  assert.match(glance.querySelector(".jc-chips").textContent, /Python.*Kafka/);
  assert.match(glance.nextElementSibling.textContent, /Summary for this job/);
  match.open = true;
  match.dispatchEvent(new page.win.Event("toggle"));
  const why = match.querySelector(".jc");
  assert.doesNotMatch(why.textContent, /Your profile|Ada Lovelace|Cover letter/);

  // With no form on the page, Chat says where autofill starts; the Resume chip goes to Tailor.
  side.querySelector('[data-tab="chat"]').click();
  const chat = page.shadow().querySelector(".p.side");
  assert.equal(chat.querySelector(".tailor-pane"), null);
  assert.match(chat.querySelector(".act-note").textContent, /open the job's application form/);
  assert.equal(chat.querySelector('[data-opt="autoApply"]'), null, "run switches only where there is a form");
  assert.equal(chat.querySelector("details.match").open, true, "the details stay unfolded across tabs");
  page.shadow().querySelector('[data-tab="tailor"]').click();
  assert.equal(page.shadow().querySelector('[data-tab="tailor"]').getAttribute("aria-selected"), "true");

  // Tailoring holds the resume and cover letter. Generate writes straight away: no credits prompt.
  const tailor = page.shadow().querySelector(".tailor-pane .jc");
  assert.match(tailor.textContent, /Resume/);
  assert.doesNotMatch(page.shadow().querySelector(".tailor-pane").textContent, /2\.50|AI credits/, "no credit balance or credit warning on the Tailor tab");
  const write = [...tailor.querySelectorAll("button")].find((b) => b.textContent === "Write cover letter");
  write.click();
  assert.equal(page.shadow().querySelector(".jc-confirm"), null, "no credit check before writing");
  await until(() => page.shadow().querySelector(".jc-quote")?.textContent === "Dear Initrode team,", "cover letter");
  assert.deepEqual(page.sent.find((m) => m.type === "jobTailor"), { type: "jobTailor", jobId: 5, kind: "coverLetter", action: "generate" });
  // The letter's review warnings show in its row, before its actions.
  const warn = page.shadow().querySelector('.tailor-pane .jc-warn[aria-label="Check before using"]');
  assert.equal(warn?.textContent, "Not found in your resume or the job posting: Hooli.");
  assert.match(warn.closest(".jc-row").querySelector("b").textContent, /Cover letter/);
  assert.equal(page.shadow().querySelectorAll(".tailor-pane .jc-warn").length, 1, "only the letter has warnings");
  // A written letter is a draft until the user chooses it.
  const letterRow = warn.closest(".jc-row");
  assert.match(letterRow.textContent, /Draft\. Not used until you approve it\./);
  [...letterRow.querySelectorAll("button")].find((b) => b.textContent === "Use for this job").click();
  await until(() => /used where the form asks for one/.test(page.shadow().querySelector(".tailor-pane").textContent), "approved letter");
  assert.deepEqual(page.sent.filter((m) => m.type === "jobTailor").at(-1), { type: "jobTailor", jobId: 5, kind: "coverLetter", action: "approve" });
  assert.ok([...page.shadow().querySelectorAll(".tailor-pane button")].some((b) => b.textContent === "Don't use"));
  assert.ok([...page.shadow().querySelectorAll("button")].some((b) => b.textContent === "Edit on ApplyShortly"));

  // A second click on the toolbar icon closes the sidebar; a third opens it again.
  page.message({ type: "toggleSidebar" });
  assert.equal(page.shadow()?.querySelector(".p") ?? null, null, "the toolbar icon closes an open sidebar");
  page.message({ type: "toggleSidebar" });
  await until(() => page.shadow()?.querySelector(".p.side"), "reopened sidebar");
  await tick(50); // its settings and account finish loading before the page closes
  page.win.close();
});

test("a job page with no form shows Apply with its final score; a click starts the run that opens the form", async () => {
  const page = jobPage();
  let release;
  page.handlers.jobScore = async () => {
    await new Promise((r) => { release = r; });
    return { ...CARD, status: "scored", llm: "done", scores: { ...CARD.scores, final: 86, provisional: false } };
  };
  await until(() => release, "scoring started");
  assert.equal(page.shadow()?.querySelector(".launcher") ?? null, null, "the estimate doesn't show while the AI score is coming");
  release();
  const go = await until(() => page.shadow()?.querySelector(".launcher-go.job"), "Apply on the job page");
  assert.equal(go.textContent, "Apply86% match");
  assert.equal(go.getAttribute("aria-label"), "Apply, 86% match. Open this job's application form and fill it with ApplyShortly");
  assert.equal(page.shadow().querySelector(".p"), null);

  // × hides it on this page; the toolbar icon still opens the sidebar.
  page.shadow().querySelector(".launcher-close").click();
  assert.equal(page.shadow()?.querySelector(".launcher") ?? null, null);
  page.message({ type: "toggleSidebar" });
  await until(() => page.shadow()?.querySelector(".p.side"), "sidebar from the toolbar icon");
  page.message({ type: "toggleSidebar" });
  assert.equal(page.shadow()?.querySelector(".launcher") ?? null, null, "a hidden Apply stays hidden on this page");
  await tick(50);
  page.win.close();

  // A click starts the run (it opens the job's application form, then fills it).
  const again = jobPage();
  again.handlers.jobScore = () => ({ ...CARD, status: "scored", llm: "done", scores: { ...CARD.scores, final: 86, provisional: false } });
  (await until(() => again.shadow()?.querySelector(".launcher-go.job"), "Apply")).click();
  await until(() => again.sent.some((m) => m.type === "start" && m.allowUntracked), "run started");
  await tick(50);
  again.win.close();

  // On a page with both a job posting and an inline form, the button hides the provisional score
  // while AI scoring runs, and dismissing it with × keeps it hidden even after scoring finishes.
  let releaseBoth;
  const both = jobPage({
    html: `<script type="application/ld+json">${JSON.stringify(POSTING)}</script><h1>Senior Platform Engineer</h1><form><label for="cv">Resume / CV</label><input id="cv" type="file"><label for="fn">Full name</label><input id="fn"><button type="submit">Submit application</button></form>`,
    hello: { mode: "idle", allowAutoDetect: true, autoShowLauncher: true, jobCheck: true },
  });
  both.handlers.jobScore = async () => {
    await new Promise((r) => { releaseBoth = r; });
    return { ...CARD, status: "scored", llm: "done", scores: { ...CARD.scores, final: 86, provisional: false } };
  };
  const bothGo = await until(() => both.shadow()?.querySelector(".launcher-go"), "Apply on form+job page");
  await until(() => releaseBoth, "AI scoring in flight");
  assert.equal(both.shadow()?.querySelector(".launcher-pct") ?? null, null, "provisional score is hidden while AI score is in flight");
  assert.ok(bothGo);
  both.shadow().querySelector(".launcher-close").click();
  assert.equal(both.shadow()?.querySelector(".launcher") ?? null, null);
  releaseBoth();
  await tick(80);
  assert.equal(both.shadow()?.querySelector(".launcher") ?? null, null, "finishing AI scoring does not bring back a dismissed Apply button");
  both.message({ type: "toggleSidebar" });
  await until(() => both.shadow()?.querySelector(".p.side"), "sidebar opens");
  both.message({ type: "toggleSidebar" });
  assert.equal(both.shadow()?.querySelector(".launcher") ?? null, null, "closing sidebar does not bring back a dismissed Apply button");
  await tick(50);
  both.win.close();
});

test("a job outside the user's preferences shows no Apply on the job page", async () => {
  const page = jobPage();
  page.handlers.jobCheck = () => ({ ...CARD, status: "filtered", llm: "unavailable", filter_reasons: ["Location"] });
  await until(() => page.sent.some((m) => m.type === "jobCheck"), "checked");
  await tick(100);
  assert.equal(page.shadow()?.querySelector(".launcher") ?? null, null);
  page.win.close();
});

test("nothing is sent when the setting is off or the page isn't a posting", async () => {
  const off = jobPage({ hello: { mode: "idle", allowAutoDetect: true, jobCheck: false } });
  await tick(1600);
  assert.equal(off.sent.some((m) => m.type === "jobCheck"), false);
  off.win.close();

  const article = jobPage({ html: `<h1>How to apply for jobs</h1><article>${"Tips. ".repeat(300)}</article>` });
  await tick(1600);
  assert.equal(article.sent.some((m) => m.type === "jobCheck"), false);
  assert.equal(article.shadow(), undefined);
  article.win.close();
});

test("with the setting off, the popup's check opens the card for this page only", async () => {
  const page = jobPage({ hello: { mode: "idle", allowAutoDetect: true, jobCheck: false } });
  await tick(1400);
  assert.equal(page.sent.some((m) => m.type === "jobCheck"), false);
  page.message({ type: "jobCheckNow" });
  const card = await until(() => page.shadow()?.querySelector(".p .match-num")?.textContent === "86%" && page.shadow().querySelector("details.match[open]"), "opened card");
  assert.match(card.textContent, /Strong match/);
  assert.equal(page.sent.find((m) => m.type === "jobCheck").fresh, true);
  page.win.close();
});

test("a 404 from an older server stays quiet on auto-check and shows a clear message on manual check", async () => {
  const page = jobPage();
  page.handlers.jobCheck = () => {
    const err = new Error("Not Found");
    err.status = 404;
    throw err;
  };
  await until(() => page.sent.some((m) => m.type === "jobCheck"), "auto-check sent");
  await tick(50);
  // Opening the sidebar after a 404 auto-check should not show a "Not Found" banner.
  page.message({ type: "toggleSidebar" });
  const side = await until(() => page.shadow()?.querySelector(".p.side"), "sidebar");
  assert.equal(side.querySelector(".jc-err"), null);

  // Asking to check manually explains why instead of showing raw "Not Found" with Try again.
  page.message({ type: "jobCheckNow" });
  const errBox = await until(() => page.shadow()?.querySelector(".jc-err"), "manual check error");
  assert.match(errBox.textContent, /isn't available on this ApplyShortly server yet/i);
  assert.equal(errBox.querySelector("button"), null);
  page.win.close();
});

test("during a run, a question marks the Chat tab while Tailor is open, and a folded sidebar reopens on Chat", async () => {
  const dom = new JSDOM("<!doctype html><body><h1>Apply</h1></body>", {
    url: "https://boards.greenhouse.io/initrode/jobs/42/apply", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const win = dom.window;
  win.CSS = { escape: (s) => String(s) };
  win.Element.prototype.getClientRects = () => [{}];
  const attach = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function () { return attach.call(this, { mode: "open" }); };
  win.chrome = {
    runtime: { id: "fixture", sendMessage: async () => ({}) },
    storage: { onChanged: { addListener() {} }, local: { get: async () => ({}), set: async () => {} } },
  };
  for (const name of ["shared/ui/panel-model.js", "shared/ui/job-card.js", "shared/ui/panel-view.js"]) win.eval(src(name));
  const scored = { ...CARD, status: "scored", llm: "done", scores: { ...CARD.scores, final: 86, provisional: false } };
  const ctl = {
    state: { appId: 9, ctx: { app: { title: "Senior Platform Engineer", company_name: "Initrode" }, baseUrl: "" }, results: [] },
    agent: { status: "running", log: ["Filled Full name"], field_total: 9, field_answered: 3, filled_count: 3 },
    chat: { lines: [{ role: "assistant", text: "I filled 3 fields from your profile." }], draft: "", pending: false },
    job: { data: scored, status: "ready", busy: null, error: null },
    submittedReported: false, AUTO_APPLY_DELAY_S: 5,
    formDetected: () => true, send: async () => ({}), launch() {}, jobAct() {}, agentControl() {}, askAssistant() {},
  };
  const panel = win.JobHuntPanelView.create(ctl);
  const shadow = () => win.document.querySelector("jobhunt-autofill-panel")?.shadowRoot;
  const selected = () => shadow().querySelector('[role="tab"][aria-selected="true"]')?.dataset.tab;
  await panel.restore();
  panel.agent(true);

  // A run opens on Chat: its progress, the conversation, Pause pinned above the message box.
  await until(() => shadow()?.querySelector(".p.side"), "sidebar");
  assert.equal(selected(), "chat");
  assert.equal(shadow().querySelector(".match-num").textContent, "86%");
  assert.ok(shadow().querySelector(".run-hero"));
  assert.ok([...shadow().querySelectorAll(".act button")].some((b) => b.textContent === "Pause"));
  assert.ok(shadow().querySelector(".composer"));

  // Tailor holds only the tailoring; Chat's tab shows the agent still working.
  shadow().querySelector('[data-tab="tailor"]').click();
  assert.equal(selected(), "tailor");
  assert.ok(shadow().querySelector(".tailor-pane .jc"));
  assert.equal(shadow().querySelector(".act"), null);
  assert.equal(shadow().querySelector(".composer"), null);
  assert.ok(shadow().querySelector('[data-tab="chat"] .spin'));

  // A question while the user is on Tailor doesn't pull them away: Chat gets a dot.
  ctl.agent = { ...ctl.agent, status: "waiting", question: { kind: "question", text: "Notice period?" } };
  panel.agent(true);
  assert.equal(selected(), "tailor");
  assert.ok(shadow().querySelector('[data-tab="chat"] .dot'));

  // Closed, the next question reopens the sidebar straight on Chat.
  shadow().querySelector('[aria-label="Close"]').click();
  assert.equal(shadow()?.querySelector(".p") ?? null, null);
  ctl.agent = { ...ctl.agent, question: { kind: "question", text: "Willing to relocate?" } };
  panel.agent(true);
  assert.ok(shadow()?.querySelector(".p.side"));
  assert.equal(selected(), "chat");
  win.close();
});

test("a tracked job page with no form centers a status pill, title/company fallback, and stacked actions", async () => {
  const dom = new JSDOM("<!doctype html><head><title>Eton Technologies Private Limited</title></head><body><h1>Careers</h1></body>", {
    url: "https://eton.example/jobs/9", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const win = dom.window;
  win.CSS = { escape: (s) => String(s) };
  win.Element.prototype.getClientRects = () => [{}];
  const attach = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function () { return attach.call(this, { mode: "open" }); };
  win.chrome = {
    runtime: { id: "fixture", sendMessage: async () => ({}) },
    storage: { onChanged: { addListener() {} }, local: { get: async () => ({}), set: async () => {} } },
  };
  for (const name of ["shared/ui/panel-model.js", "shared/ui/job-card.js", "shared/ui/panel-view.js"]) win.eval(src(name));
  const sent = [];
  let launched = 0;
  let checked = 0;
  const panel = win.JobHuntPanelView.create({
    state: null, agent: null, job: null, chat: { lines: [], draft: "", pending: false },
    submittedReported: false, AUTO_APPLY_DELAY_S: 8,
    send: async (m) => {
      sent.push(m);
      if (m.type === "panelStatus") {
        return {
          configured: true, connected: true, dataNotice: true, hasProfile: true,
          app: { id: 9, title: "Senior Backend Engineer", company_name: "Eton Technologies Private Limited", status: "queued" },
        };
      }
      return {};
    },
    launch: () => { launched++; },
    jobAct: (kind) => { if (kind === "check") checked++; },
    formDetected: () => false,
    run() {}, agentControl() {}, askAssistant() {}, autoApply() {}, markSubmitted() {}, outlineTarget: (f) => f.el,
  });
  const shadow = () => win.document.querySelector("jobhunt-autofill-panel")?.shadowRoot;
  await panel.restore();
  panel.openSidebar();
  const pill = await until(() => shadow()?.querySelector(".pre-pill"), "tracked status pill");
  assert.equal(pill.textContent, "In ApplyShortly · Queued");
  assert.ok(shadow().querySelector(".body.prefill"));
  assert.equal(shadow().querySelector(".h .t b").textContent, "Senior Backend Engineer");
  assert.equal(shadow().querySelector(".h .t small").textContent, "Eton Technologies Private Limited");
  const buttons = [...shadow().querySelectorAll(".pre-acts button")];
  assert.deepEqual(buttons.map((b) => b.textContent), ["Check my match for this page", "Fill this page anyway", "Open in ApplyShortly"]);
  assert.ok(buttons[0].classList.contains("primary"));
  buttons[0].click();
  buttons[1].click();
  buttons[2].click();
  assert.equal(checked, 1);
  assert.equal(launched, 1);
  assert.ok(sent.some((m) => m.type === "openApplications"));
  win.close();
});
