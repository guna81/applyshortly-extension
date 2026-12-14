import { candidateContext } from "../src/shared/candidate-context.js";
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { endpoint, canDraft, customAssist, providerSupport } from "../src/shared/custom-ai.js";
// Changed 2026-11-18: background.js now builds the form agent (src/agent-based/form-agent.js) and the tool catalog; the harness strips imports, so they are supplied here.
import { formAgent } from "../src/agent-based/form-agent.js";
import { ruleAgent } from "../src/rule-based/rule-agent.js";
import { TOOL_CATALOG } from "../src/agent-based/tools.js";
// Changed 2026-11-17: background.js now imports modelBody (src/shared/model-turn.js); the harness strips imports, so it is supplied here.
import { modelBody } from "../src/shared/model-turn.js";
import { completeTools } from "../src/shared/custom-ai.js";
import { autoApplyUrl } from '../src/shared/bridge.js';
import { webcrypto } from 'node:crypto';
// Added 2026-12-10: background.js imports the job card service; the harness strips imports, so it is supplied here.
import { JOB_CARD_MESSAGES, jobCardHandlers, tailorPath } from '../src/job-card-service.js';
// Added 2026-12-13: background.js imports the AI submit check; the harness strips imports, so it is supplied here.
import { PAGE_TEXT_CHARS, customSubmitCheck, pageChanged, verifySubmitCheck } from '../src/shared/submit-check.js';

function harness({ autofillId = null, autoCode = null, claimed = false, blocked = false, revoked = false, accountRevoked = false, wrongState = false, wrongCallback = false, cancelExchange = false, configStatus = 200, invalidConfig = false, configNetworkError = false, signedOut = false, declined = false, noProfile = false, autopilotItem = null, reportFailures = 0, packagedOrigin = "http://localhost:3000", engine = "rules_led", customNegotiation = true, capabilityFailure = false, localPlanner = true, appFiles = {}, profileFiles = {}, sessionData = {}, dataNotice = true, missingApps = [], lookupApp = null, submitCheckAnswer = { verdict: 'unclear', evidence: '' } } = {}) {
  const local = { baseUrl: 'http://localhost:3000', token: 'fixture-bearer', aiDrafts: false, extensionEngine: engine, ...(dataNotice ? { dataNotice: { version: '2026-12-13' } } : {}) };
  const session = { ...sessionData };
  const access = [];
  const calls = [];
  const agentInstances = [];
  let listener;
  let alarmListener;
  const storageListeners = [];
  const openTabs = [
    { id: 10, url: 'https://example.com/apply' },
    { id: 21, url: 'https://www.acme.example/careers/1' },
    { id: 22, url: 'https://acme.example/careers/2' },
  ];
  const timers = [];
  const area = (data, name) => ({
    setAccessLevel: async (value) => access.push(value.accessLevel),
    get: async (keys) => keys === null ? { ...data } : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((key) => key in data).map((key) => [key, data[key]])),
    set: async (value) => {
      const changes = {};
      for (const [k, v] of Object.entries(value)) {
        changes[k] = { oldValue: data[k], newValue: v };
        data[k] = v;
      }
      if (name === 'local') {
        for (const fn of storageListeners) fn(changes, 'local');
      }
    },
    remove: async (keys) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; },
    clear: async () => { for (const key of Object.keys(data)) delete data[key]; },
  });
  const runtime = {
    id: 'fixture-extension', getURL: (path) => `chrome-extension://fixture-extension/${path}`,
    onMessage: { addListener: (fn) => { listener = fn; } }, onInstalled: { addListener() {} }, openOptionsPage: async () => { calls.push('openOptions'); },
  };
  class BridgeError extends Error { constructor(status, message, code) { super(message); this.status = status; if (code) this.code = code; } }
  class JobHuntBridge {
    agentCapabilities(custom, choice) { calls.push({ capabilities: custom, choice }); if (capabilityFailure) return Promise.reject(new Error('Offline')); return Promise.resolve({ extension_engine: choice, guarded_commands: true, local_planner: localPlanner, agent_engine: engine, verified_commands: true, ...(custom && customNegotiation ? { planner: "custom" } : {}) }); }
    submitCheck(body) { calls.push({ submitCheck: body }); return Promise.resolve({ confirmed: submitCheckAnswer.verdict === 'submitted', ...submitCheckAnswer }); }
    agentModel(body) { calls.push({ agentModel: body }); return Promise.resolve({ text: JSON.stringify({ status: "ask_user", message: "Need answer", question: { kind: "question", text: "Please answer" } }) }); }
    agentStep(body) { calls.push({ agentStep: body }); return Promise.resolve({}); }
    aiSettings() { return { mode: "platform", configured: [] }; }
    selectAI(body) { calls.push({ selectedAI: body }); return { ...body, configured: [] }; }
    saveAIProvider(provider, body) { calls.push({ savedProvider: provider, body }); return { mode: "platform", configured: [{ provider, model: body.model }] }; }
    deleteAIProvider(provider) { calls.push({ deletedProvider: provider }); return { mode: "personal", provider, configured: [] }; }
    account() { if (accountRevoked) throw new BridgeError(401, 'Revoked'); return { name: 'Fixture', email: 'fixture@example.com', credits: 30, plan: "pro", billing_enabled: true, ai: { mode: 'platform' }, has_profile: !noProfile, contact_ready: !noProfile, resume_ready: !noProfile }; }
    profile() { if (noProfile) throw new BridgeError(404, 'Profile not created yet'); return { full_name: 'Fixture', ...profileFiles }; }
    resume(url) { calls.push({ file: url }); return Promise.resolve({ name: 'resume.pdf', type: 'application/pdf', base64: 'UkVT' }); }
    coverLetter(url) { calls.push({ file: url }); return Promise.resolve(url.includes('missing') ? null : { name: 'Fixture_Cover_Letter.pdf', type: 'application/pdf', base64: 'Q0w=' }); }
    async application(id) { calls.push({ application: id }); if (blocked) throw new BridgeError(409, 'Verify the previous submission'); if (missingApps.includes(id)) throw new BridgeError(404, 'Application not found'); return { id, ...appFiles }; }
    claimAutoApply(id, code) { calls.push({ claim: { id, code } }); return { auto_submit: claimed }; }
    lookup(url) { calls.push({ lookup: url }); if (blocked) throw new BridgeError(409, 'Verify the previous submission'); return lookupApp; }
    trackApplication(body) { calls.push({ tracked: body }); return { id: 91, title: body.title, status: 'saved' }; }
    websiteTicket() { return { ticket: 'fixture-short-lived-ticket' }; }
    suggestAnswer(body) { calls.push({ suggest: body }); return { answer: null, source: "none", needs_review: true }; }
    assistFill(body) { calls.push({ assist: body }); return { reply: 'ok', updates: {}, warnings: [], done: false, choices: [] }; }
    disconnect() { calls.push('revoke'); if (revoked) throw new BridgeError(401, 'Revoked'); }
    autopilotNext() { calls.push('autopilotNext'); return autopilotItem; }
    async report(event) { calls.push({ report: event }); if (reportFailures-- > 0) throw new BridgeError(0, 'Offline'); return { application_id: event.application_id, status: 'queued' }; }
  }
  class FakeAgent {
    constructor(opts) { Object.assign(this, opts); this.status = 'running'; this.stopped = false; this.log = []; this.last = {}; agentInstances.push(this); calls.push({ agent: { tabId: opts.tabId, appId: opts.appId } }); }
    run() { calls.push('agentRun'); return Promise.resolve(); }
    reply(text) { calls.push({ agentReply: text }); }
    skip() { calls.push('agentSkip'); }
    resume() { calls.push('agentResume'); }
    pause() { calls.push('agentPause'); }
    stop() { this.stopped = true; calls.push('agentStop'); }
  }
  const chrome = {
    storage: { local: area(local, 'local'), session: area(session, 'session'), onChanged: { addListener: (fn) => { storageListeners.push(fn); } } }, runtime,
    permissions: { contains: async () => true },
    identity: {
      getRedirectURL: (path) => `https://fixture-extension.chromiumapp.org/${path}`,
      launchWebAuthFlow: async ({ url, interactive }) => {
        calls.push({ loginUrl: url, interactive });
        if (signedOut && !interactive) throw new Error("Not signed in");
        const params = new URL(url).searchParams;
        const callback = wrongCallback ? 'https://evil.example/applyshortly' : params.get('redirect_uri');
        const answer = declined && params.get('prompt') === 'none' ? { error: 'login_required' } : { code: 'fixture-one-time-code' };
        return `${callback}?${new URLSearchParams({ ...answer, state: wrongState ? 'wrong-state' : params.get('state') })}`;
      },
    },
    tabs: { get: async () => ({ title: 'Engineer at Acme' }), query: (_q, cb) => cb(openTabs), onRemoved: { addListener() {} }, create: async (value) => calls.push(value), remove: async (id) => calls.push({ removedTab: id }), sendMessage: async (tabId, message) => { calls.push({ tabMessage: { tabId, message } }); } },
    alarms: { get: async () => undefined, create: (name, info) => calls.push({ alarm: name, info }), onAlarm: { addListener: (fn) => { alarmListener = fn; } } },
    windows: { create: async (options) => { calls.push({ window: options }); return { id: 99, tabs: [{ id: 55 }] }; } },
    commands: { onCommand: { addListener() {} } }, scripting: {},
    action: { setBadgeText: async (value) => { calls.push({ badge: value }); }, setBadgeBackgroundColor: async (value) => { calls.push({ badgeColor: value }); } },
  };
  const source = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '').replace(/^/, 'const { BridgeError, JobHuntBridge, autoApplyCodeFromUrl, autoApplyUrl, autofillIdFromUrl, Agent, TabDriver, endpoint, complete, canDraft, customAssist, formAgent, ruleAgent, TOOL_CATALOG, completeTools, candidateContext, modelBody, providerSupport, JOB_CARD_MESSAGES, jobCardHandlers, tailorPath, PAGE_TEXT_CHARS, customSubmitCheck, pageChanged, verifySubmitCheck } = fixtures;\n');
  vm.runInNewContext(source, { chrome, setTimeout: (fn, ms) => timers.push({ fn, ms }), URL, URLSearchParams, Uint8Array, TextEncoder, btoa, crypto: webcrypto, Date, console, fixtures: { PAGE_TEXT_CHARS, pageChanged, verifySubmitCheck, customSubmitCheck: (config, input) => customSubmitCheck(config, input, async (config, messages) => { calls.push({ customRequest: { config, messages } }); return JSON.stringify(submitCheckAnswer); }), JOB_CARD_MESSAGES, jobCardHandlers, tailorPath, modelBody, formAgent, ruleAgent, TOOL_CATALOG, completeTools, endpoint, canDraft, candidateContext, providerSupport, customAssist: (config, input, profile) => customAssist(config, input, profile, async (config, messages) => { calls.push({ customRequest: { config, messages } }); return JSON.stringify({ reply: "Optional source is blank.", updates: [], done: true }); }), complete: async (config, messages) => { calls.push({ customRequest: { config, messages } }); return "Fixture draft"; }, BridgeError, JobHuntBridge, autoApplyUrl, autoApplyCodeFromUrl: () => autoCode, autofillIdFromUrl: () => autofillId, Agent: FakeAgent, TabDriver: class { constructor(tabId) { this.tabId = tabId; } } }, fetch: async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("platform.json")) return { ok: true, json: async () => ({ baseUrl: packagedOrigin }) };
    if (url.endsWith(".js")) return { ok: true, text: async () => `// ${url}` }; // the agent's page scripts
    if (url.includes('/browser/config')) {
      if (configNetworkError) throw new Error('fetch failed');
      return { ok: configStatus === 200, status: configStatus, json: async () => invalidConfig ? {} : ({ enabled: true }) };
    }
    if (url.endsWith('/browser/exchange')) {
      if (cancelExchange) await new Promise((resolve) => listener({ type: 'pairingCancel' }, { id: runtime.id, url: runtime.getURL('src/ui/options.html') }, resolve));
      return { ok: true, json: async () => ({ key: 'fixture-automatic-key' }) };
    }
    if (url.endsWith('/website-ticket')) return { ok: true, json: async () => ({ ticket: 'fixture-short-lived-ticket' }) };
    return { ok: true, json: async () => url.endsWith('/start') ? { secret: 'fixture-poll-secret', code: 'ABCDEF1234', expires_in: 600 } : { state: 'connected', key: 'fixture-new-bearer' } };
  } });
  const ui = { id: runtime.id, url: runtime.getURL('src/ui/options.html') };
  const content = { id: runtime.id, url: 'https://example.com/apply', tab: { id: 10, url: 'https://example.com/apply' } };
  const website = { id: runtime.id, url: `${packagedOrigin}/dashboard`, tab: { id: 11, url: `${packagedOrigin}/dashboard` } };
  const send = (msg, sender = ui) => new Promise((resolve) => listener(msg, sender, resolve));
  const alarm = () => alarmListener({ name: 'autopilot' });
  return { local, session, calls, access, send, ui, content, website, alarm, timers, agentInstances, openTabs, setLocal: chrome.storage.local.set };
}

test('agent handoff carries Auto apply once to the same tab, never through status replay', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'agentStart', appId: null, autoSubmit: true }, h.content)).ok, true);
  const agent = h.agentInstances[0];
  await agent.notify({ type: 'agentUpdate', status: 'running', appId: 91 });
  await agent.notify({ type: 'agentUpdate', status: 'ready', appId: 91 });
  await agent.notify({ type: 'agentUpdate', status: 'ready', appId: 91 });
  const messages = h.calls.filter((c) => c.tabMessage).map((c) => c.tabMessage);
  assert.deepEqual(messages.map((m) => m.tabId), [10, 10, 10]);
  assert.deepEqual(messages.map((m) => m.message.autoSubmit), [false, true, false]);
  agent.status = 'ready';
  assert.notEqual((await h.send({ type: 'agentStatus' }, h.content)).data.autoSubmit, true);
});

test('the toolbar shows "!" on the tab while the agent waits for an answer, and clears it after', async () => {
  const h = harness();
  await h.send({ type: 'agentStart', appId: null }, h.content);
  const agent = h.agentInstances[0];
  await agent.notify({ type: 'agentUpdate', status: 'waiting', appId: 91 });
  await agent.notify({ type: 'agentUpdate', status: 'running', appId: 91 });
  const badges = JSON.parse(JSON.stringify(h.calls.filter((c) => c.badge).map((c) => c.badge)));
  assert.deepEqual(badges, [{ tabId: 10, text: '!' }, { tabId: 10, text: '' }]);
  assert.equal(h.calls.filter((c) => c.badgeColor).length, 1);
});

test('ordinary agent runs and stopped or failed Auto apply runs cannot authorize submission', async () => {
  for (const terminal of [null, 'stopped', 'failed']) {
    const h = harness();
    await h.send({ type: 'agentStart', appId: null, autoSubmit: terminal !== null }, h.content);
    const agent = h.agentInstances[0];
    if (terminal) await agent.notify({ type: 'agentUpdate', status: terminal, appId: 91 });
    await agent.notify({ type: 'agentUpdate', status: 'ready', appId: 91 });
    assert.equal(h.calls.some((c) => c.tabMessage?.message.autoSubmit === true), false);
  }
});

test('changing accounts cancels the old agent run\'s Auto apply continuation', async () => {
  const h = harness();
  await h.send({ type: 'agentStart', appId: null, autoSubmit: true }, h.content);
  h.local.token = 'another-account-fixture';
  await h.agentInstances[0].notify({ type: 'agentUpdate', status: 'ready', appId: 91 });
  assert.equal(h.calls.find((c) => c.tabMessage)?.tabMessage.message.autoSubmit, false);
});

test('credentials are restricted to trusted storage and privileged UI messages', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'disconnect' }, h.content)).ok, false);
  assert.equal(h.local.token, 'fixture-bearer');
  assert.deepEqual(h.access, ['TRUSTED_CONTEXTS', 'TRUSTED_CONTEXTS']);
});

test('extension options and popup pages stay permitted with URL hash or query parameters', async () => {
  const h = harness();
  const optionsWithHash = { ...h.ui, url: `${h.ui.url}#account` };
  const optionsWithQueryAndHash = { ...h.ui, url: `${h.ui.url}?section=ai#ai` };
  const otherExtensionPage = { ...h.ui, url: h.ui.url.replace('options.html', 'other.html') };
  assert.equal((await h.send({ type: 'connectionSettings' }, optionsWithHash)).ok, true);
  assert.equal((await h.send({ type: 'connectionSettings' }, optionsWithQueryAndHash)).ok, true);
  assert.equal((await h.send({ type: 'connectionSettings' }, otherExtensionPage)).ok, false);
  assert.equal((await h.send({ type: 'pairingStart', baseUrl: 'https://example.com' }, h.content)).ok, false);
  assert.equal((await h.send({ type: 'context', appId: 123 }, h.content)).ok, false);
  const panel = await h.send({ type: 'panelPreference', minimized: true }, h.content);
  assert.equal(panel.data, true);
  assert.equal(JSON.stringify(panel).includes('fixture-bearer'), false);
});

test('pairing never places polling secrets or credentials in URLs or UI messages', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'pairingStart', baseUrl: 'https://apply.example' })).ok, true);
  assert.match(h.calls.find((call) => call.url?.includes('extension-connect')).url, /code=ABCDEF1234/);
  const result = await h.send({ type: 'pairingPoll' });
  assert.equal(result.data.state, 'connected');
  assert.equal(h.local.token, 'fixture-new-bearer');
  assert.equal(JSON.stringify(result).includes('fixture-new-bearer'), false);
  assert.equal(h.calls.some((call) => call.url?.includes('fixture-poll-secret')), false);
  assert.equal(h.session.pairing, undefined);
});

test('unconfirmed application errors stop tracked and untracked filling', async () => {
  const h = harness({ blocked: true });
  const result = await h.send({ type: 'start', tabId: 10, url: 'https://example.com/apply', allowUntracked: true });
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(h.session['tab:10'], undefined);
});

test('a remembered application ApplyShortly no longer has is forgotten, and the page is looked up instead', async () => {
  const url = 'https://example.com/apply';
  const remembered = () => ({ 'tab:10': { appId: 404, origin: 'https://example.com', tracked: true } });
  const found = { id: 117, title: 'AI Engineer', status: 'saved' };

  // Autofill: the stale id is dropped and the page's address finds the real application.
  let h = harness({ missingApps: [404], lookupApp: found, sessionData: remembered() });
  const started = await h.send({ type: 'start', tabId: 10, url, allowUntracked: false });
  assert.equal(started.ok, true);
  assert.equal(started.data.appId, 117);
  assert.equal(JSON.stringify(h.session['tab:10']), JSON.stringify({ appId: 117, origin: 'https://example.com', tracked: true }));
  assert.ok(h.calls.some((c) => c.lookup === url));

  // Panel status: no "not found" error, the page's application is shown.
  h = harness({ missingApps: [404], lookupApp: found, sessionData: remembered() });
  const shown = await h.send({ type: 'status', tabId: 10, url });
  assert.equal(shown.data.connected, true);
  assert.equal(shown.data.app.id, 117);
  assert.equal(h.session['tab:10'], undefined);

  // Content context with the stale id: the page is registered again and remembered.
  h = harness({ missingApps: [404], sessionData: remembered() });
  const ctx = await h.send({ type: 'context', appId: 404 }, h.content);
  assert.equal(ctx.ok, true);
  assert.equal(ctx.data.app.id, 91);
  assert.equal(h.session['tab:10'].appId, 91);

  // Agent start with the stale id: looked up by address, never failing on the old id.
  h = harness({ missingApps: [404], lookupApp: found, sessionData: remembered() });
  assert.equal((await h.send({ type: 'agentStart', appId: 404 }, h.content)).ok, true);
  assert.equal(h.agentInstances[0].appId, 117);

  // An application that still exists is used as before, with no lookup.
  h = harness({ lookupApp: found, sessionData: remembered() });
  assert.equal((await h.send({ type: 'start', tabId: 10, url, allowUntracked: false })).data.appId, 404);
  assert.equal(h.calls.some((c) => 'lookup' in c), false);
});

test('disconnect clears credentials when the server has already revoked the key', async () => {
  const h = harness({ revoked: true });
  assert.equal((await h.send({ type: 'disconnect' })).ok, true);
  assert.equal(h.local.token, undefined);
});


test('browser sign-in uses PKCE and state, stores credentials only in trusted storage', async () => {
  const h = harness();
  delete h.local.token;
  h.session['tab:10'] = { appId: 123 };
  const result = await h.send({ type: 'browserSignIn', baseUrl: 'https://apply.example' });
  assert.equal(result.ok, true);
  assert.equal(result.data.state, 'connected');
  assert.equal(h.local.connectionType, 'automatic');
  assert.equal(h.local.token, 'fixture-automatic-key');
  assert.equal(h.session['tab:10'], undefined);
  const login = h.calls.find((call) => call.loginUrl);
  const exchange = JSON.parse(h.calls.find((call) => call.url?.endsWith('/browser/exchange')).init.body);
  const challenge = Buffer.from(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(exchange.verifier))).toString('base64url');
  assert.equal(new URL(login.loginUrl).searchParams.get('challenge'), challenge);
  assert.equal(h.calls.some((call) => (call.url || call.loginUrl || '').includes(exchange.verifier)), false);
  assert.equal(JSON.stringify(result).includes('fixture-automatic-key'), false);
  assert.equal(JSON.stringify((await h.send({ type: 'connectionSettings' })).data).includes('fixture-automatic-key'), false);
});

for (const setting of ['wrongState', 'wrongCallback']) {
  test(`browser sign-in rejects ${setting} before exchanging a code`, async () => {
    const h = harness({ [setting]: true });
    delete h.local.token;
    assert.equal((await h.send({ type: 'browserSignIn', baseUrl: 'https://apply.example' })).ok, false);
    assert.equal(h.local.token, undefined);
    assert.equal(h.calls.some((call) => call.url?.endsWith('/browser/exchange')), false);
  });
}

test('cancelled exchange revokes the issued credential without saving it', async () => {
  const h = harness({ cancelExchange: true });
  delete h.local.token;
  assert.equal((await h.send({ type: 'browserSignIn', baseUrl: 'https://apply.example' })).ok, false);
  assert.equal(h.local.token, undefined);
  assert.ok(h.calls.includes('revoke'));
});

test('website sign-in uses a one-time ticket fragment and never exposes the bearer', async () => {
  const h = harness();
  h.local.connectionType = 'automatic';
  assert.equal((await h.send({ type: 'openWebsite', path: '/applications' })).ok, true);
  const tab = h.calls.find((call) => call.url?.includes('/extension-session#'));
  assert.ok(tab);
  assert.equal(new URL(tab.url).search, '');
  assert.equal(new URLSearchParams(new URL(tab.url).hash.slice(1)).get('ticket'), 'fixture-short-lived-ticket');
  assert.equal(tab.url.includes('fixture-bearer'), false);
  assert.equal((await h.send({ type: 'openWebsite', path: '//evil.example' })).ok, false);
});

test('a missing profile is marked for the panel, which may open only the profile page', async () => {
  const h = harness({ noProfile: true });
  const result = await h.send({ type: 'context', appId: null }, h.content);
  assert.equal(result.ok, false);
  assert.equal(result.status, 404);
  assert.equal(result.code, 'profile_missing');
  assert.equal(h.local.token, 'fixture-bearer');
  h.local.connectionType = 'automatic';
  assert.equal((await h.send({ type: 'openProfile', path: '/billing' }, h.content)).ok, true);
  const tab = h.calls.find((call) => call.url?.includes('/extension-session#'));
  assert.equal(new URLSearchParams(new URL(tab.url).hash.slice(1)).get('next'), '/profile?from=extension');
  assert.equal((await h.send({ type: 'openWebsite', path: '/profile' }, h.content)).ok, false);
});

test('revoked authentication clears cached data and privileged messages reject content scripts', async () => {
  const h = harness({ accountRevoked: true });
  h.session['tab:10'] = { appId: 123 };
  for (const type of ['browserSignIn', 'openWebsite', 'connectionSettings', 'saveManualConnection']) {
    assert.equal((await h.send({ type }, h.content)).ok, false);
  }
  assert.equal((await h.send({ type: 'test' })).data.connected, false);
  assert.equal(h.local.token, undefined);
  assert.equal(h.session['tab:10'], undefined);
});

test('connecting another account requires disconnecting the current account first', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'browserSignIn', baseUrl: 'https://apply.example' })).ok, false);
  assert.equal((await h.send({ type: 'saveManualConnection', baseUrl: 'https://apply.example', token: 'another-key' })).ok, false);
  assert.equal(h.local.token, 'fixture-bearer');
});


test('older servers without browser configuration still support approved code pairing', async () => {
  const h = harness({ configStatus: 404 });
  delete h.local.token;
  const result = await h.send({ type: 'browserSignIn', baseUrl: 'https://apply.example' });
  assert.equal(result.ok, true);
  assert.equal(result.data.state, 'legacy');
  assert.ok(h.calls.some((call) => call.url?.includes('/extension-connect?code=')));
  assert.equal(h.calls.some((call) => call.loginUrl), false);
  assert.equal(h.local.token, undefined);
});

test('server failures remain retryable and do not initiate fallback authentication', async () => {
  const h = harness({ configStatus: 503 });
  delete h.local.token;
  const result = await h.send({ type: 'browserSignIn', baseUrl: 'https://apply.example' });
  assert.equal(result.ok, false);
  assert.match(result.error, /HTTP 503/);
  assert.equal(h.calls.some((call) => call.url?.endsWith('/start')), false);
});

test('invalid platform responses and network failures explain how to recover', async () => {
  for (const option of ['invalidConfig', 'configNetworkError']) {
    const h = harness({ [option]: true });
    delete h.local.token;
    const result = await h.send({ type: 'browserSignIn', baseUrl: 'https://apply.example' });
    assert.equal(result.ok, false);
    assert.match(result.error, /server|internet connection/i);
    assert.equal(h.calls.some((call) => call.loginUrl || call.url?.endsWith('/start')), false);
  }
});


test('silent sign-in connects without an interactive window', async () => {
  const h = harness();
  h.local.token = '';
  const result = await h.send({ type: 'browserSignIn', interactive: false });
  assert.equal(result.data.state, 'connected');
  assert.equal(h.calls.find((call) => call.loginUrl).interactive, false);
});

test('signed-out silent sign-in offers a button and interactive retry works', async () => {
  const h = harness({ signedOut: true });
  h.local.token = '';
  assert.equal((await h.send({ type: 'browserSignIn', interactive: false })).data.state, 'signin_required');
  assert.equal(h.calls.some((call) => call.url?.includes('extension-connect')), false);
  assert.equal((await h.send({ type: 'browserSignIn' })).data.state, 'connected');
});

test('silent sign-in never starts legacy pairing on older servers', async () => {
  const h = harness({ configStatus: 404 });
  h.local.token = '';
  assert.equal((await h.send({ type: 'browserSignIn', interactive: false })).data.state, 'signin_required');
  assert.equal(h.calls.some((call) => call.url?.includes('/start')), false);
});

test('packaged origin overrides saved origins without leaking old credentials', async () => {
  const h = harness({ packagedOrigin: 'https://deployment.example' });
  const settings = await h.send({ type: 'connectionSettings' });
  assert.equal(settings.data.baseUrl, 'https://deployment.example');
  assert.equal(settings.data.configured, false);
  assert.equal(h.local.token, undefined);
  await h.send({ type: 'browserSignIn', baseUrl: 'https://ignored.example' });
  assert.match(h.calls.find((call) => call.loginUrl).loginUrl, /^https:\/\/deployment.example\//);
});

test('deployment reset preserves a new approved-code pairing across connection checks', async () => {
  const h = harness({ packagedOrigin: 'https://deployment.example', configStatus: 404 });
  const started = await h.send({ type: 'browserSignIn', interactive: true });
  assert.equal(started.data.state, 'legacy');
  assert.equal(h.local.baseUrl, 'https://deployment.example');
  assert.equal(h.local.token, undefined);
  assert.ok(h.session.pairing);
  await h.send({ type: 'connectionSettings' });
  await h.send({ type: 'test' });
  assert.ok(h.session.pairing);
  const result = await h.send({ type: 'pairingPoll' });
  assert.equal(result.data.state, 'connected');
  assert.equal((await h.send({ type: 'test' })).data.connected, true);
  assert.equal(h.local.token, 'fixture-new-bearer');
});

test('AI settings are available only to trusted UI and return metadata', async () => {
  const h = harness();
  for (const type of ['aiSettings', 'selectAI', 'saveAIProvider', 'deleteAIProvider']) {
    assert.equal((await h.send({ type }, h.content)).ok, false);
  }
  const saved = await h.send({ type: 'saveAIProvider', provider: 'openai', apiKey: 'fixture-provider-secret', model: 'fixture-model' });
  assert.equal(saved.ok, false);
  assert.equal(h.calls.some((call) => call.savedProvider), false);
  assert.equal(JSON.stringify(saved).includes('fixture-provider-secret'), false);
  assert.equal((await h.send({ type: 'selectAI', mode: 'personal', provider: 'openai' })).ok, false);
  const status = await h.send({ type: 'test' });
  assert.equal(status.data.plan, 'pro');
  assert.equal(status.data.credits, 30);
});

const plain = (x) => JSON.parse(JSON.stringify(x));

test('rule panel assistance is refused before platform AI is called', async () => {
  const h = harness();
  h.session['tab:10'] = { appId: 5, origin: 'https://example.com' };
  const body = { messages: [{ role: 'user', text: 'Yes' }], fields: [{ key: 'f0', label: 'Relocate?', kind: 'radio', options: ['Yes', 'No'] }], current: { f0: '' } };
  assert.equal((await h.send({ type: 'assist', appId: 5, ...body }, h.content)).ok, false);
  assert.equal(h.calls.filter((c) => c.assist || c.customRequest).length, 0);
});

test('website sign-in connects silently, and only the ApplyShortly origin may report it', async () => {
  const h = harness();
  delete h.local.token;
  assert.equal((await h.send({ type: 'webSession', signedIn: true }, h.content)).ok, false);
  assert.equal(h.calls.some((call) => call.loginUrl), false);
  const result = await h.send({ type: 'webSession', signedIn: true }, h.website);
  assert.equal(result.data.connected, true);
  assert.equal(h.local.token, 'fixture-automatic-key');
  const login = h.calls.find((call) => call.loginUrl);
  assert.equal(login.interactive, false);
  assert.equal(new URL(login.loginUrl).searchParams.get('prompt'), 'none');
});

test('website sign-out drops a revoked connection but leaves a working one alone', async () => {
  const revoked = harness({ accountRevoked: true });
  assert.equal((await revoked.send({ type: 'webSession', signedIn: false }, revoked.website)).data.connected, false);
  assert.equal(revoked.local.token, undefined);
  assert.equal(revoked.calls.some((call) => call.loginUrl), false);
  const manual = harness();
  assert.equal((await manual.send({ type: 'webSession', signedIn: false }, manual.website)).data.connected, true);
  assert.equal(manual.local.token, 'fixture-bearer');
});

test('a declined silent check reports sign-in required without exchanging a code', async () => {
  const h = harness({ declined: true });
  delete h.local.token;
  const result = await h.send({ type: 'browserSignIn', interactive: false });
  assert.equal(result.data.state, 'signin_required');
  assert.equal(h.local.token, undefined);
  assert.equal(h.calls.some((call) => call.url?.endsWith('/browser/exchange')), false);
  const forged = harness({ declined: true, wrongState: true });
  delete forged.local.token;
  assert.equal((await forged.send({ type: 'browserSignIn', interactive: false })).ok, false);
});

test('the agent runs per tab and takes the panel\'s controls independently', async () => {
  const h = harness();
  const started = await h.send({ type: 'agentStart', appId: null }, h.content);
  assert.equal(started.ok, true);
  assert.deepEqual(h.calls.filter((c) => c.agent || c === 'agentRun'), [{ agent: { tabId: 10, appId: 91 } }, 'agentRun']);
  // A later page in the same tab shows the agent instead of autofilling over it.
  assert.equal((await h.send({ type: 'hello', url: 'https://ats.example/step-2' }, h.content)).data.mode, 'agent');

  const other = { ...h.content, tab: { id: 12, url: 'https://example.com/apply' } };
  const idle = { ...h.content, tab: { id: 14, url: 'https://example.com/other' } };
  const second = await h.send({ type: 'agentStart', appId: null }, other);
  assert.equal(second.ok, true);
  assert.equal(h.agentInstances.length, 2);
  assert.equal(h.agentInstances[0].stopped, false);
  assert.equal(h.agentInstances[1].stopped, false);

  assert.equal((await h.send({ type: 'agentControl', action: 'reply', text: ' 30 days ' }, h.content)).ok, true);
  assert.equal((await h.send({ type: 'agentControl', action: 'reply', text: '  ' }, h.content)).ok, false);
  assert.equal((await h.send({ type: 'agentControl', action: 'submit' }, h.content)).ok, false);
  assert.equal((await h.send({ type: 'agentControl', action: 'skip' }, idle)).ok, false); // not running there
  assert.equal((await h.send({ type: 'agentStatus' }, h.content)).data.status, 'running');
  assert.equal((await h.send({ type: 'agentStatus' }, other)).data.status, 'running');
  assert.equal((await h.send({ type: 'agentControl', action: 'stop' }, h.content)).ok, true);
  assert.equal(h.agentInstances[0].stopped, true);
  assert.equal(h.agentInstances[1].stopped, false);
  assert.deepEqual(h.calls.filter((c) => c.agentReply || c === 'agentStop'), [{ agentReply: '30 days' }, 'agentStop']);
});

test('reloading the page stops an active agent run and returns idle instead of replaying stale chat state', async () => {
  for (const status of ['running', 'waiting', 'paused', 'ready']) {
    const h = harness();
    await h.send({ type: 'agentStart', appId: null }, h.content);
    const active = h.agentInstances[0];
    active.status = status;
    h.session['agentState:10'] = { messages: ['stale'] };

    // A normal navigation keeps the agent active (except once ready).
    const nav = await h.send({ type: 'hello', url: 'https://example.com/step-2', reloaded: false }, h.content);
    assert.equal(nav.data.mode, status === 'ready' ? 'continue' : 'agent', status);
    assert.equal(active.stopped, false, status);

    // A manual page reload resets the form, so the stale agent stops silently and goes idle.
    const reloaded = await h.send({ type: 'hello', url: 'https://example.com/apply', reloaded: true }, h.content);
    assert.equal(reloaded.data.appId, null, status);
    assert.equal(reloaded.data.mode, 'idle', status);
    assert.equal(active.stopped, true, status);
    assert.equal(h.session['agentState:10'], undefined, status);
  }
});

test('starting the agent in another tab leaves existing runs active, while restarting the same tab stops only its previous run', async () => {
  for (const status of ['running', 'waiting', 'paused', 'ready']) {
    const h = harness();
    await h.send({ type: 'agentStart', appId: null }, h.content);
    const first = h.agentInstances[0];
    first.status = status;
    const other = { ...h.content, tab: { id: 12, url: 'https://example.com/apply' } };
    assert.equal((await h.send({ type: 'agentStart', appId: null }, other)).ok, true, status);
    assert.equal(first.stopped, false, status);
    assert.equal(h.agentInstances.length, 2, status);
    // Restarting tab 10 stops only tab 10's previous run; tab 12 keeps running.
    assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, true, status);
    assert.equal(first.stopped, true, status);
    assert.equal(h.agentInstances[1].stopped, false, status);
    assert.equal(h.agentInstances.length, 3, status);
  }
});

test('the agent refuses an application whose last submission is unconfirmed', async () => {
  const h = harness({ blocked: true });
  const result = await h.send({ type: 'agentStart', tabId: 10, url: 'https://example.com/apply', appId: 7 });
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(h.calls.some((c) => c === 'agentRun'), false);
});

test('a page opened by Apply in ApplyShortly auto applies only when Auto submit is on or in an Autopilot window', async () => {
  // Default (Auto submit OFF): attended tab must not claim or auto-submit.
  const off = harness({ autofillId: 7, autoCode: 'fixture-one-time-apply-code', claimed: true });
  const offHello = await off.send({ type: 'hello', url: 'https://www.linkedin.com/jobs/view/9' }, off.content);
  assert.equal(JSON.stringify(offHello.data), JSON.stringify({ appId: 7, mode: 'fill', autoSubmit: false, jobCheck: true }));
  assert.equal(off.calls.some((c) => c.claim), false);

  // Auto submit ON: attended tab claims the one-time code and auto-applies.
  const opened = harness({ autofillId: 7, autoCode: 'fixture-one-time-apply-code', claimed: true });
  opened.local.autoApply = true;
  const hello = await opened.send({ type: 'hello', url: 'https://www.linkedin.com/jobs/view/9' }, opened.content);
  // Objects from the worker's own realm: compare their fields.
  assert.equal(JSON.stringify(hello.data), JSON.stringify({ appId: 7, mode: 'fill', autoSubmit: true, jobCheck: true }));
  assert.equal(JSON.stringify(opened.calls.find((c) => c.claim)?.claim), JSON.stringify({ id: 7, code: 'fixture-one-time-apply-code' }));

  // Autopilot window: claims the one-time code even when the popup Auto submit toggle is OFF.
  const autopilot = harness({ autofillId: 7, autoCode: 'fixture-one-time-apply-code', claimed: true });
  autopilot.session.autopilotWindow = { windowId: 50, tabId: 10, applicationId: 7, openedAt: Date.now() };
  const apHello = await autopilot.send({ type: 'hello', url: 'https://acme.wd5.myworkdayjobs.com/job' }, autopilot.content);
  assert.equal(JSON.stringify(apHello.data), JSON.stringify({ appId: 7, mode: 'fill', autoSubmit: true, unattended: true, jobCheck: false }));

  // Already claimed (a reload), or forged: fill only.
  const reloaded = harness({ autofillId: 7, autoCode: 'fixture-one-time-apply-code', claimed: false });
  reloaded.local.autoApply = true;
  assert.equal((await reloaded.send({ type: 'hello', url: 'https://www.linkedin.com/jobs/view/9' }, reloaded.content)).data.autoSubmit, false);
  // Open & Autofill links carry no code: nothing is claimed.
  const plain = harness({ autofillId: 7 });
  plain.local.autoApply = true;
  assert.equal((await plain.send({ type: 'hello', url: 'https://www.linkedin.com/jobs/view/9' }, plain.content)).data.autoSubmit, false);
  assert.equal(plain.calls.some((c) => c.claim), false);
});

const dueItem = { application_id: 21, url: 'https://acme.wd5.myworkdayjobs.com/en-US/careers/job/Dev_R1#old', code: 'fixture-autopilot-code-1' };

test('the extension polls for Autopilot jobs once a minute', async () => {
  const h = harness();
  await new Promise((resolve) => setImmediate(resolve));
  const alarm = h.calls.find((c) => c.alarm);
  assert.equal(alarm.alarm, 'autopilot');
  assert.equal(alarm.info.periodInMinutes, 1);
});

test('Autopilot opens one unfocused window per due job, with the one-time code in the fragment', async () => {
  const h = harness({ autopilotItem: dueItem });
  await h.alarm();
  const opened = h.calls.filter((c) => c.window);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].window.focused, false);
  const url = new URL(opened[0].window.url);
  assert.equal(url.origin + url.pathname, 'https://acme.wd5.myworkdayjobs.com/en-US/careers/job/Dev_R1');
  assert.equal(url.hash, '#jobhunt-autofill=21&jobhunt-auto=fixture-autopilot-code-1');
  assert.equal(h.session.autopilotWindow.tabId, 55);
  // One at a time: while that window is open, nothing is asked for.
  await h.alarm();
  assert.equal(h.calls.filter((c) => c.window).length, 1);
  assert.equal(h.calls.filter((c) => c === 'autopilotNext').length, 1);
});

test('Autopilot does nothing when the setting is off, when signed out, or when nothing is due', async () => {
  const off = harness({ autopilotItem: dueItem });
  off.local.autopilotWindows = false;
  await off.alarm();
  assert.equal(off.calls.includes('autopilotNext'), false);
  const signedOut = harness({ autopilotItem: dueItem });
  delete signedOut.local.token;
  await signedOut.alarm();
  assert.equal(signedOut.calls.includes('autopilotNext'), false);
  const idle = harness();
  await idle.alarm();
  assert.equal(idle.calls.some((c) => c.window), false);
  assert.equal(JSON.stringify((await idle.send({ type: 'connectionSettings' })).data.autopilotWindows), 'true');
});

test('a link that is not http(s) never opens a window', async () => {
  const h = harness({ autopilotItem: { ...dueItem, url: 'javascript:alert(1)' } });
  await h.alarm();
  assert.equal(h.calls.some((c) => c.window), false);
  assert.equal(autoApplyUrl('https://x.test/job', 1, 'short'), null);
});

test('the window closes shortly after Auto apply clicks Submit, and only then', async () => {
  const h = harness({ autopilotItem: dueItem });
  await h.alarm();
  const tab = { ...h.content, tab: { id: 55, url: 'https://acme.wd5.myworkdayjobs.com/' }, url: 'https://acme.wd5.myworkdayjobs.com/' };
  // A different tab's Submit doesn't touch Autopilot's window.
  assert.equal((await h.send({ type: 'autoApplied' }, h.content)).data, false);
  assert.equal(h.session.autopilotWindow.closeAt, undefined);
  // Not before the pause that lets the site's confirmation show.
  assert.equal((await h.send({ type: 'autoApplied' }, tab)).data, true);
  assert.ok(h.session.autopilotWindow.closeAt > Date.now());
  assert.equal(h.timers[0].ms, 60000);
  await h.alarm();
  assert.equal(h.calls.some((c) => c.removedTab), false);
  h.session.autopilotWindow.closeAt = Date.now() - 1;
  await h.alarm();
  assert.deepEqual(h.calls.filter((c) => c.removedTab).map((c) => c.removedTab), [55]);
  assert.equal(h.session.autopilotWindow, undefined);
});

test('a confirmation page also closes the window', async () => {
  const h = harness({ autopilotItem: dueItem });
  await h.alarm();
  h.session['tab:55'] = { appId: 21, origin: 'https://acme.wd5.myworkdayjobs.com', tracked: true };
  const tab = { id: h.content.id, url: 'https://acme.wd5.myworkdayjobs.com/done', tab: { id: 55 } };
  await h.send({ type: 'report', event: { application_id: 21, event: 'submitted' } }, tab);
  assert.ok(h.session.autopilotWindow.closeAt);
});

test('a confirmation brings the close forward from the wait for it, and an attempt never pushes it back', async () => {
  const h = harness({ autopilotItem: dueItem });
  await h.alarm();
  const tab = { ...h.content, tab: { id: 55, url: 'https://acme.wd5.myworkdayjobs.com/' }, url: 'https://acme.wd5.myworkdayjobs.com/' };
  await h.send({ type: 'autoApplied' }, tab);
  const waiting = h.session.autopilotWindow.closeAt;
  assert.ok(waiting - Date.now() > 50_000);
  assert.equal((await h.send({ type: 'autoApplied' }, tab)).data, false);
  assert.equal(h.session.autopilotWindow.closeAt, waiting);
  h.session['tab:55'] = { appId: 21, origin: 'https://acme.wd5.myworkdayjobs.com', tracked: true };
  await h.send({ type: 'report', event: { application_id: 21, event: 'submitted' } }, { id: h.content.id, url: tab.url, tab: { id: 55 } });
  assert.ok(h.session.autopilotWindow.closeAt - Date.now() <= 3_000);
});

test('a window nothing finished is flagged after 15 minutes and left open', async () => {
  const h = harness({ autopilotItem: dueItem });
  await h.alarm();
  await h.alarm();
  assert.equal(h.calls.some((c) => c.report), false);
  h.session.autopilotWindow.openedAt = Date.now() - 16 * 60_000;
  await h.alarm();
  const failed = h.calls.find((c) => c.report)?.report;
  assert.equal(failed.event, 'failed');
  assert.equal(failed.application_id, 21);
  assert.equal(failed.failure_code, 'blocker_not_cleared');
  assert.equal(h.calls.some((c) => c.removedTab), false);
  assert.equal(h.session.autopilotWindow, undefined);
});

test('Autopilot\'s window is told it is unattended, and gets no AI drafting', async () => {
  const h = harness({ autopilotItem: dueItem, autofillId: 21, autoCode: 'fixture-autopilot-code-1', claimed: true });
  h.local.aiDrafts = true;
  await h.alarm();
  const window = { id: h.content.id, url: 'https://acme.wd5.myworkdayjobs.com/job', tab: { id: 55 } };
  const hello = await h.send({ type: 'hello', url: 'https://acme.wd5.myworkdayjobs.com/job#jobhunt-autofill=21' }, window);
  assert.equal(hello.data.unattended, true);
  h.session['tab:55'] = { appId: 21, origin: 'https://acme.wd5.myworkdayjobs.com', tracked: true };
  assert.equal((await h.send({ type: 'context', appId: 21 }, window)).data.aiDrafts, false);
  // Any other tab is the person's own: nothing changes there.
  const mine = await h.send({ type: 'hello', url: 'https://example.com/apply#jobhunt-autofill=21' }, h.content);
  assert.equal(mine.data.unattended, undefined);
  h.session['tab:10'] = { appId: 21, origin: 'https://example.com', tracked: true };
  assert.equal((await h.send({ type: 'context', appId: 21 }, h.content)).data.aiDrafts, true);
});


test('a page started directly in the extension is tracked and later outcomes use its id', async () => {
  const h = harness();
  const ctx = await h.send({ type: 'context', appId: null, page: { title: 'Engineer', company: 'Acme' } }, h.content);
  assert.equal(ctx.ok, true);
  assert.equal(ctx.data.app.id, 91);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.find((c) => c.tracked).tracked)), { url: 'https://example.com/apply', title: 'Engineer', company: 'Acme' });
  assert.equal(h.session['tab:10'].appId, 91);
  assert.equal((await h.send({ type: 'report', event: { application_id: 92, event: 'submitted' } }, h.content)).ok, false);
  assert.equal((await h.send({ type: 'report', event: { application_id: 91, event: 'submission_attempted' } }, h.content)).ok, true);
  assert.equal(h.session['tab:10'].attemptPending, true);
  assert.equal((await h.send({ type: 'hello', url: h.content.url }, h.content)).data.attemptPending, true);
});

test('temporary outcome delivery failures retry in order, even with Autopilot windows off', async () => {
  const h = harness({ reportFailures: 2 });
  h.local.autopilotWindows = false;
  await h.send({ type: 'context', appId: null }, h.content);
  for (const event of ['submission_attempted', 'submitted']) {
    const res = await h.send({ type: 'report', event: { application_id: 91, event, filled_fields: [{ value: 'private answer' }] } }, h.content);
    assert.equal(res.ok, true);
    assert.equal(res.data.pending, true);
  }
  assert.equal(h.local.outcomeQueue.events.length, 2);
  assert.equal(JSON.stringify(h.local.outcomeQueue).includes('private answer'), false);
  await h.alarm();
  assert.deepEqual(h.calls.filter((c) => c.report).slice(-2).map((c) => c.report.event), ['submission_attempted', 'submitted']);
  assert.equal(h.local.outcomeQueue.events.length, 0);
});

test('sign-out discards pending outcomes so another account cannot receive them', async () => {
  const h = harness({ reportFailures: 1 });
  await h.send({ type: 'context', appId: null }, h.content);
  await h.send({ type: 'report', event: { application_id: 91, event: 'submitted' } }, h.content);
  assert.equal(h.local.outcomeQueue.events.length, 1);
  await h.send({ type: 'disconnect' });
  assert.equal(h.local.outcomeQueue, undefined);
  h.local.token = 'other-account';
  await h.alarm();
  assert.equal(h.calls.filter((c) => c.report).length, 1);
});

test('restarting the same tab stops and awaits its ready controller before attaching, while another tab runs independently', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, true);
  const previous = h.agentInstances[0];
  previous.status = 'ready';
  let detached = false;
  let resolveRun;
  previous.runPromise = new Promise((resolve) => { resolveRun = resolve; }).then(() => { detached = true; });
  const origStop = previous.stop.bind(previous);
  previous.stop = (...args) => { origStop(...args); resolveRun(); };
  const other = await h.send({ type: 'agentStart', tabId: 12, url: 'https://careers.example.test/another', appId: null });
  assert.equal(other.ok, true);
  assert.equal(previous.stopped, false);
  assert.equal(detached, false);
  assert.equal(h.agentInstances.length, 2);

  const restarted = await h.send({ type: 'agentStart', appId: null }, h.content);
  assert.equal(restarted.ok, true);
  assert.equal(previous.stopped, true);
  assert.equal(detached, true);
  assert.equal(h.agentInstances[1].stopped, false);
  assert.equal(h.agentInstances.length, 3);
});

test('rule suggestion refuses drafting even with a custom provider', async () => {
  const h = harness();
  const saved = await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'agy/test', apiKey: 'fixture-secret' });
  assert.equal(saved.ok, true);
  const settings = await h.send({ type: 'customAISettings' });
  assert.equal(settings.data.hasKey, true);
  assert.equal('apiKey' in settings.data, false);
  const result = await h.send({ type: 'suggest', appId: null, question: 'Why do you want this role?', allowGenerate: true }, h.content);
  assert.equal(result.ok, false);
  assert.equal(h.calls.some((x) => x.suggest), false);
  assert.equal(h.calls.filter((x) => x.customRequest).length, 0);
  assert.equal((await h.send({ type: 'customAISettings' }, h.content)).ok, false);
  await h.send({ type: 'disconnect' });
  assert.equal(h.local.customAI, undefined);
});

test('saveCustomAI persists supportsTools and supportsVision settings and defaults appropriately', async () => {
  const h = harness();
  await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'agy/test', apiKey: 'fixture-secret', supportsTools: true, supportsVision: true });
  let settings = await h.send({ type: 'customAISettings' });
  assert.equal(settings.data.supportsTools, true);
  assert.equal(settings.data.supportsVision, true);
  assert.equal(h.local.customAI.supportsTools, true);
  assert.equal(h.local.customAI.supportsVision, true);

  await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'agy/test', apiKey: 'fixture-secret', supportsTools: false, supportsVision: false });
  settings = await h.send({ type: 'customAISettings' });
  assert.equal(settings.data.supportsTools, false);
  assert.equal(settings.data.supportsVision, false);

  // Migration: existing customAI in storage without supportsTools defaults to true
  h.local.customAI = { baseUrl: 'http://127.0.0.1:8765/v1', model: 'agy/test', apiKey: 'fixture-secret', enabled: true };
  settings = await h.send({ type: 'customAISettings' });
  assert.equal(settings.data.supportsTools, true);
  assert.equal(settings.data.supportsVision, false);
  assert.equal(h.local.customAI.supportsTools, true);
});

test('local sample forms stay untracked and remain available for filling', async () => {
  const h = harness();
  const localPage = { ...h.content, url: 'http://127.0.0.1:18972/', tab: { id: 10, url: 'http://127.0.0.1:18972/' } };
  const result = await h.send({ type: 'context', appId: null, page: { title: 'Sample' } }, localPage);
  assert.equal(result.ok, true);
  assert.equal(result.data.app, null);
  assert.equal(h.calls.some((call) => call.tracked), false);
  const started = await h.send({ type: 'agentStart', appId: null }, localPage);
  assert.equal(started.ok, true);
  assert.equal(started.data.appId, null);
  assert.equal(h.calls.some((call) => call.tracked || call.report), false);
});


test('rule panel assistance is refused for a custom provider too', async () => {
  const h = harness();
  await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'agy/test', apiKey: 'fixture-secret' });
  const result = await h.send({ type: 'assist', messages: [{ role: 'user', text: 'Help' }], fields: [{ key: 'f1', label: 'Source', kind: 'text', required: false }], current: { f1: '' } }, h.content);
  assert.equal(result.ok, false);
  assert.equal(h.calls.some((c) => c.assist || c.customRequest), false);
});

test('rule runs stay on the local rule agent with 0 model or server step calls even when a custom provider is configured', async () => {
  const h = harness({ engine: "rules_led" });
  await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'fixture', apiKey: 'fixture' });
  assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, true);
  const res = await h.agentInstances[0].step({ observation: { url: "https://example.com/apply", elements: [] }, results: [] });
  assert.equal(h.calls.some((call) => call.capabilities === true || call.agentModel || call.customRequest || call.agentStep), false);
  assert.equal(res.agent_engine, "rules_led");
  assert.equal(res.status, "ready_for_review");
});

test('custom Agent based form assistant planning uses the selected engine and never calls the platform agent', async () => {
  const h = harness({ engine: "ai_led" });
  await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'fixture', apiKey: 'fixture' });
  const context = await h.send({ type: 'context', appId: null }, h.content);
  assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, true);
  assert.equal(h.agentInstances[0].verifiedCommands, true);
  assert.ok(h.calls.some((call) => call.capabilities === true));
  assert.equal(h.calls.some((call) => call.agentStep), false);
});

test('custom provider does not silently fall back when platform negotiation is unavailable', async () => {
  const h = harness({ engine: "ai_led", customNegotiation: false });
  await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'fixture', apiKey: 'fixture' });
  const context = await h.send({ type: 'context', appId: null }, h.content);
  assert.equal(context.ok, true);
  const start = await h.send({ type: 'agentStart', appId: null }, h.content);
  assert.equal(start.ok, false);
  assert.match(start.error, /needs an update/);
});

test('capability errors preserve autofill but fail agent startup closed', async () => {
  for (const custom of [false, true]) {
    const h = harness({ engine: 'ai_led', capabilityFailure: true });
    if (custom) await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'fixture' });
    const context = await h.send({ type: 'context', appId: null }, h.content);
    assert.equal(context.ok, true);
    assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, false);
    assert.equal(h.agentInstances.length, 0);
  }
});

test('disabling custom AI stops active custom agent', async () => {
  const h = harness({ engine: 'ai_led' });
  await h.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'fixture' });
  assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, true);
  assert.equal((await h.send({ type: 'disableCustomAI' })).ok, true);
  assert.equal(h.agentInstances[0].stopped, true);
  assert.equal(h.local.customAI, undefined);
  await assert.rejects(h.agentInstances[0].step({ observation: { url: 'https://example.com/apply', elements: [] }, results: [] }), /provider changed/i);
  assert.equal(h.calls.some((call) => call.customRequest), false);
});

test('extension engine defaults to Auto independently of the platform account setting and negotiates ai_led capabilities', async () => {
  const h = harness({ engine: 'ai_led' });
  delete h.local.extensionEngine;
  assert.equal((await h.send({ type: 'connectionSettings' })).data.extensionEngine, 'auto');
  const result = await h.send({ type: 'context', appId: null }, h.content);
  assert.equal(result.data.agentEngine, 'auto');
  assert.equal(h.calls.find((call) => call.choice)?.choice, 'ai_led');
});

test('platform AI uses the local planner and sends only model turns to the gateway', async () => {
  const h = harness({ engine: 'ai_led' });
  assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, true);
  await h.agentInstances[0].step({ observation: { url: "https://example.com/apply", elements: [] }, results: [] });
  assert.equal(h.calls.some((call) => call.agentStep), false);
  const model = h.calls.find((call) => call.agentModel).agentModel;
  assert.ok(model.session_id);
  assert.equal(model.messages[0].role, 'system');
  assert.equal(model.messages[1].role, 'user');
  assert.equal(h.calls.some((call) => call.customRequest), false);
});


test('retained server key deletion requires a successful test of the current device provider', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'deleteAIProvider' })).ok, false);
  await h.send({ type: 'saveCustomAI', baseUrl: 'https://api.openai.com/v1', model: 'fixture', apiKey: 'fixture-secret' });
  assert.equal((await h.send({ type: 'deleteAIProvider' })).ok, false);
  assert.equal((await h.send({ type: 'testCustomAI' })).ok, true);
  assert.equal((await h.send({ type: 'deleteAIProvider' })).ok, true);
  assert.equal(h.local.customAI.apiKey, 'fixture-secret');
  assert.equal((await h.send({ type: 'deleteAIProvider' })).ok, false);
  await h.send({ type: 'testCustomAI' });
  await h.send({ type: 'saveCustomAI', baseUrl: 'https://api.openai.com/v1', model: 'changed', apiKey: 'fixture-new' });
  assert.equal((await h.send({ type: 'deleteAIProvider' })).ok, false);
});


test('platform AI fails closed against a backend without the model gateway', async () => {
  const h = harness({ engine: 'ai_led', localPlanner: false });
  const result = await h.send({ type: 'agentStart', appId: null }, h.content);
  assert.equal(result.ok, false);
  assert.equal(h.agentInstances.length, 0);
});

test('the settings page is recognised as a privileged extension UI page', async () => {
  const h = harness();
  const res = await h.send({ type: 'connectionSettings' }, h.ui);
  assert.equal(res.ok, true);
  assert.equal(res.data.configured, true);
});

test('platform ai_led attaches a local rules_led fallbackStep without changing saved extensionEngine', async () => {
  const h = harness({ engine: 'ai_led' });
  assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, true);
  const agent = h.agentInstances[0];
  assert.equal(typeof agent.fallbackStep, 'function');
  const fallback = agent.fallbackStep();
  const res = await fallback({ observation: { url: 'https://example.com/apply', elements: [] }, results: [] });
  assert.equal(res.agent_engine, 'rules_led');
  assert.equal(res.status, 'ready_for_review');
  assert.equal(h.calls.some((call) => call.agentModel || call.customRequest || call.agentStep), false);
  assert.equal(h.local.extensionEngine, 'ai_led');
});

test('custom provider and rules_led runs do not attach a credit fallbackStep', async () => {
  const customHarness = harness({ engine: 'ai_led' });
  await customHarness.send({ type: 'saveCustomAI', baseUrl: 'http://127.0.0.1:8765/v1', model: 'fixture', apiKey: 'fixture' });
  assert.equal((await customHarness.send({ type: 'agentStart', appId: null }, customHarness.content)).ok, true);
  assert.equal(customHarness.agentInstances[0].fallbackStep, null);

  const rulesHarness = harness({ engine: 'rules_led' });
  assert.equal((await rulesHarness.send({ type: 'agentStart', appId: null }, rulesHarness.content)).ok, true);
  assert.equal(rulesHarness.agentInstances[0].fallbackStep, null);
});

test('disableCreditFallback disables automatic credit fallback via storage or privileged agentStart', async () => {
  const storageHarness = harness({ engine: 'ai_led' });
  storageHarness.local.disableCreditFallback = true;
  assert.equal((await storageHarness.send({ type: 'agentStart', appId: null }, storageHarness.content)).ok, true);
  assert.equal(storageHarness.agentInstances[0].fallbackStep, null);

  const msgHarness = harness({ engine: 'ai_led' });
  assert.equal((await msgHarness.send({ type: 'agentStart', tabId: 10, url: 'https://example.com/apply', appId: null, disableCreditFallback: true }, msgHarness.ui)).ok, true);
  assert.equal(msgHarness.agentInstances[0].fallbackStep, null);

  // Web pages cannot pass disableCreditFallback through the content-script agentStart message.
  const pageHarness = harness({ engine: 'ai_led' });
  assert.equal((await pageHarness.send({ type: 'agentStart', appId: null, disableCreditFallback: true }, pageHarness.content)).ok, true);
  assert.equal(typeof pageHarness.agentInstances[0].fallbackStep, 'function');
});

test('status reports profile readiness and openProfile opens /profile?from=extension', async () => {
  const h = harness({ noProfile: true });
  const res = await h.send({ type: 'status' }, h.ui);
  assert.equal(res.ok, true);
  assert.equal(res.data.hasProfile, false);
  assert.equal(res.data.contactReady, false);
  assert.equal(res.data.resumeReady, false);

  const opened = await h.send({ type: 'openProfile' }, h.content);
  assert.equal(opened.ok, true);
  assert.ok(h.calls.some((c) => typeof c.url === 'string' && c.url.endsWith('/profile?from=extension')));
});

test('openSubmissionCheck opens the run to verify, else Applications → In progress', async () => {
  const h = harness();
  const opened = (url) => h.calls.some((c) => typeof c.url === 'string' && c.url.endsWith(url));
  assert.equal((await h.send({ type: 'openSubmissionCheck', runId: 42, path: '/billing' }, h.content)).ok, true);
  assert.ok(opened('/applications/runs/42'));
  assert.equal((await h.send({ type: 'openSubmissionCheck', runId: '42/../../billing' }, h.content)).ok, true);
  assert.equal((await h.send({ type: 'openSubmissionCheck' }, h.content)).ok, true);
  assert.ok(opened('/applications?tab=in-progress'));
  assert.ok(!opened('/billing'));
  // The website handoff carries the run page too.
  h.local.connectionType = 'automatic';
  await h.send({ type: 'openSubmissionCheck', runId: 7 }, h.content);
  const tab = h.calls.findLast((call) => call.url?.includes('/extension-session#'));
  assert.equal(new URLSearchParams(new URL(tab.url).hash.slice(1)).get('next'), '/applications/runs/7');
});

test('floating button is on by default, and hides on sites the user hid it on', async () => {
  const h = harness();
  const site = { ...h.content, url: 'https://www.acme.example/careers/1', tab: { id: 21, url: 'https://www.acme.example/careers/1' } };
  // Never set: on.
  assert.equal((await h.send({ type: 'connectionSettings' })).data.autoShowLauncher, true);
  assert.equal((await h.send({ type: 'hello', url: site.url }, site)).data.autoShowLauncher, true);

  // "Never show on acme.example" from the button's menu.
  assert.equal((await h.send({ type: 'launcherHideSite' }, site)).data, true);
  assert.equal(JSON.stringify(h.local.launcherHiddenSites), '["acme.example"]');
  assert.equal((await h.send({ type: 'hello', url: 'https://acme.example/careers/2' }, { ...site, url: 'https://acme.example/careers/2' })).data.autoShowLauncher, false);
  assert.equal((await h.send({ type: 'hello', url: h.content.url }, h.content)).data.autoShowLauncher, true, 'other sites unaffected');

  // Only the settings page can clear the list; a page can only add to it or turn the button off.
  assert.equal((await h.send({ type: 'launcherShowEverywhere' }, site)).ok, false);
  assert.equal(JSON.stringify(h.local.launcherHiddenSites), '["acme.example"]');
  assert.equal((await h.send({ type: 'launcherShowEverywhere' })).data, true);
  assert.equal(JSON.stringify(h.local.launcherHiddenSites), '[]');

  assert.equal((await h.send({ type: 'launcherTurnOff' }, site)).data, true);
  assert.equal(h.local.autoShowLauncher, false);
  assert.equal((await h.send({ type: 'hello', url: site.url }, site)).data.autoShowLauncher, false);
});

test('floating button per-site hide syncs across open tabs and is preserved when toggling global switch', async () => {
  const h = harness();
  const site = { ...h.content, url: 'https://www.acme.example/careers/1', tab: { id: 21, url: 'https://www.acme.example/careers/1' } };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const lastSettingsByTab = () => {
    const out = {};
    for (const c of h.calls) {
      if (c.tabMessage?.message?.type === 'settingsChanged') out[c.tabMessage.tabId] = c.tabMessage.message;
    }
    return out;
  };

  // Hiding acme.example broadcasts autoShowLauncher: false to both acme tabs and true to example.com.
  await h.send({ type: 'launcherHideSite' }, site);
  await flush();
  assert.equal(lastSettingsByTab()[10].autoShowLauncher, true);
  assert.equal(lastSettingsByTab()[21].autoShowLauncher, false);
  assert.equal(lastSettingsByTab()[22].autoShowLauncher, false);

  // Turning the global switch off and back on still keeps acme.example hidden.
  h.calls.length = 0;
  await h.send({ type: 'launcherTurnOff' }, site);
  await flush();
  assert.equal(lastSettingsByTab()[10].autoShowLauncher, false);
  assert.equal(lastSettingsByTab()[21].autoShowLauncher, false);

  h.calls.length = 0;
  await h.setLocal({ autoShowLauncher: true });
  await flush();
  assert.equal(lastSettingsByTab()[10].autoShowLauncher, true, 'other sites turn back on');
  assert.equal(lastSettingsByTab()[21].autoShowLauncher, false, 'hidden site stays hidden');
  assert.equal(lastSettingsByTab()[22].autoShowLauncher, false, 'other tab on hidden site stays hidden');

  // "Show everywhere" re-enables open tabs on previously hidden sites.
  h.calls.length = 0;
  await h.send({ type: 'launcherShowEverywhere' });
  await flush();
  assert.equal(lastSettingsByTab()[21].autoShowLauncher, true);
  assert.equal(lastSettingsByTab()[22].autoShowLauncher, true);
});

test('settingsChanged broadcast never enables jobCheck on disallowed hosts or before data-notice consent', async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const lastByTab = (h) => {
    const out = {};
    for (const c of h.calls) {
      if (c.tabMessage?.message?.type === 'settingsChanged') out[c.tabMessage.tabId] = c.tabMessage.message;
    }
    return out;
  };
  const h = harness();
  h.openTabs.push(
    { id: 30, url: 'https://mail.google.com/mail/u/0/#inbox' },
    { id: 31, url: 'https://app.applyshortly.com/applications' },
  );

  h.calls.length = 0;
  await h.setLocal({ autoCheckJobs: true });
  await flush();
  assert.equal(lastByTab(h)[10].jobCheck, true, 'allowed host gets jobCheck: true');
  assert.equal(lastByTab(h)[30].jobCheck, false, 'mail.google.com stays jobCheck: false');
  assert.equal(lastByTab(h)[31].jobCheck, false, 'applyshortly.com stays jobCheck: false');

  // Without data-notice consent, even an allowed host stays jobCheck: false.
  const noNotice = harness({ dataNotice: false });
  noNotice.calls.length = 0;
  await noNotice.setLocal({ autoCheckJobs: true });
  await flush();
  assert.equal(lastByTab(noNotice)[10].jobCheck, false, 'no jobCheck before data-notice consent');
});

test('an application\'s own resume and cover letter files are uploaded before the profile\'s', async () => {
  const profileFiles = { resume_url: '/api/extension/resume', cover_letter_url: '/api/extension/cover-letter' };
  const files = (h) => h.calls.filter((c) => c.file).map((c) => c.file);
  // The tab is filling application 7, as after Start.
  const onApp = (h) => { h.session['tab:10'] = { appId: 7, origin: 'https://example.com', tracked: true }; return h; };

  // No tailored files: the profile's are used, as before.
  const plain = onApp(harness({ profileFiles }));
  const first = await plain.send({ type: 'resume', appId: 7 }, plain.content);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.data.name, 'Fixture_Resume.pdf');
  await plain.send({ type: 'coverLetter', appId: 7 }, plain.content);
  assert.deepEqual(files(plain), ['/api/extension/resume', '/api/extension/cover-letter']);

  // The tailored resume the user approved and the letter as a document, with the server's file names.
  const appFiles = { cover_letter: 'Dear team', resume_url: '/api/extension/applications/7/resume', cover_letter_url: '/api/extension/applications/7/cover-letter' };
  const tailored = onApp(harness({ profileFiles, appFiles }));
  assert.equal((await tailored.send({ type: 'resume', appId: 7 }, tailored.content)).data.name, 'resume.pdf');
  assert.equal((await tailored.send({ type: 'coverLetter', appId: 7 }, tailored.content)).data.name, 'Fixture_Cover_Letter.pdf');
  assert.deepEqual(files(tailored), ['/api/extension/applications/7/resume', '/api/extension/applications/7/cover-letter']);

  // Another application's files are never handed to this tab.
  assert.equal((await tailored.send({ type: 'resume', appId: 8 }, tailored.content)).ok, false);
  assert.equal((await tailored.send({ type: 'coverLetter', appId: 8 }, tailored.content)).ok, false);

  // Without an application (an untracked page) nothing changes.
  const untracked = harness({ profileFiles, appFiles });
  await untracked.send({ type: 'resume' }, untracked.content);
  assert.deepEqual(files(untracked), ['/api/extension/resume']);

  // An older server sends the letter's text but no cover_letter_url: it still goes up as .txt.
  const older = onApp(harness({ profileFiles, appFiles: { cover_letter: 'Dear team' } }));
  const letter = (await older.send({ type: 'coverLetter', appId: 7 }, older.content)).data;
  assert.equal(letter.name, 'Fixture_Cover_Letter.txt');
  assert.deepEqual(files(older), []);

  // The document cannot be fetched: fall back to the text rather than upload nothing.
  const failing = onApp(harness({ profileFiles, appFiles: { cover_letter: 'Dear team', cover_letter_url: '/api/extension/applications/7/missing' } }));
  assert.equal((await failing.send({ type: 'coverLetter', appId: 7 }, failing.content)).data.name, 'Fixture_Cover_Letter.txt');
});

test('a run the previous service worker was driving is reported as interrupted, once', async () => {
  const lost = { appId: 5, session: 's'.repeat(20), url: 'https://jobs.example.test/apply', worker: 'an-earlier-worker' };
  const { calls, session } = harness({ sessionData: { 'agentRun:10': lost, 'agentRun:11': { appId: null, worker: 'an-earlier-worker' } } });
  for (let i = 0; i < 20 && 'agentRun:10' in session; i++) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const reports = calls.filter((c) => c.report).map((c) => c.report);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].event, 'stopped');
  assert.equal(reports[0].failure_code, 'worker_restarted');
  assert.equal(reports[0].session_id, lost.session);
  assert.equal(reports[0].application_id, 5);
  assert.equal('agentRun:10' in session || 'agentRun:11' in session, false);
});

test('nothing from a page is sent until the data notice is agreed; account settings still work', async () => {
  const h = harness({ dataNotice: false });
  const blocked = await h.send({ type: 'agentStart', appId: null }, h.content);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 428);
  assert.equal(blocked.code, 'data_notice');
  assert.equal(h.agentInstances.length, 0);
  assert.equal(h.local.token, 'fixture-bearer'); // not treated as a sign-out

  // The popup's status still shows the account, without looking the page up.
  const status = (await h.send({ type: 'status', tabId: 10, url: 'https://example.com/apply' })).data;
  assert.equal(status.connected, true);
  assert.equal(status.dataNotice, false);
  assert.equal(status.app, null);
  assert.equal((await h.send({ type: 'aiSettings' })).ok, true);

  // Web pages cannot agree for the user; the settings page can.
  assert.equal((await h.send({ type: 'agreeDataNotice' }, h.content)).ok, false);
  assert.deepEqual(JSON.parse(JSON.stringify((await h.send({ type: 'dataNotice' })).data)), { agreed: false, version: '2026-12-13' });
  assert.equal((await h.send({ type: 'agreeDataNotice' })).ok, true);
  assert.equal(h.local.dataNotice.version, '2026-12-13');
  assert.equal((await h.send({ type: 'dataNotice' })).data.agreed, true);
  assert.equal((await h.send({ type: 'agentStart', appId: null }, h.content)).ok, true);
});

test('a new sign-in opens the settings page while the data notice is not agreed', async () => {
  const h = harness({ dataNotice: false });
  await h.send({ type: 'disconnect' });
  await h.setLocal({ token: 'fixture-new-bearer' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.filter((c) => c === 'openOptions').length, 1);

  const agreed = harness();
  await agreed.send({ type: 'disconnect' });
  await agreed.setLocal({ token: 'fixture-new-bearer' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agreed.calls.filter((c) => c === 'openOptions').length, 0);
});

test('the sidebar reads and writes only its own settings, each checked, and never sees the token', async () => {
  const h = harness();
  const r = await h.send({ type: 'panelPrefs', set: { autoApply: true, extensionEngine: 'ai_led', token: 'stolen', baseUrl: 'https://evil.example', edgePos: { top: 'a' }, fillOptional: 'yes' } }, h.content);
  assert.equal(r.ok, true);
  assert.equal(h.local.autoApply, true);
  assert.equal(h.local.extensionEngine, 'ai_led');
  assert.notEqual(h.local.token, 'stolen');
  assert.notEqual(h.local.baseUrl, 'https://evil.example');
  assert.equal(h.local.fillOptional === 'yes', false);
  assert.equal(h.local.edgePos, undefined);
  assert.equal(r.data.autoApply, true);
  assert.equal(r.data.extensionEngine, 'ai_led');
  assert.equal(JSON.stringify(r).includes('fixture-bearer'), false);
});


// Added 2026-12-13: the AI submit check after an attempt the page didn't confirm.
const FORM_TEXT = 'Full name\nAbout you\nSubmit application';
const THANKS = 'Thank you — our talent team will review your application.';
async function attempted(h) {
  h.session['tab:10'] = { appId: 21, origin: 'https://example.com', tracked: true };
  await h.send({ type: 'report', event: { application_id: 21, event: 'submission_attempted' }, beforeText: FORM_TEXT }, h.content);
}

test('the AI submit check reads the page once, for the AI engines, and only confirms new words', async () => {
  const h = harness({ engine: 'ai_led', submitCheckAnswer: { verdict: 'submitted', evidence: THANKS } });
  await attempted(h);
  assert.equal(h.session['tab:10'].attemptText, FORM_TEXT);
  const res = await h.send({ type: 'submitCheck', afterText: `${FORM_TEXT}\n${THANKS}` }, h.content);
  assert.deepEqual(res.data, { confirmed: true, verdict: 'submitted', evidence: THANKS });
  const [{ submitCheck: body }] = h.calls.filter((c) => c.submitCheck);
  assert.equal(body.application_id, 21);
  assert.equal(body.before_text, FORM_TEXT);
  assert.equal((await h.send({ type: 'submitCheck', afterText: `${FORM_TEXT}\n${THANKS}` }, h.content)).data, null);
  assert.equal(h.calls.filter((c) => c.submitCheck).length, 1);
});

test('the AI submit check never runs for the Rule based engine, without an attempt, or on an unchanged page', async () => {
  const rules = harness({ engine: 'rules_led', submitCheckAnswer: { verdict: 'submitted', evidence: THANKS } });
  rules.local.extensionEngine = 'rules_led';
  await attempted(rules);
  assert.equal((await rules.send({ type: 'submitCheck', afterText: `${FORM_TEXT}\n${THANKS}` }, rules.content)).data, null);
  const ai = harness({ engine: 'ai_led', submitCheckAnswer: { verdict: 'submitted', evidence: THANKS } });
  ai.session['tab:10'] = { appId: 21, origin: 'https://example.com', tracked: true };
  assert.equal((await ai.send({ type: 'submitCheck', afterText: THANKS }, ai.content)).data, null);
  await attempted(ai);
  assert.equal((await ai.send({ type: 'submitCheck', afterText: FORM_TEXT }, ai.content)).data, null);
  assert.equal([...rules.calls, ...ai.calls].some((c) => c.submitCheck || c.customRequest), false);
});

test('a platform answer whose quote is not new on the page does not confirm', async () => {
  const h = harness({ engine: 'ai_led', submitCheckAnswer: { verdict: 'submitted', evidence: 'We received your application' } });
  await attempted(h);
  const res = await h.send({ type: 'submitCheck', afterText: `${FORM_TEXT}\n${THANKS}` }, h.content);
  assert.equal(res.data.confirmed, false);
});

test('with the user\'s own AI provider the check runs on it, text only', async () => {
  const h = harness({ engine: 'ai_led', submitCheckAnswer: { verdict: 'submitted', evidence: THANKS } });
  h.local.customAI = { enabled: true, baseUrl: 'https://api.openai.com/v1', model: 'gpt-x', apiKey: 'k', supportsTools: true };
  await attempted(h);
  const res = await h.send({ type: 'submitCheck', afterText: `${FORM_TEXT}\n${THANKS}` }, h.content);
  assert.equal(res.data.confirmed, true);
  assert.equal(h.calls.some((c) => c.submitCheck), false);
  const [{ customRequest }] = h.calls.filter((c) => c.customRequest);
  assert.match(customRequest.messages[1].content, /talent team/);
});
