// Background service worker: owns the API key and every request to the platform.
// Content scripts and the extension pages talk to it with chrome.runtime messages ({type, ...}).

import { endpoint, complete, completeTools, providerSupport } from "./shared/custom-ai.js";
import { autoAgent } from "./auto-mode/auto-agent.js";
import { formAgent } from "./agent-based/form-agent.js";
import { ruleAgent } from "./rule-based/rule-agent.js";
import { TOOL_CATALOG } from "./agent-based/tools.js";
import { modelBody } from "./shared/model-turn.js";
import { PAGE_TEXT_CHARS, customSubmitCheck, pageChanged, verifySubmitCheck } from "./shared/submit-check.js";
import { customFormCheck, formCheckCacheKey, formCheckInput, formCheckVerdict } from "./shared/form-check.js";
import { Agent } from "./page-control/loop.js";
import { TabDriver } from "./page-control/cdp.js";
import { BridgeError, JobHuntBridge, autoApplyCodeFromUrl, autoApplyUrl, autofillIdFromUrl } from "./shared/bridge.js";
import type { ExtensionEngine, ExtensionSettings } from "./shared/types.js";
import { JOB_CARD_MESSAGES, jobCardHandlers, tailorPath } from "./job-card-service.js";

// The panel's switches ("Fill optional fields", "Auto-draft open-ended answers", "Auto apply") can change while an agent runs: the planner reads them every turn.
const liveSwitches: Record<"fillOptional" | "aiDrafts" | "autoApply", boolean | null> = { fillOptional: null, aiDrafts: null, autoApply: null };
const liveFillOptional = (owner: any) => liveSwitches.fillOptional ?? owner.fillOptional !== false;
const liveAiDrafts = (owner: any) => liveSwitches.aiDrafts ?? owner.aiDrafts !== false;
const liveAutoApply = (owner: any) => liveSwitches.autoApply ?? owner.autoApply === true;
try {
  chrome.storage?.onChanged?.addListener?.((changes, area) => {
    if (area !== "local") return;
    for (const key of (["fillOptional", "aiDrafts", "autoApply"] as const)) {
      if (key in changes) liveSwitches[key] = key === "autoApply" ? changes[key].newValue === true : changes[key].newValue !== false;
    }
    // The sidebar's settings and chips, open in other tabs: they fetch the new values (panelPrefs).
    if (PANEL_PREF_KEYS.some((key) => key in changes) || "theme" in changes) {
      chrome.tabs?.query?.({ url: ["http://*/*", "https://*/*"] }, (tabs) => {
        for (const tab of tabs ?? []) if (tab.id != null) void chrome.tabs.sendMessage(tab.id, { type: "prefsChanged" }).catch(() => {});
      });
    }
    if ("autoShowLauncher" in changes || "launcherHiddenSites" in changes || "autoApply" in changes || "autoCheckJobs" in changes) {
      const launcherChanged = "autoShowLauncher" in changes || "launcherHiddenSites" in changes || "autoCheckJobs" in changes;
      const autoApplyChanged = "autoApply" in changes;
      const autoApplyVal = autoApplyChanged ? changes.autoApply.newValue === true : undefined;
      void Promise.all([settings(), dataNoticeAgreed(), autopilotWindow()]).then(([s, noticeAgreed, autopilot]) => {
        chrome.tabs?.query?.({ url: ["http://*/*", "https://*/*"] }, (tabs) => {
          for (const tab of tabs ?? []) {
            if (tab.id == null) continue;
            const tabUrl = tab.url ?? "";
            const patch: Record<string, boolean> = {};
            if (launcherChanged) {
              const allowedHost = isAllowedPageHost(s, tabUrl);
              patch.autoShowLauncher = allowedHost && launcherOn(s, tabUrl);
              patch.jobCheck = allowedHost && noticeAgreed && autopilot?.tabId !== tab.id && jobCheckOn(s, tabUrl);
            }
            if (autoApplyChanged) patch.autoApply = autoApplyVal as boolean;
            void chrome.tabs.sendMessage(tab.id, { type: "settingsChanged", ...patch }).catch(() => {});
          }
        });
      }).catch(() => {});
    }
  });
} catch { /* no storage events: the value at the start of the run stands */ }

/**
 * The settings the in-page sidebar shows and changes (its ⚙ view, its chips and the edge tab's height).
 * Pages can't read extension storage (TRUSTED_CONTEXTS), so the sidebar reads and writes them here, each checked.
 */
const PANEL_PREF_KEYS = ["autoApply", "aiDrafts", "fillOptional", "autoShowLauncher", "autoCheckJobs", "extensionEngine", "edgePos"];
const PANEL_PREF_VALID: Record<string, (v: any) => boolean> = {
  autoApply: (v) => typeof v === "boolean", aiDrafts: (v) => typeof v === "boolean", fillOptional: (v) => typeof v === "boolean",
  autoShowLauncher: (v) => typeof v === "boolean", autoCheckJobs: (v) => typeof v === "boolean",
  extensionEngine: (v) => v === "auto" || v === "ai_led" || v === "rules_led",
  edgePos: (v) => Boolean(v) && typeof v === "object" && Number.isFinite(v.top) && Object.keys(v).length === 1,
};
async function panelPrefs(set: any) {
  if (set && typeof set === "object") {
    const patch = Object.fromEntries(Object.entries(set).filter(([k, v]) => PANEL_PREF_VALID[k]?.(v)));
    if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  }
  const s = await settings();
  const saved = await chrome.storage.local.get(["edgePos", "theme"]);
  return {
    autoApply: s.autoApply === true, aiDrafts: s.aiDrafts !== false, fillOptional: s.fillOptional !== false,
    autoShowLauncher: s.autoShowLauncher !== false, autoCheckJobs: s.autoCheckJobs !== false,
    extensionEngine: normalizeEngine(s.extensionEngine), edgePos: saved.edgePos ?? null, theme: saved.theme ?? null,
  };
}

/** What the sidebar needs to know about the account and this page (the toolbar popup's old header and card). */
async function panelStatus(tabId: number, url: string) {
  const s: any = await status(tabId, url);
  let shortcut = null;
  try { shortcut = (await chrome.commands.getAll()).find((c) => c.name === "autofill")?.shortcut || null; } catch { /* none */ }
  if (!s.configured || !s.connected) return { configured: s.configured, connected: Boolean(s.connected), error: s.error ?? null, status: s.status ?? null, shortcut };
  let provider = "ApplyShortly AI";
  if (s.customAI) {
    let host = "";
    try { host = new URL(s.customAI.baseUrl).hostname.replace(/^(api|generativelanguage)\./, ""); } catch { /* keep empty */ }
    provider = `${s.customAI.model || "Custom"}${host ? ` (${host})` : ""}`;
  }
  return {
    configured: true, connected: true, name: s.name ?? null, credits: s.credits ?? null, provider, personalKey: s.ai?.mode === "personal",
    dataNotice: s.dataNotice !== false, hasProfile: s.hasProfile !== false, resumeReady: s.resumeReady !== false, contactReady: s.contactReady !== false,
    app: s.app ? { id: s.app.id, title: s.app.title ?? null, company_name: s.app.company_name ?? null, status: s.app.status ?? null } : null,
    shortcut,
  };
}

const normalizeEngine = (value: unknown): ExtensionEngine => (value === "rules_led" || value === "ai_led" || value === "auto" ? value : "auto");
const DEFAULT_SETTINGS: ExtensionSettings = { baseUrl: "http://localhost:3000", token: "", aiDrafts: true, autoApply: false, autoShowLauncher: true, autoCheckJobs: true, autopilotWindows: true, extensionEngine: "auto", agentVision: true, fillOptional: true, saveLearnedAnswers: true };
const PROFILE_TTL_MS = 60_000;
// The floating "Start applying" button is on unless the user turned it off, and never on a site they hid it on.
const launcherSite = (url: string) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
const hiddenSites = (s: ExtensionSettings): string[] => (Array.isArray(s.launcherHiddenSites) ? s.launcherHiddenSites.filter((x) => typeof x === "string") : []);
const launcherOn = (s: ExtensionSettings, url: string) => s.autoShowLauncher !== false && !hiddenSites(s).includes(launcherSite(url));
// The job card checks job postings the user opens unless they turned it off, and never on a hidden site.
const jobCheckOn = (s: ExtensionSettings, url: string) => s.autoCheckJobs !== false && !hiddenSites(s).includes(launcherSite(url));
const CONTENT_SCRIPTS_JOB_CARD = "src/shared/ui/job-card.js";
const CONTENT_SCRIPTS = ["src/page-control/phone.js", "src/rule-based/profile-answer.js", "src/rule-based/answers.js", "src/page-control/dom.js", "src/shared/ui/panel-model.js", CONTENT_SCRIPTS_JOB_CARD, "src/shared/ui/panel-view.js", "src/shared/ui/content.js"];
// Injected by the agent into every frame's isolated world, in this order.
const AGENT_PAGE_SCRIPTS = ["src/page-control/phone.js", "src/page-control/dom.js", "src/page-control/page.js"];

const storageReady = Promise.all([
  chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
  chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
]);
let profileCache = null; // {at, key, profile}
let testedProviderRevision = -1;
let customProviderRevision = 0;
let customProviderChanging = false;

let platformConfig;
async function platformOrigin() {
  platformConfig ??= (async () => {
    let response;
    try { response = await fetch(chrome.runtime.getURL("platform.json")); }
    catch { return DEFAULT_SETTINGS.baseUrl; } // Unpackaged development checkout.
    if (response.status === 404) return DEFAULT_SETTINGS.baseUrl;
    if (!response.ok) throw new Error("Could not load the extension's public configuration. Rebuild the package.");
    return validatedOrigin((await response.json()).baseUrl);
  })();
  return platformConfig;
}

async function settings(): Promise<ExtensionSettings> {
  await storageReady;
  const stored = await chrome.storage.local.get(["baseUrl", "token", "aiDrafts", "autopilotWindows", "connectionType", "extensionEngine", "agentVision", "fillOptional", "saveLearnedAnswers", "autoApply", "autoShowLauncher", "launcherHiddenSites", "autoCheckJobs", "disableCreditFallback"]);
  const baseUrl = await platformOrigin();
  // Credentials for another deployment must never be sent to the packaged origin.
  if (stored.baseUrl && stored.baseUrl !== baseUrl) {
    await clearConnection();
    // Complete the deployment reset once; repeated checks must not erase a new pairing.
    await chrome.storage.local.set({ baseUrl });
    stored.token = "";
  }
  return { ...DEFAULT_SETTINGS, ...stored, extensionEngine: normalizeEngine(stored.extensionEngine), baseUrl };
}

async function getCustomAI() {
  await storageReady;
  const custom = (await chrome.storage.local.get("customAI")).customAI;
  if (!custom) return null;
  if (custom.supportsTools === undefined) {
    custom.supportsTools = true;
    await chrome.storage.local.set({ customAI: custom });
  }
  return custom;
}

// The data notice on the settings page (src/ui/options.html#dataNotice): until the user agrees on
// this device, nothing from a page is read for or sent to ApplyShortly or an AI provider. Change the
// version when what the extension sends changes, so everyone sees the new notice once.
const DATA_NOTICE_VERSION = "2026-12-13";
async function dataNoticeAgreed() {
  await storageReady;
  return (await chrome.storage.local.get("dataNotice")).dataNotice?.version === DATA_NOTICE_VERSION;
}

/** The platform client. "account" calls (connection, AI settings, sign-out) carry nothing from a
 * page, so they work before the data notice is agreed; everything else waits for it. */
async function bridge(purpose: "page" | "account" = "page") {
  const s = await settings();
  if (!s.token) throw new BridgeError(401, "Sign in with ApplyShortly in the extension settings.");
  if (purpose === "page" && !(await dataNoticeAgreed())) {
    throw new BridgeError(428, "Open the extension settings and agree to how ApplyShortly uses page data first.", "data_notice");
  }
  return new JobHuntBridge(s.baseUrl, s.token);
}

// Persist only outcome metadata, never form answers. Keep attempts before confirmations, and
// retry transient delivery failures after service-worker/browser restarts. Sign-out clears it.
let outcomeDelivery = Promise.resolve();
function syncOutcome(event = null) {
  const task = outcomeDelivery.then(async () => {
    const s = await settings();
    if (!s.token) return null;
    const owner = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${s.baseUrl}|${s.token}`))));
    const stored = (await chrome.storage.local.get("outcomeQueue")).outcomeQueue;
    const events = stored?.owner === owner ? stored.events : [];
    if (event) events.push({ application_id: event.application_id, event: event.event, url: event.url, note: event.note, ...(event.event === "submitted" && s.saveLearnedAnswers !== false ? { save_answers: true } : {}) });
    const save = async () => {
      // A connection changed while a request was in flight: never restore the old account's queue.
      const current = await settings();
      if (current.token === s.token && current.baseUrl === s.baseUrl) await chrome.storage.local.set({ outcomeQueue: { owner, events } });
    };
    await save();
    let result = null;
    while (events.length) {
      const current = await settings();
      if (current.token !== s.token || current.baseUrl !== s.baseUrl) return null;
      try { result = await new JobHuntBridge(s.baseUrl, s.token).report(events[0]); }
      catch (error: any) {
        if (error.status === 401) { await clearConnection(); throw error; }
        if (error.status === 0 || error.status >= 500) return { pending: true };
        throw error;
      }
      const sent = events.shift();
      if (sent?.save_answers) profileCache = null;
      await save();
    }
    return result;
  });
  outcomeDelivery = task.then(() => {}, () => {});
  return task;
}

async function profile() {
  const s = await settings();
  const key = `${s.baseUrl}|${s.token}`;
  await (await bridge()).account(); // Check revocation before returning cached personal data.
  if (profileCache && profileCache.key === key && Date.now() - profileCache.at < PROFILE_TTL_MS) {
    return profileCache.profile;
  }
  let p: any;
  try { p = await (await bridge()).profile(); }
  catch (error: any) {
    if (error.status === 404) error.code = "profile_missing"; // Setup isn't finished on the website.
    throw error;
  }
  profileCache = { at: Date.now(), key, profile: p };
  return p;
}

// Which application a tab is filling, so multi-page forms and the confirmation page that
// follows a submit can be tied back to it after the #jobhunt-autofill fragment is gone.
const tabKey = (tabId) => `tab:${tabId}`;

async function getTab(tabId) {
  return (await chrome.storage.session.get(tabKey(tabId)))[tabKey(tabId)] ?? null;
}

async function setTab(tabId, value) {
  await chrome.storage.session.set({ [tabKey(tabId)]: value });
}

async function clearTab(tabId) {
  await chrome.storage.session.remove(tabKey(tabId));
}

chrome.tabs.onRemoved.addListener((tabId) => void clearTab(tabId));

/**
 * The application a tab remembered (or a link named), or null when ApplyShortly no longer has it for
 * this account: deleted, or remembered while connected to another server or account. The tab then
 * forgets it, so the page's address is looked up instead of failing on every try. Any other error
 * (a blocked attempt, offline) still stops.
 */
async function knownApplication(b, tabId, appId) {
  try {
    return await b.application(appId);
  } catch (err: any) {
    if (err?.status !== 404) throw err;
    if (tabId != null) await clearTab(tabId);
    return null;
  }
}

// ApplyShortly's own sites are never an employer's form, whichever deployment this build pairs with.
const APPLYSHORTLY_HOST = /(^|\.)applyshortly\.com$/i;
// Webmail, chat, and productivity apps never host employer job application forms (docs.google.com is
// intentionally excluded because Google Forms lives there).
const NON_APPLICATION_HOST = /^(?:mail|calendar|drive|meet|chat|contacts|keep|photos)\.google\.com$|^outlook\.(?:live|office|office365)\.com$|^mail\.(?:yahoo|protonmail|zoho)\.com$|^mail\.proton\.me$|^app\.fastmail\.com$|^web\.(?:whatsapp\.com|telegram\.org)$|^app\.slack\.com$|^discord\.com$|^teams\.microsoft\.com$/i;

function isAllowedPageHost(s: ExtensionSettings, url: string): boolean {
  if (!url || !s.token) return false;
  try {
    const { origin, hostname } = new URL(url);
    return origin !== s.baseUrl && !APPLYSHORTLY_HOST.test(hostname) && !NON_APPLICATION_HOST.test(hostname);
  } catch {
    return false;
  }
}

async function hello(tabId, url, reloaded = false) {
  const { origin } = new URL(url);
  const idle = async () => {
    const s = await settings();
    const allowAutoDetect = isAllowedPageHost(s, url);
    return { appId: null, mode: "idle", allowAutoDetect, autoShowLauncher: allowAutoDetect && launcherOn(s, url) };
  };
  const agent = agents.get(tabId);
  if (agent && !agent.stopped) {
    if (reloaded) {
      // A manual page reload resets the form's fields, so stop the stale agent run
      // instead of replaying its old progress and chat prompt over a blank page.
      agent.notify = async () => {};
      agent.stop("The page was reloaded.", "page_reloaded");
      setAttentionBadge(tabId, false);
      void chrome.storage.session.remove(`agentState:${tabId}`).catch(() => {});
      void Promise.resolve(agent.runPromise).finally(() => {
        if (agents.get(tabId) === agent) agents.delete(tabId);
      });
      return idle();
    }
    // The agent drives this tab from here: the page's own autofill stays out of its way.
    if (!["ready", "failed", "submitted"].includes(agent.status)) return { appId: agent.appId, mode: "agent" };
  }
  const id = autofillIdFromUrl(url);
  if (id !== null) {
    await setTab(tabId, { appId: id, origin, tracked: true });
    // Autopilot's window has nobody watching: Auto apply sends only what is certain (see content.js).
    // Attended tabs opened from ApplyShortly respect the user's "Auto submit" preference.
    const unattended = (await autopilotWindow())?.tabId === tabId;
    const autoApplyOn = unattended || (await settings()).autoApply === true;
    return { appId: id, mode: "fill", autoSubmit: autoApplyOn ? await claimAutoApply(id, url) : false, ...(unattended ? { unattended } : {}) };
  }
  const current = await getTab(tabId);
  if (current && current.origin === origin) return { appId: current.appId, mode: "continue", attemptPending: current.attemptPending === true };
  return idle();
}

/** The user clicked Apply in ApplyShortly, which opened this page with a one-time code: claimed,
 * the page Auto applies. Reloading it, or a link made anywhere else, only fills. */
async function claimAutoApply(appId, url) {
  const code = autoApplyCodeFromUrl(url);
  if (!code) return false;
  try {
    return Boolean((await (await bridge()).claimAutoApply(appId, code) as any)?.auto_submit);
  } catch {
    return false;
  }
}

/** Toolbar icon, shortcut or the panel → "Autofill this page" (or "Auto apply"): find the application for the page, or fill untracked. */
async function start(tabId, url, allowUntracked, autoSubmit = false) {
  const origin = new URL(url).origin;
  const current = await getTab(tabId);
  const existing = autofillIdFromUrl(url) ?? (current?.origin === origin ? current.appId : null);
  const b = await bridge();
  const app = (existing !== null ? await knownApplication(b, tabId, existing) : null) ?? await b.lookup(url);
  if (!app && !allowUntracked) return { found: false };
  const appId = app?.id ?? null;
  await setTab(tabId, { appId, origin, tracked: appId !== null });
  await sendToTab(tabId, { type: "run", appId, autoSubmit });
  return { found: true, appId };
}

/** Tells the tab's content script to run, injecting it first if the page predates the install. */
async function sendToTab(tabId, message) {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPTS });
    await chrome.tabs.sendMessage(tabId, message);
  }
}

async function context(appId, tabId, url, page) {
  const b = await bridge();
  const [p, found, s] = await Promise.all([
    profile(),
    appId !== null ? knownApplication(b, tabId, appId) : Promise.resolve(null),
    settings(),
  ]);
  // Local fixture forms are not public job postings and cannot be registered by the platform.
  // Keep them untracked, while retaining normal registration for real application pages.
  const localFixture = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  const app = found ?? (localFixture ? null : await b.trackApplication({ url: url.split("#")[0], title: clip(page?.title, 300), company: clip(page?.company, 200) }));
  if (tabId !== undefined && !found && app) {
    await setTab(tabId, { appId: app.id, origin: new URL(url).origin, tracked: true });
  }
  // No AI drafting in Autopilot's window: nobody is there to check what it writes.
  const unattended = tabId !== undefined && (await autopilotWindow())?.tabId === tabId;
  const usesModel = s.extensionEngine === "ai_led" || s.extensionEngine === "auto";
  const capabilityEngine = usesModel ? "ai_led" : "rules_led";
  const custom = !unattended && usesModel ? await getCustomAI() : null;
  // Keep the selected engine visible even when the server cannot start its controller.
  const capabilities = unattended ? null : await b.agentCapabilities(Boolean(custom?.enabled), capabilityEngine).catch(() => null);
  const acknowledged = capabilities?.extension_engine === capabilityEngine && capabilities?.agent_engine === capabilityEngine &&
    (!custom?.enabled || capabilities?.planner === "custom") &&
    capabilities?.guarded_commands === true;
  return { agentAvailable: acknowledged, agentEngine: unattended ? "rules_led" : s.extensionEngine, profile: p, app, aiDrafts: s.aiDrafts && !unattended, baseUrl: s.baseUrl };
}

/** The connection, and which application (if any) the tab's page is. */
async function status(tabId?: number, url?: string) {
  const s = await settings();
  if (!s.token) return { configured: false, baseUrl: s.baseUrl };
  try {
    const b = await bridge("account");
    const account = await b.account();
    const dataNotice = await dataNoticeAgreed();
    const tab = tabId !== undefined ? await getTab(tabId) : null;
    const fromUrl = url ? autofillIdFromUrl(url) : null;
    const appId = fromUrl ?? (tab && url && tab.origin === new URL(url).origin ? tab.appId : null);
    // The page's address is looked up only once the data notice is agreed.
    let app = appId != null && dataNotice ? await knownApplication(b, tabId, appId) : null;
    if (!app && dataNotice && url && /^https?:/.test(url)) app = await b.lookup(url);
    const custom = await getCustomAI();
    const customAI = custom?.enabled ? { model: custom.model, baseUrl: custom.baseUrl } : null;
    return { connectionType: s.connectionType ?? "manual", extensionEngine: s.extensionEngine, customAI, configured: true, connected: true, baseUrl: s.baseUrl, name: account.name ?? account.email, email: account.email, credits: account.credits, plan: account.plan, billingEnabled: account.billing_enabled, ai: account.ai, hasProfile: account.has_profile, contactReady: account.contact_ready, resumeReady: account.resume_ready, tab, app, aiDrafts: s.aiDrafts, dataNotice };
  } catch (err: any) {
    if (err?.status === 401) await clearConnection();
    return { configured: true, connected: false, baseUrl: s.baseUrl, error: err?.message, status: err?.status };
  }
}

function validatedOrigin(raw) {
  const u = new URL(raw);
  if ((u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) || u.username || u.password || u.search || u.hash || u.pathname !== "/") {
    throw new Error("Use an HTTPS origin or loopback HTTP origin.");
  }
  return u.origin;
}

async function pairingStart(baseUrl) {
  baseUrl = validatedOrigin(baseUrl);
  const res = await fetch(`${baseUrl}/api/extension-auth/start`, { method: "POST", credentials: "omit" });
  if (res.status === 404) throw new Error("This ApplyShortly server needs an update before extension sign-in is available. Rebuild the API and apply its migrations.");
  if (!res.ok) throw new Error(`ApplyShortly returned HTTP ${res.status} while starting sign-in. Try again shortly.`);
  const pair = await res.json();
  await chrome.storage.session.set({ pairing: { ...pair, baseUrl, expiresAt: Date.now() + pair.expires_in * 1000 } });
  await chrome.tabs.create({ url: `${baseUrl}/extension-connect?code=${encodeURIComponent(pair.code)}` });
  return { code: pair.code };
}

async function pairingPoll() {
  const { pairing } = await chrome.storage.session.get("pairing");
  if (!pairing || Date.now() >= pairing.expiresAt) {
    await chrome.storage.session.remove("pairing");
    return { state: "expired" };
  }
  const res = await fetch(`${pairing.baseUrl}/api/extension-auth/exchange`, {
    method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: pairing.secret }),
  });
  if (!res.ok) throw new Error("Sign-in check failed. Try again.");
  const result = await res.json();
  if (result.state === "connected") {
    await clearConnection();
    await chrome.storage.local.set({ baseUrl: pairing.baseUrl, token: result.key, connectionType: "legacy" });
  }
  if (result.state !== "pending") await chrome.storage.session.remove("pairing");
  return { state: result.state, code: pairing.code };
}

async function clearConnection() {
  await chrome.storage.local.remove(["token", "connectionType", "outcomeQueue", "browserDiagnosticQueue", "customAI"]);
  await chrome.storage.session.clear();
  profileCache = null;
}

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomSecret = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

let signingIn = false;
async function browserSignIn(rawOrigin, interactive = true) {
  if (signingIn) throw new Error("Sign-in is already in progress. Close the sign-in window before trying again.");
  signingIn = true;
  try { return await performBrowserSignIn(rawOrigin, interactive); }
  finally { signingIn = false; }
}

async function performBrowserSignIn(rawOrigin, interactive) {
  if ((await settings()).token) throw new Error("Sign out of ApplyShortly before connecting another account.");
  if ((await chrome.storage.session.get("browserLogin")).browserLogin) throw new Error("Sign-in is already in progress. Cancel it before trying again.");
  const baseUrl = validatedOrigin(rawOrigin);
  const redirectUri = chrome.identity.getRedirectURL("applyshortly");
  let config;
  try {
    config = await fetch(`${baseUrl}/api/extension-auth/browser/config?${new URLSearchParams({ redirect_uri: redirectUri })}`, { credentials: "omit" });
  } catch {
    throw new Error("Cannot reach ApplyShortly. Check your internet connection and try again.");
  }
  // Older servers support approved code pairing but do not have the browser config route.
  if (config.status === 404) {
    if (!interactive) return { state: "signin_required" };
    await pairingStart(baseUrl);
    return { state: "legacy" };
  }
  if (!config.ok) throw new Error(`ApplyShortly returned HTTP ${config.status} while checking sign-in. Try again shortly.`);
  const availability = await config.json().catch(() => null);
  if (typeof availability?.enabled !== "boolean") throw new Error("The configured server did not return ApplyShortly sign-in settings.");
  if (!availability.enabled) {
    if (!interactive) return { state: "signin_required" };
    await pairingStart(baseUrl);
    return { state: "legacy" };
  }
  const verifier = randomSecret();
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const state = randomSecret();
  await chrome.storage.session.set({ browserLogin: state });
  try {
    // A silent check (prompt=none) has the website answer at once instead of showing sign-in.
    const url = `${baseUrl}/extension-authorize?${new URLSearchParams({ redirect_uri: redirectUri, challenge, state, ...(interactive ? {} : { prompt: "none" }) })}`;
    let callback;
    try {
      callback = await chrome.identity.launchWebAuthFlow({ url, interactive, ...(interactive ? {} : { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 15000 }) });
    } catch (error) {
      if (!interactive) return { state: "signin_required" };
      throw error;
    }
    if ((await chrome.storage.session.get("browserLogin")).browserLogin !== state) throw new Error("Sign-in cancelled.");
    const returned = new URL(callback);
    if (`${returned.origin}${returned.pathname}` !== redirectUri || returned.searchParams.get("state") !== state) throw new Error("Invalid sign-in response. Start again.");
    if (!interactive && returned.searchParams.get("error")) return { state: "signin_required" };
    if (!returned.searchParams.get("code")) throw new Error("Invalid sign-in response. Start again.");
    const response = await fetch(`${baseUrl}/api/extension-auth/browser/exchange`, {
      method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: returned.searchParams.get("code"), verifier, redirect_uri: redirectUri }),
    });
    if (!response.ok) throw new Error("Sign-in expired or failed. Start again.");
    const result = await response.json();
    if ((await chrome.storage.session.get("browserLogin")).browserLogin !== state) {
      await new JobHuntBridge(baseUrl, result.key).disconnect();
      throw new Error("Sign-in cancelled.");
    }
    await clearConnection();
    await chrome.storage.local.set({ baseUrl, token: result.key, connectionType: "automatic" });
    return { state: "connected" };
  } finally {
    if ((await chrome.storage.session.get("browserLogin")).browserLogin === state) await chrome.storage.session.remove("browserLogin");
  }
}

/** The website in this browser signed in or out: drop a revoked connection, then follow it. */
async function websiteSession(signedIn) {
  if ((await settings()).token) {
    try {
      await (await bridge("account")).account();
      return { connected: true }; // Still valid; manual keys stay independent of the website.
    } catch (error: any) {
      if (error?.status !== 401) throw error;
      await clearConnection();
    }
  }
  if (!signedIn || signingIn) return { connected: false };
  return { connected: (await browserSignIn(await platformOrigin(), false)).state === "connected" };
}

// Fixed destinations, plus the Applications add-job form prefilled with an http(s) job URL.
function isWebsitePath(path) {
  if (["/dashboard", "/applications", "/applications?tab=in-progress", "/profile", "/profile?from=extension", "/settings", "/settings#extension-ai"].includes(path)) return true;
  if (path === "/billing") return true;
  if (typeof path === "string" && /^\/applications\/runs\/[1-9]\d{0,11}$/.test(path)) return true; // a run to verify
  if (typeof path !== "string" || !path.startsWith("/applications?")) return false;
  const q = new URLSearchParams(path.slice("/applications?".length));
  // The job card's "Edit on website": one application's Tailor tab.
  if (/^[1-9]\d{0,11}$/.test(q.get("open") ?? "") && path === tailorPath(Number(q.get("open")))) return true;
  if ([...q.keys()].some((k) => k !== "add" && k !== "url") || q.get("add") !== "1") return false;
  try { return /^https?:$/.test(new URL(q.get("url")).protocol); } catch { return false; }
}

async function openWebsite(path = "/dashboard") {
  if (!isWebsitePath(path)) throw new Error("Invalid website destination.");
  const s = await settings();
  if (s.connectionType !== "automatic" || !s.token) {
    await chrome.tabs.create({ url: `${s.baseUrl}${path}` });
    return true;
  }
  const { ticket } = await (await bridge("account")).websiteTicket();
  await chrome.tabs.create({ url: `${s.baseUrl}/extension-session#${new URLSearchParams({ ticket, next: path })}` });
  return true;
}

// ------------------------------------------------------------------ Autopilot sign-in jobs

// Autopilot can't finish a job that needs this browser's sign-ins (Workday, Taleo, …). The user
// turned its auto-submit on as a standing approval, so the platform hands such a job over with a
// one-time code. It opens in its own window; Auto apply runs there with its usual checks (every
// required field answered, one Submit button, a cancellable countdown) and the window closes
// shortly after the attempt. Anything else (a sign-in, a CAPTCHA, a missing answer, a form with
// several steps) leaves the window open for the user. Job boards never come this way: the platform
// doesn't offer them, and the form agent only runs in a tab the user started.
const AUTOPILOT_ALARM = "autopilot";
const AUTOPILOT_CONFIRM_WAIT_MS = 60_000; // the window stays open this long for the site's confirmation to show
const AUTOPILOT_CONFIRMED_CLOSE_MS = 3_000; // once the page confirms, just long enough to see it
const AUTOPILOT_WATCHDOG_MS = 15 * 60_000;
let autopilotPolling = false;

/** @returns {Promise<{appId: number, tabId: number, windowId: number, openedAt: number, closeAt?: number} | null>} */
async function autopilotWindow() {
  return (await chrome.storage.session.get("autopilotWindow")).autopilotWindow ?? null;
}

/** One poll: watches the window that is open, or opens one for the next job that is due. */
async function autopilotPoll() {
  if (autopilotPolling) return false;
  autopilotPolling = true;
  try {
    const s = await settings();
    if (!s.token || s.autopilotWindows === false) return false;
    const open = await autopilotWindow();
    if (open) return await autopilotWatch(open);
    const item = await (await bridge()).autopilotNext();
    const url = item ? autoApplyUrl(item.url, item.application_id, item.code) : null;
    if (!url) return false;
    const created = await chrome.windows.create({ url, focused: false });
    const tabId = created.tabs?.[0]?.id;
    if (created.id == null || tabId == null) return false;
    await chrome.storage.session.set({ autopilotWindow: { appId: item.application_id, tabId, windowId: created.id, openedAt: Date.now() } });
    return true;
  } finally {
    autopilotPolling = false;
  }
}

/** The visible part of a tab, as base64 JPEG, when it is the active tab of its window. */
async function captureTabJpeg(tab: any): Promise<string | undefined> {
  if (!tab?.active || tab.windowId === undefined) return undefined;
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
  const data = typeof dataUrl === "string" ? dataUrl.split(",", 2)[1] : "";
  return data || undefined;
}

/** Closes the window once its close time has passed; a window nothing finished is flagged and left to the user. */
async function autopilotWatch(open) {
  if (open.closeAt) return autopilotCloseIfDue();
  if (Date.now() - open.openedAt < AUTOPILOT_WATCHDOG_MS) return false;
  await chrome.storage.session.remove("autopilotWindow");
  const agent = agents.get(open.tabId);
  // The form agent took the page over: it reports its own outcome.
  if (agent && !agent.stopped) return false;
  await (await bridge()).report({
    application_id: open.appId,
    event: "failed",
    failure_code: "blocker_not_cleared",
    note: "Autopilot opened this page in a window, but nothing was submitted within 15 minutes (a sign-in, a missing answer or a form with several steps). It was left open for you to finish.",
  }).catch((err) => console.warn("[JobHunt] autopilot report failed:", err.message));
  return false;
}

/** Auto apply clicked Submit (or the page confirmed it went through) in a tab: if Autopilot opened it, close it after the confirmation wait, or a moment after the page confirms. */
async function autopilotAttempted(tabId, { confirmed = false } = {}) {
  const open = await autopilotWindow();
  if (!open || open.tabId !== tabId) return false;
  const wait = confirmed ? AUTOPILOT_CONFIRMED_CLOSE_MS : AUTOPILOT_CONFIRM_WAIT_MS;
  const closeAt = Date.now() + wait;
  // A confirmation brings the close forward; a second attempt never pushes it back.
  if (open.closeAt && open.closeAt <= closeAt) return false;
  await chrome.storage.session.set({ autopilotWindow: { ...open, closeAt } });
  setTimeout(() => void autopilotCloseIfDue().catch(() => {}), wait);
  return true;
}

async function autopilotCloseIfDue() {
  const open = await autopilotWindow();
  if (!open?.closeAt || Date.now() < open.closeAt) return false;
  await chrome.storage.session.remove("autopilotWindow");
  // Only the tab Autopilot opened: anything the user added to that window stays.
  await chrome.tabs.remove(open.tabId).catch(() => {});
  return true;
}

async function ensureAutopilotAlarm() {
  if (!chrome.alarms || (await chrome.alarms.get(AUTOPILOT_ALARM))) return;
  chrome.alarms.create(AUTOPILOT_ALARM, { periodInMinutes: 1 });
}

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name !== AUTOPILOT_ALARM) return;
  return syncOutcome().then(() => autopilotPoll()).catch(async (error) => {
    if (error.status === 401) await clearConnection();
    else console.warn("[JobHunt] autopilot poll failed:", error.message);
  });
});

// The user closed the window (or its tab) themselves: stop watching it.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await autopilotWindow())?.tabId === tabId) await chrome.storage.session.remove("autopilotWindow");
});
void ensureAutopilotAlarm();

// ------------------------------------------------------------------ form agent

// One agent per tab: each drives a tab the user started it in, never in the background.
const agents = new Map(); // tabId → Agent
let agentSources = null;

async function pageSources() {
  agentSources ??= Promise.all(AGENT_PAGE_SCRIPTS.map(async (path) => (await fetch(chrome.runtime.getURL(path))).text()))
    .then((parts) => parts.join("\n;\n"));
  return agentSources;
}

const toBase64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const fileStem = (name) => (name ?? "").trim().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");

/** The files an upload action asks for, fetched once per run. An application's own files
 * (the tailored resume the user approved, its cover letter as a document) come first. */
function agentFiles(p: any, app: any) {
  const cache: any = {};
  return async (kind: string) => {
    if (kind === "cover_letter") {
      const stem = fileStem(p.full_name);
      if (app?.cover_letter_url) {
        cache.appCoverLetter ??= (await bridge()).coverLetter(app.cover_letter_url);
        const tailored = await cache.appCoverLetter;
        if (tailored) return tailored;
      }
      // Older servers send no cover_letter_url: the letter's text goes up as a .txt file.
      if (app?.cover_letter) {
        return { name: `${stem ? `${stem}_` : ""}Cover_Letter.txt`, type: "text/plain", base64: toBase64(app.cover_letter) };
      }
      if (p.cover_letter_url) {
        cache.coverLetter ??= (await bridge()).coverLetter(p.cover_letter_url).then((r) => {
          if (!r) return null;
          const ext = /\.[a-z0-9]+$/i.exec(r.name)?.[0] ?? ".pdf";
          return stem ? { ...r, name: `${stem}_Cover_Letter${ext}` } : r;
        });
        const uploaded = await cache.coverLetter;
        if (uploaded) return uploaded;
      }
      if (p.cover_letter) {
        return { name: `${stem ? `${stem}_` : ""}Cover_Letter.txt`, type: "text/plain", base64: toBase64(p.cover_letter) };
      }
      return null;
    }
    if (app?.resume_url) {
      cache.appResume ??= (await bridge()).resume(app.resume_url);
      const tailored = await cache.appResume;
      if (tailored) return tailored;
    }
    if (!p.resume_url) return null;
    cache.resume ??= (await bridge()).resume(p.resume_url).then((r) => {
      if (!r) return null;
      const stem = fileStem(p.full_name);
      const ext = /\.[a-z0-9]+$/i.exec(r.name)?.[0] ?? ".pdf";
      return stem ? { ...r, name: `${stem}_Resume${ext}` } : r;
    });
    return cache.resume;
  };
}

async function agentReport(appId: any, event: string, res: any, url: any, tabId: any = null, session: string | null = null) {
  if (appId == null) return;
  const body: any = { application_id: appId, event, url: url?.slice(0, 2000) || null, ...troubleshootingFields(session) };
  if (event === "filled") {
    body.filled_fields = (res.filled ?? []).map((f: any) => ({
      label: f.label,
      value: f.value,
      ...(f.kind ? { kind: f.kind } : {}),
      ...(typeof f.answer_id === "number" ? { answer_id: f.answer_id } : {}),
      source: f.source,
      needs_review: f.needs_review,
    }));
    body.unresolved_fields = (res.unresolved ?? []).map((item: any) =>
      typeof item === "string"
        ? { label: item, reason: "No answer yet" }
        : { label: String(item?.label || "the open field"), required: Boolean(item?.required), reason: "No answer yet" },
    );
  } else if (event === "failed" || event === "stopped") {
    body.failure_code = res.failure_code ?? "unknown";
    body.note = String(res.message ?? "").slice(0, 1000) || null;
  } else if (event === "submitted") {
    body.note = String(res.message ?? "").slice(0, 1000) || "site confirmed application already submitted";
    await syncOutcome(body).catch((err: any) => console.warn("[JobHunt] agent submitted report failed:", err?.message));
    if (tabId != null) {
      await clearTab(tabId);
      await autopilotAttempted(tabId, { confirmed: true });
    }
    return;
  }
  await (await bridge()).report(body).catch((err: any) => console.warn("[JobHunt] agent report failed:", err?.message));
}

/** The run's model session and this extension's version, for the platform's troubleshooting records. */
function troubleshootingFields(session: string | null) {
  const version = chrome.runtime.getManifest?.().version;
  return { ...(session ? { session_id: session } : {}), ...(version ? { runtime_version: version.slice(0, 40) } : {}) };
}

// A run this service worker was driving, kept in session storage: if the worker dies mid-run (Chrome
// restarts idle extensions), the next worker reports it as interrupted, once.
const WORKER_ID = crypto.randomUUID();
const runKey = (tabId: number) => `agentRun:${tabId}`;

async function reportLostRuns() {
  const all = ((await chrome.storage.session.get(null as any)) ?? {}) as Record<string, any>;
  for (const [key, run] of Object.entries(all)) {
    if (!key.startsWith("agentRun:") || run?.worker === WORKER_ID) continue;
    await chrome.storage.session.remove(key);
    if (run?.appId == null) continue;
    await (await bridge()).report({
      application_id: run.appId,
      event: "stopped",
      failure_code: "worker_restarted",
      note: "The extension restarted during the run.",
      url: run.url ?? null,
      ...troubleshootingFields(run.session ?? null),
    }).catch(() => {});
  }
}
void reportLostRuns().catch(() => {});

/** Starts the agent in a tab: from an extension page (finds the application by URL) or the page's panel. */
async function agentStart(tabId, url, appId, autoSubmit = false, debug = false, allowCreditFallback = true, page: any = null) {
  const owner = await settings();
  const isAuto = owner.extensionEngine === "auto";
  const modelDriven = owner.extensionEngine === "ai_led" || isAuto;
  const capabilityEngine = modelDriven ? "ai_led" : "rules_led";
  const revision = customProviderRevision;
  if (modelDriven && customProviderChanging) throw new Error("AI provider changed. Start a new form session.");
  const custom = modelDriven ? await getCustomAI() : null;
  const previous = agents.get(tabId);
  if (previous?.tabId === tabId) {
    // A restart is silent: the old run's closing lines must not appear in the new run's chat.
    previous.notify = async () => {};
    previous.stop("Restarted.", null);
    await previous.runPromise;
  }
  const b = await bridge();
  const localFixture = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  const trackPage = async () => {
    const title = clip(page?.title || (await chrome.tabs.get(tabId)).title, 300);
    const company = clip(page?.company, 200);
    return b.trackApplication({ url: url.split("#")[0], title, ...(company ? { company } : {}) });
  };
  const known = appId != null ? await knownApplication(b, tabId, appId) : null;
  const app = known ?? (localFixture ? null : (await b.lookup(url) ?? await trackPage()));
  const id = app?.id ?? null;
  const p = await profile();
  await setTab(tabId, { appId: id, origin: new URL(url).origin, tracked: id !== null });
  const capabilities = await b.agentCapabilities(Boolean(custom?.enabled), capabilityEngine).catch((error) => {
    if (custom?.enabled) throw error;
    return null;
  });
  if (capabilities?.extension_engine !== capabilityEngine) throw new Error("ApplyShortly needs an update to use the extension form engine setting.");
  if (capabilities?.agent_engine !== capabilityEngine) throw new Error("The selected extension form engine is unavailable with this provider. Change the extension setting or provider.");
  if (custom?.enabled && capabilities?.planner !== "custom") throw new Error("ApplyShortly needs an update before this custom provider can use the selected form engine.");
  if (capabilities.guarded_commands !== true) throw new Error("Update ApplyShortly before starting the form agent; this server does not support guarded commands.");
  if (!custom?.enabled && capabilities.agent_engine === "ai_led" && capabilities.local_planner !== true) throw new Error("Update ApplyShortly before starting the unified extension agent.");
  const sources = await pageSources();
  if (modelDriven && (customProviderChanging || revision !== customProviderRevision)) throw new Error("AI provider changed. Start a new form session.");
  const modelSession = crypto.randomUUID();
  const lookupSaved = async (question: string) => {
    const hit = await b.suggestAnswer({ question, application_id: id, allow_generate: false }).catch(() => null);
    if (hit?.source === "answer_bank" && typeof hit.answer === "string" && hit.answer.trim()) {
      return { answer: hit.answer.trim(), ...(typeof hit.answer_id === "number" ? { answer_id: hit.answer_id } : {}) };
    }
    return null;
  };
  const createRuleStep = (handoffOnly = false) => ruleAgent(p, app, {
    get fillOptional() { return liveFillOptional(owner); },
    lookupSaved,
    handoffOnly,
  });
  const createFormAgentStep = () => formAgent(custom, p, app, async (config, messages, maxTokens, look) => {
    if (revision !== customProviderRevision || customProviderChanging) throw new Error("AI provider changed. Start a new form session.");
    // One agent for every provider: the same message history and tool results go to the platform gateway or to the user's own provider.
    if (custom?.enabled) return completeTools(config, messages, maxTokens, { images: look?.images, tools: TOOL_CATALOG.filter((t) => !look?.tool_names || look.tool_names.includes(t.name)), history: look?.history ?? [], results: look?.results });
    const current = await settings();
    if (current.token !== owner.token || current.baseUrl !== owner.baseUrl) throw new Error("Account changed. Start a new form session.");
    const turn = { session_id: modelSession, application_id: id, request_id: crypto.randomUUID(), messages, max_output_tokens: maxTokens };
    try {
      return await b.agentModel(modelBody(turn, look));
    } catch (error: any) {
      // A platform from before the agent kept a message history rejects the new fields (422).
      // Only when the rejected field is one of the new ones; any other 422 (a message too long, say) keeps its own text, which names the field.
      if (error?.status === 422 && /\b(?:history|results|native_tools|allow_js|tool_names|images)\b.*(?:extra|not permitted|forbidden)/i.test(String(error?.message ?? ""))) throw new Error("Update ApplyShortly: this server does not support the form agent's message history yet.");
      throw error;
    }
  }, undefined, owner.aiDrafts, undefined, { vision: owner.agentVision !== false, get fillOptional() { return liveFillOptional(owner); }, get allowDrafts() { return liveAiDrafts(owner); }, get autoApply() { return autoSubmit || liveAutoApply(owner); }, searchSavedAnswers: (query: string) => b.searchAnswers(query, 5), debug, onState: (state) => { void chrome.storage.session.set({ [`agentState:${tabId}`]: state }).catch(() => {}); } });
  const canUseAgent = async () => {
    if (custom?.enabled) return true;
    const account = await b.account().catch(() => null);
    if (account?.billing_enabled === true && typeof account?.credits === "number" && account.credits <= 0) return false;
    return true;
  };
  const agent = new Agent({
    tabId,
    appId: id,
    driver: new TabDriver(tabId, sources),
    startUrl: url,

    verifiedCommands: capabilities?.verified_commands === true,
    step: isAuto
      ? autoAgent(() => createRuleStep(true), createFormAgentStep, () => createRuleStep(false), { canUseAgent })
      : capabilities.agent_engine === "ai_led"
        ? createFormAgentStep()
        : createRuleStep(false),
    fallbackStep: capabilities.agent_engine === "ai_led" && !custom?.enabled && allowCreditFallback && owner.disableCreditFallback !== true
      ? () => {
        void chrome.storage.session.remove(`agentState:${tabId}`).catch(() => {});
        return createRuleStep(false);
      }
      : null,
    files: agentFiles(p, app),
    notify: async (message) => {
      // Keep approval in this background run across page navigation, and deliver it
      // once. Status lookups and reloads must never replay a submission choice.
      const current = await settings();
      if (current.token !== owner.token || current.baseUrl !== owner.baseUrl) autoSubmit = false;
      const submit = autoSubmit && message.status === "ready" && !message.captchaPending;
      if (["ready", "failed", "stopped", "submitted"].includes(message.status)) autoSubmit = false;
      setAttentionBadge(agent.driver.tabId, message.status === "waiting");
      return chrome.tabs.sendMessage(agent.driver.tabId, { ...message, planner: agent.planner, autoSubmit: submit }, { frameId: 0 }).catch(() => {});
    },
    report: (event, res, pageUrl) => agentReport(id, event, res, pageUrl, agent.driver.tabId, modelSession),
  });
  agent.planner = modelDriven ? custom?.enabled ? "custom" : "platform" : "rules";
  agent.driver.onTabChanged = async (nextId, nextUrl) => {
    agent.tabId = nextId;
    agents.set(nextId, agent);
    await setTab(nextId, { appId: id, origin: new URL(nextUrl).origin, tracked: id !== null });
  };
  agents.set(tabId, agent);
  if (id !== null) await b.report({ application_id: id, event: "opened", url: url.slice(0, 2000), ...troubleshootingFields(modelSession) }).catch(() => {});
  await chrome.storage.session.set({ [runKey(tabId)]: { appId: id, session: modelSession, url: url.split(/[?#]/)[0]!.slice(0, 2000), worker: WORKER_ID } }).catch(() => {});
  agent.runPromise = agent.run();
  void agent.runPromise.finally(async () => {
    // Only this run's marker: a newer run in the same tab keeps its own.
    const key = runKey(tabId);
    const marker = (await chrome.storage.session.get(key).catch(() => ({})))[key];
    if (marker?.session === modelSession) await chrome.storage.session.remove(key).catch(() => {});
  });
  return { started: true, appId: id };
}

function agentControl(tabId, action, text) {
  const agent = agents.get(tabId);
  if (!agent) throw Object.assign(new Error("The agent isn't running in this tab."), { code: "agent_not_running" });
  if (action === "reply" || action === "message") {
    if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new Error("Type an answer first.");
    if (action === "message") agent.message(text.trim());
    else agent.reply(text.trim());
  } else if (["skip", "resume", "pause", "stop"].includes(action)) {
    agent[action]();
  } else {
    throw new Error("Unknown agent action.");
  }
  return true;
}

function setBadge(tabId, text, color) {
  try {
    void Promise.resolve(chrome.action?.setBadgeText?.({ tabId, text })).catch(() => {});
    if (text) void Promise.resolve(chrome.action?.setBadgeBackgroundColor?.({ tabId, color })).catch(() => {});
  } catch { /* no toolbar badge here */ }
}

// A form agent waiting for the user's answer shows "!" on the toolbar icon until answered.
const waitingTabs = new Set();

/** A "!" on the toolbar icon of the tab whose form agent is waiting for the user's answer. */
function setAttentionBadge(tabId, waiting) {
  if (tabId == null) return;
  if (waiting) waitingTabs.add(tabId);
  else waitingTabs.delete(tabId);
  setBadge(tabId, waiting ? "!" : "", "#b45309");
}

function agentStatus(tabId) {
  const agent = agents.get(tabId);
  if (!agent) return null;
  return { type: "agentUpdate", guarded_commands: true, status: agent.status, log: agent.log.slice(-40), appId: agent.appId, ...agent.progress, ...agent.last, ...(agent.last?.debug ? { recoveries: agent.recoveries.slice(-40) } : {}), planner: agent.planner };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  waitingTabs.delete(tabId);
  const agent = agents.get(tabId);
  if (agent?.tabId === tabId) agent.stop("The tab was closed.", "tab_closed");
  agents.delete(tabId);
});

/** A content script on a web page, as opposed to an extension page (which can also be a tab). */
const fromPage = (sender) => Boolean(sender.tab) && /^https?:/.test(sender.url ?? "");

// Clear any lingering legacy externalBrowser key from older installs.
void chrome.storage.local.remove("externalBrowser").catch(() => {});

const handlers = {
  browserSignIn: async (msg) => browserSignIn(await platformOrigin(), msg.interactive !== false),
  customAISettings: async () => {
    const custom = await getCustomAI();
    if (!custom) return null;
    const support = providerSupport(custom);
    return {
      baseUrl: custom.baseUrl,
      model: custom.model,
      enabled: custom.enabled,
      hasKey: Boolean(custom.apiKey),
      supportsTools: custom.supportsTools !== false,
      supportsVision: custom.supportsVision !== undefined ? Boolean(custom.supportsVision) : support.vision,
    };
  },
  saveCustomAI: async (msg) => {
    await bridge("account");
    const baseUrl = endpoint(msg.baseUrl);
    const model = typeof msg.model === "string" ? msg.model.trim() : "";
    if (!model || model.length > 200) throw new Error("Enter a model identifier.");
    let apiKey = typeof msg.apiKey === "string" ? msg.apiKey.trim() : "";
    if (apiKey.length > 4096) throw new Error("API key is too long.");
    if (!apiKey && !msg.clearKey) {
      const existing = await getCustomAI();
      if (existing?.apiKey && existing.baseUrl === baseUrl) {
        apiKey = existing.apiKey;
      }
    }
    const origin = new URL(baseUrl).origin + "/*";
    if (!await chrome.permissions.contains({ origins: [origin] })) throw new Error("Allow access to the provider before saving.");
    customProviderRevision += 1;
    for (const agent of new Set(agents.values())) if (agent.planner !== "rules") agent.stop("AI provider changed. Start a new form session.");
    const supportsTools = msg.supportsTools !== false;
    const supportsVision = msg.supportsVision !== undefined ? Boolean(msg.supportsVision) : providerSupport({ baseUrl, model: model || "" }).vision;
    await chrome.storage.local.set({ customAI: { baseUrl, model, apiKey, enabled: true, supportsTools, supportsVision } });
    return true;
  },
  disableCustomAI: async () => {
    customProviderRevision += 1;
    customProviderChanging = true;
    try {
      for (const agent of new Set(agents.values())) if (agent.planner === "custom") agent.stop("AI provider disabled. Start a new form session.");
      await chrome.storage.local.remove("customAI");
      return true;
    } finally { customProviderChanging = false; }
  },
  testCustomAI: async (msg?: any) => {
    await bridge("account");
    let configToTest: any;
    if (msg?.baseUrl) {
      const baseUrl = endpoint(msg.baseUrl);
      const model = typeof msg.model === "string" ? msg.model.trim() : "";
      if (!model || model.length > 200) throw new Error("Enter a model identifier.");
      let apiKey = typeof msg.apiKey === "string" ? msg.apiKey.trim() : "";
      if (!apiKey) {
        const existing = await getCustomAI();
        if (existing?.apiKey && existing.baseUrl === baseUrl) {
          apiKey = existing.apiKey;
        }
      }
      configToTest = {
        baseUrl,
        model,
        apiKey,
        supportsTools: msg.supportsTools !== false,
        supportsVision: msg.supportsVision !== undefined ? Boolean(msg.supportsVision) : providerSupport({ baseUrl, model }).vision,
      };
    } else {
      configToTest = await getCustomAI();
      if (!configToTest?.enabled) throw new Error("No saved provider to test. Fill in the details and choose Test connection or Save first.");
    }
    const revision = customProviderRevision;
    await complete(configToTest, [{ role: "user", content: "Reply with OK." }]);
    if (revision !== customProviderRevision) throw new Error("Provider changed during the test. Test the saved provider again.");
    testedProviderRevision = revision;
    return true;
  },
  aiSettings: async () => (await bridge("account")).aiSettings(),
  selectAI: async (msg) => {
    if (msg.mode !== "platform") throw new Error("Configure Custom AI provider on this device.");
    return (await bridge("account")).selectAI({ mode: "platform" });
  },
  deleteAIProvider: async () => {
    if (testedProviderRevision !== customProviderRevision) throw new Error("Test your saved on-device provider before deleting the retained key.");
    const custom = await getCustomAI();
    if (!custom?.enabled) throw new Error("Save and test your provider first.");
    const host = new URL(custom.baseUrl).hostname;
    const provider = ({ "api.openai.com": "openai", "api.anthropic.com": "anthropic", "generativelanguage.googleapis.com": "gemini" })[host];
    if (!provider) throw new Error("Use the matching provider preset to test and remove its retained server key.");
    testedProviderRevision = -1;
    return (await bridge("account")).deleteAIProvider(provider);
  },
  openWebsite: (msg) => openWebsite(msg.path),
  // Settings page only (not in CONTENT_MESSAGES): the one-time data notice.
  dataNotice: async () => ({ agreed: await dataNoticeAgreed(), version: DATA_NOTICE_VERSION }),
  agreeDataNotice: async () => {
    await chrome.storage.local.set({ dataNotice: { version: DATA_NOTICE_VERSION, agreedAt: new Date().toISOString() } });
    return true;
  },
  connectionSettings: async () => {
    const s = await settings();
    return { baseUrl: s.baseUrl, configured: Boolean(s.token), extensionEngine: s.extensionEngine, agentVision: s.agentVision !== false, fillOptional: s.fillOptional !== false, aiDrafts: s.aiDrafts, autoApply: s.autoApply === true, autoShowLauncher: s.autoShowLauncher !== false, autoCheckJobs: s.autoCheckJobs !== false, launcherHiddenSites: hiddenSites(s), saveLearnedAnswers: s.saveLearnedAnswers !== false, autopilotWindows: s.autopilotWindows !== false, connectionType: s.connectionType ?? "manual" };
  },
  saveManualConnection: async (msg) => {
    const baseUrl = await platformOrigin();
    if ((await settings()).token) throw new Error("Revoke the current API key in ApplyShortly before replacing it.");
    if (typeof msg.token !== "string" || !msg.token.trim()) throw new Error("Enter your API key.");
    await clearConnection();
    await chrome.storage.local.set({ baseUrl, token: msg.token.trim(), connectionType: "manual" });
    return true;
  },
  pairingStart: async () => pairingStart(await platformOrigin()),
  pairingPoll: () => pairingPoll(),
  pairingCancel: () => chrome.storage.session.remove(["pairing", "browserLogin"]),
  disconnect: async () => {
    try { await (await bridge("account")).disconnect(); }
    catch (error: any) { if (error?.status !== 401) throw error; }
    await clearConnection();
    return true;
  },
  panelPreference: async (msg) => {
    if (typeof msg.minimized === "boolean") await chrome.storage.local.set({ panelMinimized: msg.minimized });
    return Boolean((await chrome.storage.local.get("panelMinimized")).panelMinimized);
  },
  // The user is holding the mouse on the panel: the agent's own clicks and keys wait until they let go.
  panelPointer: (msg: any, sender: any) => {
    agents.get(sender.tab.id)?.driver?.setPointerHeld?.(msg.down === true);
    return true;
  },
  hello: async (msg, sender) => {
    const tabUrl = sender.url || msg.url;
    const greeting: any = await hello(sender.tab.id, tabUrl, msg.reloaded === true);
    // The job card: allowed where the launcher may detect forms, unless the user turned it off.
    // Never in an unattended Autopilot window: nobody is there to read it.
    const s = await settings();
    const allowed = !greeting?.unattended && isAllowedPageHost(s, tabUrl) && await dataNoticeAgreed();
    return { ...greeting, jobCheck: allowed && jobCheckOn(s, tabUrl) };
  },
  ...jobCardHandlers({ bridge, getTab, openWebsite, chrome }),
  webSession: async (msg, sender) => {
    if (new URL(sender.url).origin !== await platformOrigin()) throw new Error("Message not permitted.");
    return websiteSession(msg.signedIn === true);
  },
  start: (msg, sender) => start(
    fromPage(sender) ? sender.tab.id : msg.tabId,
    fromPage(sender) ? sender.url : msg.url,
    Boolean(msg.allowUntracked),
    msg.autoSubmit === true,
  ),
  context: (msg, sender) => context(msg.appId ?? null, sender.tab?.id, sender.url, msg.page),
  // The floating button's menu: never show it on this site, or turn it off everywhere.
  launcherHideSite: async (_msg: any, sender: any) => {
    if (!fromPage(sender)) return false;
    const site = launcherSite(sender.url);
    const sites = hiddenSites(await settings());
    if (site && !sites.includes(site)) await chrome.storage.local.set({ launcherHiddenSites: [...sites, site].slice(-500) });
    return true;
  },
  launcherTurnOff: async (_msg: any, sender: any) => {
    if (!fromPage(sender)) return false;
    await chrome.storage.local.set({ autoShowLauncher: false });
    return true;
  },
  launcherShowEverywhere: async (_msg: any, sender: any) => {
    if (fromPage(sender)) return false; // only from the settings page
    await chrome.storage.local.set({ launcherHiddenSites: [] });
    return true;
  },
  suggest: async (msg) => {
    const b = await bridge();
    if (msg.allowGenerate) throw new Error("AI drafting is available only in the agent engine.");
    return b.suggestAnswer({ question: msg.question, application_id: msg.appId ?? null, allow_generate: false });
  },
  // The panel's Assistant tab: fields and values come from the page, nothing is stored.
  assist: async () => {
    throw new Error("Use the agent engine for AI assistance.");
  },
  resume: async (msg: any) => {
    const p = await profile();
    const app = msg?.appId != null ? await (await bridge()).application(msg.appId).catch(() => null) : null;
    return agentFiles(p, app)("resume");
  },
  coverLetter: async (msg: any) => {
    const p = await profile();
    const app = msg?.appId != null ? await (await bridge()).application(msg.appId).catch(() => null) : null;
    return agentFiles(p, app)("cover_letter");
  },
  report: async (msg, sender) => {
    if (msg.event.application_id == null) return null;
    if (msg.event.event === "submission_attempted" && sender.tab) {
      const tab = await getTab(sender.tab.id);
      // The page as it was before the first click, for the AI submit check (kept across a page change).
      const beforeText = typeof msg.beforeText === "string" ? msg.beforeText.slice(0, PAGE_TEXT_CHARS) : "";
      if (tab) await setTab(sender.tab.id, { ...tab, attemptPending: true, attemptText: tab.attemptText || beforeText });
    }
    const result = ["submission_attempted", "submitted"].includes(msg.event.event)
      ? await syncOutcome(msg.event) : await (await bridge()).report(msg.event);
    if (msg.event.event === "submitted" && sender.tab) {
      const running = agents.get(sender.tab.id);
      if (running && !running.stopped) running.stop("Application submitted.", null);
      await clearTab(sender.tab.id);
      await autopilotAttempted(sender.tab.id, { confirmed: true });
    }
    return result;
  },
  // A submit attempt the page didn't confirm by itself: one AI read of the page before and after
  // the click, once per attempt, only for the engines that use AI (the Rule based engine never
  // calls a model). It can only confirm; anything else leaves the attempt for the user to check.
  submitCheck: async (msg: any, sender: any) => {
    const tabId = sender.tab?.id;
    const tab = tabId !== undefined ? await getTab(tabId) : null;
    if (!tab?.attemptPending || tab.appId == null || tab.submitChecked) return null;
    const owner = await settings();
    if (owner.extensionEngine !== "ai_led" && owner.extensionEngine !== "auto") return null;
    const before = String(tab.attemptText ?? "");
    const after = String(msg.afterText ?? "").slice(0, PAGE_TEXT_CHARS);
    if (!before || !pageChanged(before, after)) return null;
    await setTab(tabId, { ...tab, submitChecked: true });
    const input = { url: String(sender.url ?? "").split("#")[0].slice(0, 2000), before_text: before, after_text: after };
    const custom = await getCustomAI();
    if (custom?.enabled) return customSubmitCheck(custom, input).catch(() => null);
    const screenshot = owner.agentVision !== false ? await captureTabJpeg(sender.tab).catch(() => undefined) : undefined;
    const res = await (await bridge()).submitCheck({ application_id: tab.appId, ...input, ...(screenshot ? { screenshot } : {}) }).catch(() => null);
    // The platform gates the answer too; the same gate here keeps an older or faulty server from confirming on its own.
    return res ? verifySubmitCheck(res.verdict, res.evidence, before, after) : null;
  },
  // The Apply button's check: is the form on this page a job application? One answer per address
  // for the browser session; an error answers "unclear" (the button stays) and is asked again later.
  formCheck: async (msg: any, sender: any) => {
    const input = formCheckInput(msg.page, String(sender.url ?? ""));
    // Nothing from a page goes to ApplyShortly or an AI provider before the data notice is agreed.
    if (!input.url || !input.fields.length || !(await dataNoticeAgreed())) return "unclear";
    const key = formCheckCacheKey(input);
    const cached = (await chrome.storage.session.get(key))[key];
    if (cached?.verdict) return formCheckVerdict(cached.verdict);
    const custom = await getCustomAI();
    const verdict = custom?.enabled
      ? await customFormCheck(custom, input).catch(() => null)
      : await bridge().then((b) => b.formCheck(input)).then((r) => formCheckVerdict(r?.verdict)).catch(() => null);
    if (verdict) await chrome.storage.session.set({ [key]: { verdict, at: Date.now() } });
    return verdict ?? "unclear";
  },
  // Auto apply clicked the form's Submit button in this tab.
  autoApplied: (_msg: any, sender: any) => autopilotAttempted(sender.tab.id),
  status: (msg: any) => status(msg.tabId, msg.url),
  // From the page's panel: its own tab. From an extension page: the tab it names.
  agentStart: (msg: any, sender: any) => (fromPage(sender)
    ? agentStart(sender.tab.id, sender.url, msg.appId ?? null, msg.autoSubmit === true, false, true, msg.page ?? null)
    : agentStart(msg.tabId, msg.url, msg.appId ?? null, msg.autoSubmit === true, msg.debug === true, msg.disableCreditFallback !== true, msg.page ?? null)), // debug & disableCreditFallback only from an extension page (test harnesses), never from a web page
  agentControl: (msg: any, sender: any) => agentControl(fromPage(sender) ? sender.tab.id : msg.tabId, msg.action, msg.text),
  agentStatus: (msg: any, sender: any) => agentStatus(fromPage(sender) ? sender.tab.id : msg.tabId),
  openOptions: () => chrome.runtime.openOptionsPage(),
  // The sidebar: its settings, the account and this page, and the website's pages it links to.
  panelPrefs: (msg: any) => panelPrefs(msg.set),
  panelStatus: (_msg: any, sender: any) => panelStatus(sender.tab.id, sender.url),
  openApplications: () => openWebsite("/applications"),
  openAddJob: (_msg: any, sender: any) => openWebsite(`/applications?${new URLSearchParams({ add: "1", url: sender.url })}`),
  openProfile: () => openWebsite("/profile?from=extension"),
  // The panel's "Verify on ApplyShortly": the run to verify ("Yes, I submitted it"), else In progress,
  // where unconfirmed submissions wait (Verify outcome).
  openSubmissionCheck: (msg: any) => openWebsite(Number.isInteger(msg.runId) && msg.runId > 0
    ? `/applications/runs/${msg.runId}`
    : "/applications?tab=in-progress"),
  test: async () => {
    profileCache = null;
    return status(undefined, undefined);
  },
};

// Keyboard shortcut (Alt+Shift+F by default): open the panel on the page and start.
// An untracked page is filled without asking. If starting fails (not connected, a lookup error), the page
// runs it itself, so the panel shows the reason with a way to fix it.
async function openPanel(tab: any) {
  if (!tab?.id) return;
  if (!/^https?:/.test(tab.url ?? "")) return void openWebsite("/applications").catch(() => {});
  try {
    await start(tab.id, tab.url, true);
  } catch (err: any) {
    console.warn("[JobHunt] could not start:", err?.message);
    await sendToTab(tab.id, { type: "run", appId: null }).catch(() => {});
  }
}
chrome.commands?.onCommand.addListener((command, tab) => { if (command === "autofill") void openPanel(tab); });

// The toolbar icon opens the sidebar on the page, or closes it when it is open (there is no popup). Pages the extension can't run on open ApplyShortly.
async function openSidebar(tab: any) {
  if (!tab?.id) return;
  if (!/^https?:/.test(tab.url ?? "")) return void openWebsite("/applications").catch(() => {});
  try {
    await sendToTab(tab.id, { type: "toggleSidebar" });
  } catch (err: any) {
    console.warn("[JobHunt] could not open the sidebar:", err?.message);
    await openWebsite("/applications").catch(() => {});
  }
}
chrome.action?.onClicked?.addListener((tab) => void openSidebar(tab));

const clip = (value: any, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** The page's job for drafting on an untracked page, trimmed to the API's limits; none without a title. */


const CONTENT_MESSAGES = new Set(["hello", "context", "suggest", "assist", "resume", "coverLetter", "report", "openOptions", "openProfile", "openSubmissionCheck", "panelPreference", "panelPointer", "webSession", "agentStart", "agentControl", "agentStatus", "autoApplied", "submitCheck", "formCheck", "launcherHideSite", "launcherTurnOff", "panelPrefs", "panelStatus", "openApplications", "openAddJob", ...JOB_CARD_MESSAGES]);

async function dispatch(msg: any, sender: any) {
  await storageReady;
  if (!msg || typeof msg !== "object" || sender.id !== chrome.runtime.id) throw new Error("Invalid extension message.");
  const handler = handlers[msg.type];
  if (!handler) throw new Error("Unknown extension message.");
  const senderBaseUrl = typeof sender.url === "string" ? sender.url.split(/[?#]/, 1)[0] : "";
  const extensionPage = ["src/ui/options.html"].some((path) => senderBaseUrl === chrome.runtime.getURL(path));
  if (!extensionPage) {
    if (!sender.tab || !/^https?:/.test(sender.url ?? "") || !CONTENT_MESSAGES.has(msg.type)) throw new Error("Message not permitted.");
    // "resume" and "coverLetter" name an application to get its own files, so they are held to the tab's application too.
    if (["context", "suggest", "assist", "report", "agentStart", "resume", "coverLetter"].includes(msg.type)) {
      const current = await getTab(sender.tab.id);
      const appId = msg.type === "report" ? msg.event?.application_id : (msg.appId ?? null);
      // A null id claims nothing (the handlers resolve the application from the page URL), so a stale
      // tab record, e.g. an earlier job in this tab, must not block it. Only a concrete id has to match.
      if (appId != null && (appId !== (current?.appId ?? null) || (current && current.origin !== new URL(sender.url).origin))) throw new Error("Application context changed. Start autofill again.");
    }
  }
  if (msg.type === "assist" && (!Array.isArray(msg.messages) || !msg.messages.length || !Array.isArray(msg.fields) || !msg.fields.length)) throw new Error("Nothing to send.");
  if (msg.type === "suggest" && (typeof msg.question !== "string" || msg.question.length < 3 || msg.question.length > 1000)) throw new Error("Invalid question.");
  try { return await handler(msg, sender); }
  catch (error: any) { if (error?.status === 401) await clearConnection(); throw error; }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  dispatch(msg, sender)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: err?.message ?? String(err), status: err?.status, code: err?.code, runId: err?.runId }));
  return true;
});

// A public origin-only config is safe to distribute. Never seed credentials from files.
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await storageReady;
  await platformOrigin();
  await ensureAutopilotAlarm();
  if (reason === "install" && !(await settings()).token) await chrome.runtime.openOptionsPage();
  // Already signed in from an earlier version: show the data notice once; pages wait for it.
  else if (reason === "update" && (await settings()).token && !(await dataNoticeAgreed())) await chrome.runtime.openOptionsPage();
});

// A new connection (sign-in on the website or in settings) shows the data notice if it isn't agreed yet.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.token?.newValue || changes.token.oldValue) return;
  void dataNoticeAgreed().then((agreed) => { if (!agreed) return chrome.runtime.openOptionsPage(); }).catch(() => {});
});

// The browser reconnects by itself once the user has connected it (a browser start, an
// extension reload or a service-worker restart); Stop turns that off.
