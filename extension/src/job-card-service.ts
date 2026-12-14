// The background half of the job card (see shared/ui/job-card.ts): checks the job page a tab shows,
// asks for its AI score and runs the card's tailoring actions through the platform.
//
// A page only ever names its own tab's job: the address is the sender's, never one the page
// passes, and the job id a page acts on must be the one this tab's last check returned.

import { AGENT_TIMEOUT_MS, BridgeError, type JobHuntBridge, type ResumeFile } from "./shared/bridge.js";

type Kind = "summary" | "resume" | "coverLetter";
type Action = "generate" | "approve" | "unapprove";
type FileKind = "resume" | "coverLetter";

export interface JobCardDeps {
  bridge(): Promise<JobHuntBridge>;
  /** The application a tab is autofilling, when there is one ({appId, origin}). */
  getTab(tabId: number): Promise<{ appId: number | null; origin: string } | null>;
  openWebsite(path: string): Promise<unknown>;
  /** The extension API; defaults to the global `chrome` (tests pass their own). */
  chrome?: typeof chrome;
}

const JOB_TAB = (tabId: number) => `jobTab:${tabId}`;
const CHECK_CACHE = (key: string) => `jobCheck:${key}`;
const CHECK_TTL_MS = 30 * 60_000;

const clip = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** The address a check sends: the sender's own page, without its fragment. */
export function pageUrl(senderUrl: string): string {
  const url = new URL(senderUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Message not permitted.");
  url.hash = "";
  return url.href.slice(0, 2000);
}

/** The ApplyShortly page that opens an application's Tailor tab. */
export const tailorPath = (appId: number) => `/applications?open=${appId}&sheet=tailor`;

// ---- platform calls (/api/extension/jobs/*, /api/extension/applications/{id}/tailor/*) ----

const post = (b: JobHuntBridge, path: string, body?: unknown, timeout?: number) =>
  b.request(path, { method: "POST", ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(timeout ? { timeout } : {}) });

export const jobApi = {
  check: (b: JobHuntBridge, body: Record<string, unknown>) => post(b, "/api/extension/jobs/check", body),
  match: (b: JobHuntBridge, jobId: number) => b.request(`/api/extension/jobs/${jobId}`),
  score: (b: JobHuntBridge, jobId: number) => post(b, `/api/extension/jobs/${jobId}/score`, undefined, 60_000),
  save: (b: JobHuntBridge, jobId: number) => post(b, `/api/extension/jobs/${jobId}/application`),
  tailor(b: JobHuntBridge, appId: number, kind: Kind, action: Action) {
    const base = `/api/extension/applications/${appId}/tailor`;
    const path = { summary: "summary", resume: "resume", coverLetter: "cover-letter" }[kind];
    // The resume and the cover letter are used only once the user approves them.
    if (kind !== "summary" && action === "approve") return post(b, `${base}/${path}/approve`);
    if (kind !== "summary" && action === "unapprove") return b.request(`${base}/${path}/approve`, { method: "DELETE" });
    if (action !== "generate") throw new Error("Unknown tailoring action.");
    return post(b, `${base}/${path}`, kind === "summary" ? undefined : {}, AGENT_TIMEOUT_MS);
  },
  file(b: JobHuntBridge, appId: number, kind: FileKind, format: "pdf" | "docx"): Promise<ResumeFile | null> {
    const path = kind === "resume" ? "resume" : "cover-letter";
    return b.fetchFile(`/api/extension/applications/${appId}/tailor/${path}/file?format=${format}`, `${path}.${format}`);
  },
};

// ---- message handlers (registered in background.ts; page senders only) ----

export function jobCardHandlers(deps: JobCardDeps) {
  const chrome = deps.chrome ?? globalThis.chrome;
  chrome.tabs?.onRemoved?.addListener?.((tabId) => void chrome.storage.session.remove(JOB_TAB(tabId)).catch(() => {}));
  const remembered = async (tabId: number): Promise<{ jobId: number; key: string } | null> =>
    (await chrome.storage.session.get(JOB_TAB(tabId)))[JOB_TAB(tabId)] ?? null;

  /** The job this tab's last check returned; any other id is refused. */
  async function ownJob(tabId: number, jobId: unknown): Promise<number> {
    const job = await remembered(tabId);
    if (!job || job.jobId !== jobId) throw new Error("This job is no longer on the page. Check it again.");
    return job.jobId;
  }

  /** The application the card acts on: the job's own, saved in Applications on first use. */
  async function application(b: JobHuntBridge, jobId: number): Promise<number> {
    const card: any = await jobApi.match(b, jobId);
    if (card?.application?.id != null) return card.application.id;
    const saved: any = await jobApi.save(b, jobId);
    if (saved?.application?.id == null) throw new BridgeError(409, "Couldn't save this job in ApplyShortly.");
    return saved.application.id;
  }

  return {
    /** Checks the job page in the sender's tab and remembers its job for this tab. */
    jobCheck: async (msg: any, sender: any) => {
      const tabId = sender.tab.id;
      const url = pageUrl(sender.url);
      const key = url; // never a key the page names: a cached job is only ever this address's
      const cached = (await chrome.storage.session.get(CHECK_CACHE(key)))[CHECK_CACHE(key)];
      const b = await deps.bridge();
      let card: any;
      if (cached && Date.now() - cached.at < CHECK_TTL_MS && msg.fresh !== true) {
        try {
          card = await jobApi.match(b, cached.jobId); // the stored job, scored as it is now
        } catch (err: any) {
          if (err?.status !== 404) throw err;
          await chrome.storage.session.remove(CHECK_CACHE(key));
        }
      }
      if (!card) {
        const tab = await deps.getTab(tabId);
        const appId = tab && tab.origin === new URL(url).origin ? tab.appId : null;
        card = await jobApi.check(b, {
          url,
          title: clip(msg.page?.title, 300),
          company: clip(msg.page?.company, 200),
          location: clip(msg.page?.location, 300),
          description: clip(msg.page?.description, 12000),
          ...(appId != null ? { application_id: appId } : {}),
        });
        await chrome.storage.session.set({ [CHECK_CACHE(key)]: { jobId: card.job_id, at: Date.now() } });
      }
      await chrome.storage.session.set({ [JOB_TAB(tabId)]: { jobId: card.job_id, key } });
      return card;
    },
    /** The page moved off its job (or the check is turned off): forget it. */
    jobClear: async (_msg: any, sender: any) => {
      await chrome.storage.session.remove(JOB_TAB(sender.tab.id));
      return true;
    },
    jobRefresh: async (msg: any, sender: any) => jobApi.match(await deps.bridge(), await ownJob(sender.tab.id, msg.jobId)),
    jobScore: async (msg: any, sender: any) => jobApi.score(await deps.bridge(), await ownJob(sender.tab.id, msg.jobId)),
    jobTailor: async (msg: any, sender: any) => {
      const jobId = await ownJob(sender.tab.id, msg.jobId);
      if (!["summary", "resume", "coverLetter"].includes(msg.kind) || !["generate", "approve", "unapprove"].includes(msg.action))
        throw new Error("Unknown tailoring action.");
      const b = await deps.bridge();
      await jobApi.tailor(b, await application(b, jobId), msg.kind, msg.action);
      return jobApi.match(b, jobId);
    },
    jobFile: async (msg: any, sender: any) => {
      const jobId = await ownJob(sender.tab.id, msg.jobId);
      if (!["resume", "coverLetter"].includes(msg.kind) || !["pdf", "docx"].includes(msg.format)) throw new Error("Unknown file.");
      const b = await deps.bridge();
      const card: any = await jobApi.match(b, jobId);
      if (card?.application?.id == null) throw new BridgeError(404, "Nothing tailored for this job yet.");
      const file = await jobApi.file(b, card.application.id, msg.kind, msg.format);
      if (!file) throw new BridgeError(404, "That file isn't ready yet.");
      return file;
    },
    /** Opens this job's Tailor tab, or the credits page, on the ApplyShortly website. */
    jobOpenWebsite: async (msg: any, sender: any) => {
      if (msg.target === "billing") return deps.openWebsite("/billing");
      const jobId = await ownJob(sender.tab.id, msg.jobId);
      const b = await deps.bridge();
      return deps.openWebsite(tailorPath(await application(b, jobId)));
    },
  };
}

/** Message types the job card's page script may send. */
export const JOB_CARD_MESSAGES = ["jobCheck", "jobClear", "jobRefresh", "jobScore", "jobTailor", "jobFile", "jobOpenWebsite"];
