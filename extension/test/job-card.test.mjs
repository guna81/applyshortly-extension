// The job card: which pages read as one job posting, what is sent from them, what the card shows,
// and the background's per-tab guard on the job a page acts on.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { JSDOM } from "jsdom";

import { jobApi, jobCardHandlers, pageUrl, tailorPath } from "../src/job-card-service.js";

const source = readFileSync(new URL("../src/shared/ui/job-card.js", import.meta.url), "utf8");

function page(html, url) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  dom.window.eval(source);
  return { J: dom.window.JobHuntJobCard, doc: dom.window.document };
}

const LONG = "We build payment services. ".repeat(10)
  + "Responsibilities: own the settlement pipeline. Requirements: 5+ years of Python and Kafka. "
  + "Qualifications: backend experience with distributed systems. Benefits: remote-friendly. ".repeat(3);

test("a JSON-LD JobPosting is a posting, with its own description and location", () => {
  const ld = {
    "@context": "https://schema.org", "@type": "JobPosting", title: "Senior Platform Engineer",
    hiringOrganization: { "@type": "Organization", name: "Initrode" },
    jobLocation: { "@type": "Place", address: { addressLocality: "Berlin", addressCountry: "DE" } },
    description: `<p>${LONG}</p><ul><li>Kafka</li></ul>`,
  };
  const { J, doc } = page(`<title>Careers</title><script type="application/ld+json">${JSON.stringify(ld)}</script><h1>Careers</h1><p>Short.</p>`,
    "https://boards.greenhouse.io/initrode/jobs/42");
  const job = J.readJobPage(doc, doc.location.href, { title: "Careers", company: "" });
  assert.equal(job.title, "Senior Platform Engineer");
  assert.equal(job.company, "Initrode");
  assert.equal(job.location, "Berlin, DE");
  assert.match(job.description, /Responsibilities: own the settlement pipeline/);
  assert.ok(!/</.test(job.description), "HTML is read as text");
  assert.equal(J.looksLikeJobPosting(job.signals), true);
});

test("a job board posting without JSON-LD needs a posting address and job sections", () => {
  const html = `<title>Platform Engineer | Initrode | LinkedIn</title><h1>Platform Engineer</h1>
    <div id="job-details">${LONG}</div><button>Easy Apply</button>`;
  const view = page(html, "https://www.linkedin.com/jobs/view/4012/");
  const job = view.J.readJobPage(view.doc, view.doc.location.href, { title: "Platform Engineer", company: "Initrode" });
  assert.equal(job.title, "Platform Engineer");
  assert.equal(job.signals.applyControl, true);
  assert.equal(view.J.looksLikeJobPosting(job.signals), true);

  // The same text on a search page without a job open is a list, not a posting.
  const list = page(html.replace("Easy Apply", "Search"), "https://www.linkedin.com/jobs/search/?keywords=python");
  const listed = list.J.readJobPage(list.doc, list.doc.location.href, {});
  assert.equal(list.J.looksLikeJobPosting(listed.signals), false);
  // With a job open beside the list, it is that job's posting.
  const open = page(html, "https://www.linkedin.com/jobs/search/?keywords=python&currentJobId=4012");
  assert.equal(open.J.looksLikeJobPosting(open.J.readJobPage(open.doc, open.doc.location.href, {}).signals), true);
});

test("articles, sign-in pages and generic titles are never sent", () => {
  const blog = page(`<title>How to apply for jobs</title><h1>How to apply for jobs</h1><article>${"Tips for your resume. ".repeat(60)}</article><a>Apply</a>`,
    "https://blog.example.com/posts/how-to-apply");
  assert.equal(blog.J.looksLikeJobPosting(blog.J.readJobPage(blog.doc, blog.doc.location.href, {}).signals), false);

  const login = page(`<h1>Platform Engineer</h1><p>Sign in to see this job.</p><input type="password"><button>Apply</button>`,
    "https://www.linkedin.com/jobs/view/4012/");
  assert.equal(login.J.looksLikeJobPosting(login.J.readJobPage(login.doc, login.doc.location.href, {}).signals), false);

  const careers = page(`<h1>Careers</h1><main>${LONG}</main><button>Apply</button>`, "https://acme.example/careers/123-eng");
  assert.equal(careers.J.looksLikeJobPosting(careers.J.readJobPage(careers.doc, careers.doc.location.href, {}).signals), false);
});

test("one key per job, whatever search or tracking parameters the address carries", () => {
  const { J } = page("", "https://x.test/");
  assert.equal(
    J.jobPageKey("https://www.linkedin.com/jobs/search/?keywords=python&currentJobId=4012&refId=abc"),
    J.jobPageKey("https://www.linkedin.com/jobs/search/?currentJobId=4012&keywords=kafka"),
  );
  assert.equal(J.jobPageKey("https://jobs.lever.co/acme/123/?utm_source=x#apply"), "https://jobs.lever.co/acme/123");
});

test("the card shows a score band, an estimate note and the tailoring state", () => {
  const { J } = page("", "https://x.test/");
  const data = {
    status: "provisional", llm: "cap_reached", scores: { final: 61.4 }, matched_skills: ["Python"], missing_skills: ["Go"],
    filter_reasons: [], fit_summary: null, billing_enabled: true, credits: 3.5,
    application: { id: 7, tailored_summary: "Builds payments.", cover_letter: null,
      tailoring: { resume: { summary: "x" }, resume_approved: false, profile_changed: true,
        resume_warnings: ["Not found in your resume: Kubernetes."], cover_letter_warnings: ["Stale: no letter now."],
        summary_warnings: ["Claims 9 years of experience; your profile says 7."] } },
  };
  const m = J.cardModel(data);
  assert.equal(m.score, 61);
  assert.equal(m.band, "Good match");
  assert.equal(m.estimate, true);
  assert.match(m.estimateNote, /AI reviews are used up/);
  assert.equal(m.resume, "draft");
  assert.equal(m.resumeStale, true);
  assert.equal(m.coverLetter, "");
  // Each draft's stored warnings sit beside it; a letter that isn't there has none to show.
  const plain = (x) => JSON.parse(JSON.stringify(x)); // the card's objects come from the page's window
  assert.deepEqual(plain(m.warnings), {
    resume: ["Not found in your resume: Kubernetes."],
    coverLetter: [],
    summary: ["Claims 9 years of experience; your profile says 7."],
  });
  // No letter yet; with one, its approval decides whether it is used.
  assert.equal(m.letter, "none");
  assert.equal(m.noWorkHistory, false);
  const withLetter = (tailoring) => J.cardModel({ ...data, application: { ...data.application, cover_letter: "Dear team,", tailoring } });
  assert.equal(withLetter({ cover_letter_approved: false }).letter, "draft");
  assert.equal(withLetter({ cover_letter_approved: true }).letter, "approved");
  assert.equal(withLetter({}).letter, "approved", "an older server's letters were always used");
  assert.equal(withLetter({ has_work_history: false }).noWorkHistory, true);
  const noHistory = J.errorText({ status: 409, message: "Add your work history to your profile first: …" });
  assert.equal(noHistory.action, "profile");
  // An older server sends no warnings.
  assert.deepEqual(plain(J.cardModel({ ...data, application: { ...data.application, tailoring: { resume: { summary: "x" } } } }).warnings),
    { resume: [], coverLetter: [], summary: [] });
  assert.equal(J.chipText(data), "61% match");
  assert.equal(J.chipText({ status: "filtered" }), "Not a fit");
  assert.equal(J.cardModel({ ...data, status: "scored", scores: { final: 80 } }).band, "Strong match");
});

test("card errors name what to do: credits, sign-in, retry", () => {
  const { J } = page("", "https://x.test/");
  assert.deepEqual({ ...J.errorText({ status: 402, code: "insufficient_credits" }) }, { text: "You're out of AI credits for tailoring.", action: "billing" });
  assert.equal(J.errorText({ status: 401 }).action, "settings");
  assert.equal(J.errorText({ status: 503 }).action, "retry");
  assert.equal(J.errorText({ status: 429 }).action, "retry");
  assert.deepEqual({ ...J.errorText({ status: 404, message: "Not Found" }) }, {
    text: "Job match checking isn't available on this ApplyShortly server yet.",
    action: null,
  });
  assert.deepEqual({ ...J.errorText({ status: 404, message: "Nothing tailored for this job yet." }) }, {
    text: "Nothing tailored for this job yet.",
    action: null,
  });
});

// ---- background half ----

function fakeChrome() {
  const session = new Map();
  globalThis.chrome = {
    tabs: { onRemoved: { addListener() {} } },
    storage: {
      session: {
        async get(key) { return session.has(key) ? { [key]: session.get(key) } : {}; },
        async set(items) { for (const [k, v] of Object.entries(items)) session.set(k, v); },
        async remove(key) { session.delete(key); },
      },
    },
  };
  return session;
}

function fakeBridge(calls, { app = null } = {}) {
  let application = app;
  return {
    async request(path, init = {}) {
      calls.push([init.method ?? "GET", path, init.body ? JSON.parse(init.body) : undefined]);
      if (path === "/api/extension/jobs/check") return { job_id: 5, application };
      if (path.endsWith("/application")) { application = { id: 9 }; return { job_id: 5, application }; }
      if (path.startsWith("/api/extension/jobs/")) return { job_id: 5, application };
      return {};
    },
    async fetchFile(path) { calls.push(["FILE", path]); return { name: "r.pdf", type: "application/pdf", base64: "" }; },
  };
}

test("a check sends the sender's own address and page, and the tab may act only on that job", async () => {
  fakeChrome();
  const calls = [];
  const b = fakeBridge(calls);
  const opened = [];
  const h = jobCardHandlers({ bridge: async () => b, getTab: async () => null, openWebsite: async (p) => opened.push(p) });
  const sender = { tab: { id: 3 }, url: "https://www.linkedin.com/jobs/view/4012/?trk=x#frag" };
  const page = { title: "Platform Engineer", company: "Initrode", description: "x".repeat(20000), url: "https://evil.test/" };
  await h.jobCheck({ page }, sender);
  const [method, path, body] = calls[0];
  assert.equal(`${method} ${path}`, "POST /api/extension/jobs/check");
  assert.equal(body.url, "https://www.linkedin.com/jobs/view/4012/?trk=x", "the sender's address, never the page's");
  assert.equal(body.description.length, 12000);
  assert.equal("application_id" in body, false);

  // Reloading the same page reads the stored job instead of sending the page again.
  calls.length = 0;
  await h.jobCheck({ page }, sender);
  assert.deepEqual(calls.map((c) => `${c[0]} ${c[1]}`), ["GET /api/extension/jobs/5"]);

  // Another job id from this tab is refused.
  await assert.rejects(h.jobScore({ jobId: 6 }, sender), /no longer on the page/);
  // Tailoring saves the job in Applications once, then writes.
  calls.length = 0;
  await h.jobTailor({ jobId: 5, kind: "coverLetter", action: "generate" }, sender);
  assert.deepEqual(calls.map((c) => `${c[0]} ${c[1]}`), [
    "GET /api/extension/jobs/5",
    "POST /api/extension/jobs/5/application",
    "POST /api/extension/applications/9/tailor/cover-letter",
    "GET /api/extension/jobs/5",
  ]);
  await h.jobOpenWebsite({ jobId: 5, target: "tailor" }, sender);
  assert.deepEqual(opened, [tailorPath(9)]);
  delete globalThis.chrome;
});

test("the tab's autofilled application goes with the check; other pages' never", async () => {
  fakeChrome();
  const calls = [];
  const h = jobCardHandlers({
    bridge: async () => fakeBridge(calls),
    getTab: async () => ({ appId: 11, origin: "https://acme.wd1.myworkdayjobs.com" }),
    openWebsite: async () => {},
  });
  await h.jobCheck({ page: { title: "Engineer" } }, { tab: { id: 1 }, url: "https://acme.wd1.myworkdayjobs.com/job/1" });
  assert.equal(calls[0][2].application_id, 11);
  await h.jobCheck({ page: { title: "Engineer" } }, { tab: { id: 2 }, url: "https://other.example/job/2" });
  assert.equal("application_id" in calls[1][2], false);
  delete globalThis.chrome;
});

test("a job's score stays off the toolbar icon, and a cleared tab acts on no job", async () => {
  fakeChrome();
  const bridge = {
    async request(path) {
      if (path.endsWith("/score")) return { job_id: 5, status: "scored", scores: { final: 86.4 } };
      return { job_id: 5, status: "provisional", scores: { final: 58 } };
    },
  };
  const h = jobCardHandlers({ bridge: async () => bridge, getTab: async () => null, openWebsite: async () => {} });
  const sender = { tab: { id: 4 }, url: "https://boards.greenhouse.io/acme/jobs/1" };
  await h.jobCheck({ page: { title: "Engineer" } }, sender);
  assert.equal((await h.jobScore({ jobId: 5 }, sender)).scores.final, 86.4);
  await h.jobClear({}, sender);
  await assert.rejects(h.jobScore({ jobId: 5 }, sender), /no longer on the page/, "a cleared tab acts on no job");
  delete globalThis.chrome;
});

test("platform paths for scores, tailoring and files", async () => {
  const calls = [];
  const b = fakeBridge(calls);
  await jobApi.tailor(b, 4, "resume", "approve");
  await jobApi.tailor(b, 4, "resume", "unapprove");
  await jobApi.tailor(b, 4, "coverLetter", "approve");
  await jobApi.tailor(b, 4, "coverLetter", "unapprove");
  await jobApi.tailor(b, 4, "summary", "generate");
  assert.throws(() => jobApi.tailor(b, 4, "summary", "approve"), /Unknown tailoring action/);
  await jobApi.file(b, 4, "coverLetter", "docx");
  assert.deepEqual(calls.map((c) => `${c[0]} ${c[1]}`), [
    "POST /api/extension/applications/4/tailor/resume/approve",
    "DELETE /api/extension/applications/4/tailor/resume/approve",
    "POST /api/extension/applications/4/tailor/cover-letter/approve",
    "DELETE /api/extension/applications/4/tailor/cover-letter/approve",
    "POST /api/extension/applications/4/tailor/summary",
    "FILE /api/extension/applications/4/tailor/cover-letter/file?format=docx",
  ]);
  assert.throws(() => pageUrl("chrome://settings"));
});
