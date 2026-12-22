// Tests for src/page-control/loop.js with a scripted driver (no browser) and a scripted platform.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeError } from "../src/shared/bridge.js";
import { PAGE } from "./page-rules.mjs";
import { CREDIT_FALLBACK_NOTICE, PROVIDER_FALLBACK_NOTICE, ProgressGuard, Agent, execute, explain, isInsufficientCreditsError, observeTab, questionChoices, stepWithRetry } from "../src/page-control/loop.js";
import { formAgent } from "../src/agent-based/form-agent.js";

const TOP = { frameId: "top", isTop: true, parentId: null };
const FRAME = { frameId: "child", isTop: false, parentId: "top", sessionId: "oopif" };

function frameObs(elements, extra = {}) {
  return { document_id: extra.url ?? "doc", url: "https://careers.example.com/apply", title: "Apply", dialog: null, blockers: [], errors: [], text: "", elements, more_below: false, ...extra };
}

// Scripted server responses obey the same command identity contract as the real server.
class ScriptedAgent extends Agent {
  constructor(options) {
    super({ ...options, step: async (request) => {
      const response = await options.step(request);
      if (!response) return response;
      return { guarded_commands: true, ...response, actions: (response.actions ?? []).map((action, index) => ({
        command_id: `${request.request_id}:${index}`, observation_id: request.observation.observation_id, ...action,
      })) };
    } });
  }
  waitForUser() { return this.status === "ready" ? Promise.resolve({ kind: "stop" }) : super.waitForUser(); }
}

class FakeDriver {
  constructor({ top, child = null, refuse = new Set() }) {
    this.pages = { top, child };
    this.refuse = refuse;
    this.calls = [];
  }
  async attach() { this.calls.push(["attach"]); }
  async detach() { this.calls.push(["detach"]); }
  async frames() { return this.pages.child ? [TOP, FRAME] : [TOP]; }
  async offset(frame) { return frame.isTop ? { x: 0, y: 0 } : { x: 100, y: 200 }; }
  async inDialog() { return this.frameInDialog ?? false; }
  async click(x, y) { this.calls.push(["click", x, y]); }
  async insertText(text) { this.calls.push(["insertText", text]); }
  async press(key) { this.calls.push(["press", key]); }
  async screenshot() { return "SHOT"; }
  async call(frame, name, ...args) {
    switch (name) {
      case "freshState": return { document_id: "doc", user_edited: false, value: "" };
      case "executionState": case "snapshotState": return;
      case "hitTest": return true;
      case "observe": return frame.isTop ? this.pages.top() : this.pages.child?.();
      case "settle": return "complete";
      case "clickable": return this.refuse.has(args[0]) ? "Submitting is left to you." : null;
      case "box": return { x: 10, y: 20, width: 40, height: 20 };
      case "focusForTyping": return { ok: true, mode: "keys" };
      case "blur": return true;
      case "selectNative": return { native: false };
      case "noteShown": return true;
      case "phoneTypePlan": return this.phonePlans?.shift() ?? null;
      case "committedValue": return this.committed ?? "Bengaluru, India";
      case "holdsTyped": return PAGE.holdsTyped(...args);
      case "showsChoice": return PAGE.showsChoice(...args);
      // The page's key-commit decisions, over this fake's simulated typedText/committedValue.
      case "keyCommitStart": {
        if (!PAGE.showsChoice(await this.call(frame, "typedText", args[0]).catch(() => ""), args[1])) return { ok: false, before: "" };
        const first = await this.call(frame, "firstOptionMatches", args[0], args[1]).catch(() => null);
        if (first?.known && !first.matches) return { ok: false, before: "" };
        return { ok: true, before: (await this.call(frame, "committedValue", args[0], true).catch(() => "")) ?? "" };
      }
      case "keyCommitCheck": {
        const committed = (await this.call(frame, "committedValue", args[0], true)) ?? "";
        const shown = committed.toLowerCase().trim();
        const was = String(args[2] ?? "").toLowerCase().trim();
        return { committed, verified: PAGE.showsChoice(committed, args[1]), wrong: Boolean(shown) && shown !== was, undone: !shown || shown === was };
      }
      case "typedSuggestion": return this.suggestion ?? { ok: false };
      case "matchOption": return { ok: true, ref: "opt", text: "Bengaluru, India" };
      case "attach": this.calls.push(["attach-file", args[0], args[2]]); return { ok: true, value: args[2] };
      case "state": return { checked: false };
      case "shownChoices": return this.shown ?? [];
      case "pickerOpen": return this.pickerOpen ?? true;
      case "hasText": return (this.texts ?? []).includes(args[0]);
      default: throw new Error(`unexpected ${name}`);
    }
  }
}

test("execute select: reports what the widget shows and flags a click that did not stick", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const refs = new Map([["0.1", { frame: TOP, local: "1" }]]);
  const files = async () => null;
  driver.committed = "";
  const result = await execute(driver, refs, [TOP], { type: "select", ref: "0.1", text: "Bengaluru" }, files);
  assert.equal(result.verified, false);
  assert.equal(result.committed, "");
  assert.equal(result.matched, "Bengaluru, India");
});

test("execute select: a pick that does not read back is retried once and reported as it ends", async () => {
  class Late extends FakeDriver {
    reads = 0;
    async call(frame, name, ...args) {
      // The widget shows nothing for the first attempt's reads, then the pick on the second attempt.
      if (name === "committedValue") return ++this.reads <= 4 ? "" : "Bengaluru, India";
      return super.call(frame, name, ...args);
    }
  }
  const driver = new Late({ top: () => frameObs([]) });
  const refs = new Map([["0.1", { frame: TOP, local: "1" }]]);
  const result = await execute(driver, refs, [TOP], { type: "select", ref: "0.1", text: "Bengaluru" }, async () => null);
  assert.deepEqual(result, { matched: "Bengaluru, India", committed: "Bengaluru, India", verified: true });
  assert.equal(driver.calls.filter((c) => c[0] === "click").length >= 4, true, "opened and picked twice");
});

test("execute type preserves a model-selected phone value without choosing a country", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const refs = new Map([["0.1", { frame: TOP, local: "1" }]]);
  await execute(driver, refs, [TOP], { type: "type", ref: "0.1", text: "+91 6381868258" }, async () => null);
  assert.ok(driver.calls.some((c) => c[0] === "insertText" && c[1] === "+91 6381868258"));
  assert.equal(driver.calls.some((c) => c.includes("phoneTypePlan")), false);
});

test("resuming a paused run immediately reports running to the panel", () => {
  const updates = [];
  const agent = new Agent({ tabId: 1, driver: new FakeDriver({ top: () => frameObs([]) }),
    files: async () => null, notify: (update) => updates.push(update), report: async () => {},
    step: async () => ({}), agentAvailable: true });
  agent.pause();
  agent.resume();
  assert.equal(updates.at(-1).status, "running");
  agent.pause();
  agent.message("Proceed with edits");
  assert.equal(updates.at(-1).status, "running");
});

test("observeTab merges frames with prefixed refs, and an open modal hides the rest", async () => {
  const driver = new FakeDriver({
    top: () => frameObs([{ ref: "1", role: "textbox", name: "First name" }]),
    child: () => frameObs([{ ref: "1", role: "button", name: "Next" }], { blockers: ["captcha"], text: "Step 1" }),
  });
  const { observation, refs } = await observeTab(driver, { screenshot: true });
  assert.deepEqual(observation.elements.map((e) => [e.ref, e.name]), [["0.1", "First name"], ["1.1", "Next"]]);
  assert.deepEqual(observation.blockers, ["captcha"]);
  assert.equal(observation.screenshot, "SHOT");
  assert.equal(refs.get("1.1").frame, FRAME);

  driver.pages.top = () => frameObs([{ ref: "2", role: "button", name: "Close" }], { dialog: "Apply to Acme" });
  const modal = await observeTab(driver);
  assert.deepEqual(modal.observation.elements.map((e) => e.name), ["Close"]);
  assert.equal(modal.observation.screenshot, undefined);
  driver.frameInDialog = true; // an ATS iframe inside the "Apply" modal
  const embedded = await observeTab(driver);
  assert.deepEqual(embedded.observation.elements.map((e) => e.name), ["Close", "Next"]);
});

test("Agent stops an action batch on failure and returns to observation", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "n", role: "textbox", name: "Name" }]) });
  const bodies = [];
  const agent = new ScriptedAgent({
    tabId: 3, driver, files: async () => null, notify: async () => {}, report: async () => {},
    step: async (body) => {
      bodies.push(structuredClone(body));
      return bodies.length === 1
        ? { session_id: "s", status: "continue", actions: [
          { type: "click", ref: "stale" }, { type: "type", ref: "0.n", text: "must not run" },
        ] }
        : { session_id: "s", status: "failed", actions: [] };
    },
  });
  await agent.run();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].results[0].command_id, `${bodies[0].request_id}:0`);
  assert.deepEqual(bodies[1].results.map(({ command_id, ...result }) => result), [{ index: 0, ok: false, detail: "That element is no longer on the page." }]);
  assert.equal(driver.calls.some(([name]) => name === "insertText"), false);
});

test("requested ref overlays are removed from every frame even if capture fails", async () => {
  const driver = new FakeDriver({
    top: () => frameObs([{ ref: "a", role: "textbox", name: "Name" }]),
    child: () => frameObs([{ ref: "b", role: "textbox", name: "Email" }]),
  });
  const original = driver.call.bind(driver);
  driver.call = async (frame, name, ...args) => {
    if (name === "screenshotRefs" || name === "clearScreenshotRefs") {
      driver.calls.push([name, frame.frameId, args[0]]);
      return;
    }
    return original(frame, name, ...args);
  };
  driver.screenshot = async () => { throw new Error("capture unavailable"); };
  const { observation } = await observeTab(driver, { screenshot: true, annotate: true });
  assert.equal(observation.screenshot, undefined);
  assert.deepEqual(driver.calls.map(([name, frame]) => [name, frame]), [
    ["screenshotRefs", "top"], ["screenshotRefs", "child"],
    ["clearScreenshotRefs", "top"], ["clearScreenshotRefs", "child"],
  ]);
  assert.deepEqual(driver.calls[0][2], [{ ref: "0.a", local: "a" }]);
});

test("a screenshot changes nothing on the page: labels go into the image", async () => {
  const driver = new FakeDriver({
    top: () => frameObs([{ ref: "a", role: "textbox", name: "Name", bounds: [10, 20, 100, 30], in_viewport: true }]),
  });
  driver.canDrawLabels = true;
  let labels = null;
  driver.screenshot = async (given) => { labels = given; return "SHOT"; };
  const { observation } = await observeTab(driver, { screenshot: true, annotate: true, extended: true });
  assert.equal(observation.screenshot, "SHOT");
  assert.deepEqual(labels, [{ ref: "0.a", bounds: [10, 20, 100, 30] }]);
  const pageCalls = driver.calls.map(([name]) => name);
  for (const name of ["screenshotRefs", "clearScreenshotRefs", "snapshotState"]) assert.equal(pageCalls.includes(name), false, name);
});

test("execute: trusted clicks offset into frames, typing, typeahead picks, uploads and refusals", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const refs = new Map([
    ["0.1", { frame: TOP, local: "1" }],
    ["1.1", { frame: FRAME, local: "1" }],
    ["0.9", { frame: TOP, local: "9" }],
  ]);
  const frames = [TOP, FRAME];
  const files = async (kind) => (kind === "resume" ? { name: "Ada_Resume.pdf", type: "application/pdf", base64: "JVBERg==" } : null);
  await execute(driver, refs, frames, { type: "type", ref: "0.1", text: "Ada" }, files);
  await execute(driver, refs, frames, { type: "click", ref: "1.1" }, files);
  assert.deepEqual(await execute(driver, refs, frames, { type: "select", ref: "0.1", text: "Bengaluru" }, files),
    { matched: "Bengaluru, India", committed: "Bengaluru, India", verified: true });
  assert.equal(await execute(driver, refs, frames, { type: "upload", ref: "0.1", file: "resume" }, files), "Ada_Resume.pdf");
  await assert.rejects(execute(driver, refs, frames, { type: "upload", ref: "0.1", file: "cover_letter" }, files), /No cover letter/);
  driver.refuse.add("9");
  await assert.rejects(execute(driver, refs, frames, { type: "click", ref: "0.9" }, files), /left to you/);
  await assert.rejects(execute(driver, refs, frames, { type: "click", ref: "7.7" }, files), /no longer on the page/);
  assert.deepEqual(driver.calls, [
    ["click", 10, 20], ["insertText", "Ada"],
    ["click", 110, 220],
    ["click", 10, 20], ["click", 10, 20], // open the dropdown, then its option
    ["press", "Escape"], // the list still reports open after the pick: closed, so it cannot crowd later reads
    ["attach-file", "1", "Ada_Resume.pdf"],
  ]);
});

test("execute: a pick that already closed its list is not followed by Escape", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  driver.pickerOpen = false;
  const refs = new Map([["0.1", { frame: TOP, local: "1" }]]);
  await execute(driver, refs, [TOP], { type: "select", ref: "0.1", text: "Bengaluru" }, async () => null);
  assert.equal(driver.calls.some(([name]) => name === "press"), false);
});

test("execute: typing commits a matching typeahead suggestion instead of blurring away", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  driver.suggestion = { ok: true, ref: "opt-9", text: "India" };
  const refs = new Map([["0.1", { frame: TOP, local: "1" }]]);
  await execute(driver, refs, [TOP], { type: "type", ref: "0.1", text: "India" }, async () => null);
  assert.deepEqual(driver.calls, [
    ["click", 10, 20], // focus the box
    ["insertText", "India"],
    ["click", 10, 20], // the suggestion that appeared
  ]);
});

test("execute: model typing leaves an open picker for the next tool call", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  driver.suggestion = { ok: true, ref: "opt-9", text: "India" };
  const refs = new Map([["0.1", { frame: TOP, local: "1" }]]);
  const result = await execute(driver, refs, [TOP], { type: "type", ref: "0.1", text: "India" }, async () => null, true);
  assert.deepEqual(result, { matched: "India", verified: false, picker_open: true });
  assert.deepEqual(driver.calls, [["click", 10, 20], ["insertText", "India"]]);
});

test("model selection keeps a typeahead's visible options available for an exact retry", async () => {
  const label = "Trichy, Tamil Nadu, India";
  class LocationDriver extends FakeDriver {
    async call(frame, name, ...args) {
      if (name === "matchOption") return args[1] === label
        ? { ok: true, ref: "opt", text: label }
        : { ok: false, options: [label] };
      if (name === "scrollOptions") return false;
      return super.call(frame, name, ...args);
    }
  }
  const driver = new LocationDriver({ top: () => frameObs([]) });
  driver.committed = label;
  const refs = new Map([["0.1", { frame: TOP, local: "1", role: "textbox", popup: true }]]);
  const select = (text) => execute(driver, refs, [TOP], { type: "select", ref: "0.1", text }, async () => null, true);
  await assert.rejects(select("Trichy"), /Options shown: Trichy, Tamil Nadu, India/);
  assert.deepEqual(driver.calls, [["click", 10, 20]]);
  driver.pickerOpen = false;
  assert.equal((await select(label)).verified, true);
});

test("execute: a masked input that drops inserted text is cleared and typed key by key", async () => {
  class MaskedDriver extends FakeDriver {
    async typeKeys(text) { this.calls.push(["typeKeys", text]); this.value = "+91 63818-68258"; }
    async call(frame, name, ...args) { return name === "state" ? { value: this.value } : super.call(frame, name, ...args); }
  }
  const driver = new MaskedDriver({ top: () => frameObs([]) });
  driver.value = "+91 "; // react-international-phone ignores the inserted string
  const refs = new Map([["0.1", { frame: TOP, local: "1" }]]);
  await execute(driver, refs, [TOP], { type: "type", ref: "0.1", text: "+91 6381868258" }, async () => null);
  assert.deepEqual(driver.calls, [
    ["click", 10, 20],
    ["insertText", "+91 6381868258"],
    ["press", "Backspace"], // the box's text was selected again before clearing
    ["typeKeys", "+91 6381868258"],
  ]);
  // A field that kept the inserted text is left alone.
  const kept = new MaskedDriver({ top: () => frameObs([]) });
  kept.value = "Ada";
  await execute(kept, refs, [TOP], { type: "type", ref: "0.1", text: "Ada" }, async () => null);
  assert.equal(kept.calls.some(([n]) => n === "typeKeys"), false);
});


test("Agent: acts, asks the user, and stops at review without submitting", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "Notice period" }, { ref: "2", role: "button", name: "Next" }]) });
  const bodies = [];
  const responses = [
    { session_id: "s1", status: "continue", actions: [{ type: "type", ref: "0.1", text: "30 days", label: "Filled Notice period" }, { type: "click", ref: "0.5", label: "Clicked Gone" }] },
    { session_id: "s1", status: "ask_user", actions: [], question: { kind: "question", text: "Why Acme?" }, message: "Waiting for your answer" },
    { session_id: "s1", status: "ready_for_review", actions: [], filled: [{ label: "Notice period", value: "30 days", source: "answer_bank", needs_review: false }], unresolved: [], message: "Ready" },
  ];
  const updates = [];
  const reports = [];
  let agent;
  agent = new ScriptedAgent({
    tabId: 3,
    appId: 9,
    driver,
    step: async (body) => {
      bodies.push(structuredClone(body));
      const res = responses.shift();
      if (res.status === "ask_user") setTimeout(() => agent.reply("I love the product"), 10);
      return res;
    },
    files: async () => null,
    notify: async (m) => updates.push(m),
    report: async (event, res, url) => reports.push([event, res.status, url]),
  });
  await agent.run();
  assert.equal(agent.status, "ready");
  assert.deepEqual(bodies.map((b) => [b.session_id, b.results.map(({ command_id, effect, ...result }) => result), b.user_reply ?? null]), [
    [null, [], null],
    ["s1", [{ index: 0, ok: true }, { index: 1, ok: false, detail: "That element is no longer on the page." }], null],
    ["s1", [], "I love the product"],
  ]);
  assert.equal(bodies[0].in_user_tab, true);
  assert.equal(bodies[0].application_id, 9);
  assert.deepEqual(reports, [["filled", "ready_for_review", "https://careers.example.com/apply"]]);
  assert.ok(updates.some((u) => u.status === "waiting" && u.question?.text === "Why Acme?"));
  assert.deepEqual(driver.calls.at(0), ["attach"]);
  assert.deepEqual(driver.calls.at(-1), ["detach"]);
});

test("Agent checks required-field readiness after a reply without adding a chat confirmation", async () => {
  for (const committed of ["Online search", ""]) {
    let value = "";
    const field = () => ({ ref: "1", role: "combobox", name: "How did you hear about this job?", required: true, value, options: ["Online search"] });
    const driver = new FakeDriver({ top: () => frameObs([field()]) });
    const updates = [];
    const agent = new ScriptedAgent({
      tabId: 3, appId: 9, driver,
      step: async (body) => {
        if (body.user_reply) {
          assert.equal(body.user_reply, "Online search");
          value = committed;
          return { session_id: "s", status: "continue", actions: [] };
        }
        if (updates.some((u) => u.status === "waiting")) return { session_id: "s", status: "ready_for_review", actions: [] };
        return { session_id: "s", status: "ask_user", question: { kind: "question", text: field().name, ref: "0.1" } };
      },
      files: async () => null,
      notify: (update) => {
        updates.push(update);
        if (update.status === "waiting") queueMicrotask(() => agent.reply("Online search"));
      },
      report: async () => {},
    });
    await agent.run();
    const ready = updates.find((update) => update.status === "ready");
    assert.doesNotMatch(ready.log.join("\n"), /Online search|I added your answer to the form/);
    assert.equal(ready.readiness.missing.length, committed ? 0 : 1);
  }
});

test("Agent: releases the debugger once filling is done and takes it again only if the user continues", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  let readyCount = 0;
  // A ScriptedAgent that waits for the user at review like the real one.
  class ReviewingAgent extends ScriptedAgent { waitForUser() { return Agent.prototype.waitForUser.call(this); } }
  let agent;
  agent = new ReviewingAgent({
    tabId: 4, appId: 9, driver,
    step: async () => ({ session_id: "s", status: "ready_for_review", actions: [], filled: [], unresolved: [] }),
    files: async () => null,
    notify: async (m) => {
      if (m.status !== "ready") return;
      readyCount += 1;
      // While the user reviews, no debugger is attached (Chrome's debugging bar is gone).
      setTimeout(() => {
        assert.deepEqual(driver.calls.filter(([n]) => n === "attach" || n === "detach").at(-1), ["detach"]);
        if (readyCount === 1) agent.message("Also fill the cover letter");
        else agent.stop();
      }, 5);
    },
    report: async () => {},
  });
  await agent.run();
  const lifecycle = driver.calls.filter(([n]) => n === "attach" || n === "detach").map(([n]) => n);
  assert.deepEqual(lifecycle, ["attach", "detach", "attach", "detach", "detach"]);
});

test("Agent: a question about a search-style picker carries its choices, not a draft prompt", async () => {
  // Greenhouse's dropdowns are textboxes the page marks popup; the card must still offer the choices.
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "textbox", popup: true, name: "When are you available to start?" }]) });
  driver.shown = ["Immediately", "Within 1 week", "Within 2 weeks"];
  const responses = [
    { session_id: "s1", status: "ask_user", actions: [], question: { kind: "question", text: "When are you available to start?", ref: "0.1" }, message: "Waiting for your answer" },
    { session_id: "s1", status: "ready_for_review", actions: [], filled: [], unresolved: [], message: "Ready" },
  ];
  const updates = [];
  let agent;
  agent = new ScriptedAgent({
    tabId: 3, appId: 9, driver,
    step: async () => responses.shift(),
    files: async () => null,
    // Answer once the card is up (reading the picker's choices takes a moment).
    notify: async (m) => { updates.push(m); if (m.status === "waiting" && m.question) setTimeout(() => agent.reply("Immediately"), 5); },
    report: async () => {},
  });
  await agent.run();
  const asked = updates.find((u) => u.status === "waiting" && u.question?.kind === "question");
  assert.deepEqual(asked.question.choices, ["Immediately", "Within 1 week", "Within 2 weeks"]);
  assert.equal(asked.question.role, "combobox");
  assert.equal(asked.question.label, "When are you available to start?");
});

test("Agent: stop while waiting ends the run and detaches; closing the debug bar stops it too", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  let agent;
  agent = new ScriptedAgent({
    tabId: 1, appId: null, driver,
    step: async () => {
      setTimeout(() => driver.onDetached("canceled_by_user"), 10);
      return { session_id: "s", status: "ask_user", actions: [], question: { kind: "blocker", text: "Solve the CAPTCHA" } };
    },
    files: async () => null, notify: async () => {}, report: async () => { throw new Error("no report on a user stop"); },
  });
  await agent.run();
  assert.equal(agent.status, "stopped");
  assert.match(agent.log.at(-1), /debugging bar/);
  assert.deepEqual(driver.calls.at(-1), ["detach"]);
});

test("Agent: a platform without the agent says so and records no failure", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const updates = [];
  const reports = [];
  const agent = new ScriptedAgent({
    tabId: 2, appId: 5, driver,
    step: async () => { throw new BridgeError(404, "Not Found"); },
    files: async () => null,
    notify: async (m) => updates.push(m),
    report: async (...args) => reports.push(args),
  });
  await agent.run();
  assert.equal(agent.status, "failed");
  assert.match(updates.at(-1).message, /doesn't have the form agent yet/);
  assert.deepEqual(reports, []);
  assert.deepEqual(driver.calls.at(-1), ["detach"]);
  // A real 404 from the handler keeps its own words.
  assert.equal(explain(new BridgeError(404, "Application not found")), "Application not found");
  assert.match(explain(new BridgeError(410, "gone")), /Run the agent again/);
});

test("questionChoices: radio groups, listed options, and a dropdown opened once to read its list", async () => {
  const driver = new FakeDriver({ top: () => frameObs([
    { ref: "1", role: "radio", name: "Yes", group: "Relocate?" },
    { ref: "2", role: "radio", name: "No", group: "Relocate?" },
    { ref: "3", role: "combobox", name: "Gender", options: ["Male", "Female"] },
    { ref: "4", role: "combobox", name: "First Name (salutation)", options: [] },
    { ref: "5", role: "textbox", name: "Why us?" },
  ]) });
  driver.shown = ["Mr.", "Mrs.", "Ms."];
  const { observation, refs, frames } = await observeTab(driver);
  const ask = (ref) => questionChoices(driver, refs, frames, observation, { kind: "question", text: "?", ref });
  assert.deepEqual(await ask("g0:0.1"), ["Yes", "No"]);
  assert.deepEqual(await ask("0.3"), ["Male", "Female"]);
  assert.deepEqual(driver.calls.filter((c) => c[0] === "click"), []);
  assert.deepEqual(await ask("0.4"), ["Mr.", "Mrs.", "Ms."]);
  assert.deepEqual(driver.calls.map((c) => c[0]), ["click", "press"]);
  assert.deepEqual(await ask("0.5"), []);
  assert.deepEqual(await ask(null), []);
});

test("questionChoices: a pick-one question made of buttons (Yes / No pills) offers its buttons as the choices", async () => {
  const driver = new FakeDriver({ top: () => frameObs([
    { ref: "1", role: "button", name: "Yes", group: "Do you have a referral?", pressed: false },
    { ref: "2", role: "button", name: "No", group: "Do you have a referral?", pressed: false },
    { ref: "3", role: "button", name: "Next" },
  ]) });
  const { observation, refs, frames } = await observeTab(driver);
  const ask = (ref) => questionChoices(driver, refs, frames, observation, { kind: "question", text: "?", ref });
  assert.deepEqual(await ask("0.1"), ["Yes", "No"]);
  assert.deepEqual(await ask("0.3"), []);
});

test("questionChoices: checkboxes listed under one question are its choices; a lone consent box is not", async () => {
  const range = "What is your desired annual compensation range?";
  const driver = new FakeDriver({ top: () => frameObs([
    { ref: "1", role: "checkbox", name: "4,00,000 to 6,00,000 per year", section: range },
    { ref: "2", role: "checkbox", name: "21,00,000 to 25,00,000 per year", section: range },
    { ref: "3", role: "checkbox", name: "I agree to the terms", section: "Legal" },
    { ref: "4", role: "checkbox", name: "Send me alerts", section: "Legal" },
  ]) });
  const { observation, refs, frames } = await observeTab(driver);
  const ask = (ref) => questionChoices(driver, refs, frames, observation, { kind: "question", text: "?", ref });
  assert.deepEqual(await ask("g0:0.1"), ["4,00,000 to 6,00,000 per year", "21,00,000 to 25,00,000 per year"]);
  assert.deepEqual(await ask("0.3"), []); // a heading that asks nothing: confirmations, not choices
});

test("Agent: a CAPTCHA hands the form to the user without asking the platform, then continues once", async () => {
  let captcha = true;
  const driver = new FakeDriver({ top: () => frameObs([], { blockers: captcha ? ["captcha"] : [] }) });
  const bodies = [];
  const updates = [];
  let agent;
  agent = new ScriptedAgent({
    tabId: 4, appId: 9, driver,
    step: async (body) => {
      bodies.push(structuredClone(body));
      return { session_id: "s", status: "ready_for_review", actions: [], filled: [], unresolved: [] };
    },
    files: async () => null,
    notify: async (m) => {
      updates.push(m);
      // The user solves it (the solved widget stays on the page) and taps Continue.
      if (m.status === "waiting") setTimeout(() => agent.resume(), 10);
    },
    report: async () => {},
  });
  await agent.run();
  const waiting = updates.filter((u) => u.status === "waiting");
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].question.kind, "blocker");
  assert.match(waiting[0].question.text, /CAPTCHA/);
  // Nothing reached the platform until the user said it was done.
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].resumed, true);
  assert.equal(agent.status, "ready");
});

test("Agent: clearing one page's CAPTCHA does not clear the next page's", async () => {
  let page = "step-1";
  const driver = new FakeDriver({ top: () => frameObs([], { blockers: ["captcha"], url: `https://careers.example.com/apply/${page}` }) });
  const bodies = [];
  const updates = [];
  let agent;
  agent = new ScriptedAgent({
    tabId: 4, appId: 9, driver,
    step: async (body) => {
      bodies.push(structuredClone(body));
      return { session_id: "s", status: "ready_for_review", actions: [], filled: [], unresolved: [] };
    },
    files: async () => null,
    notify: async (m) => {
      updates.push(m);
      if (m.status === "waiting") {
        // The user clears this challenge; the site then moves on to a page with another one.
        const first = updates.filter((u) => u.status === "waiting").length === 1;
        if (first) page = "step-2";
        setTimeout(() => agent.resume(), 10);
      }
    },
    report: async () => {},
  });
  await agent.run();
  assert.equal(updates.filter((u) => u.status === "waiting").length, 2, "each page's challenge is handed to the user");
  assert.equal(bodies.length, 1, "the platform is reached only once the second page is cleared too");
  assert.equal(agent.status, "ready");
  assert.equal(updates.find((u) => u.status === "ready").captchaPending, false, "the second page was cleared by the user");
});

test("takeover discards a pending plan even if resumed before it returns", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "button", name: "Next" }]) });
  let calls = 0;
  let agent;
  agent = new ScriptedAgent({
    tabId: 1, appId: null, driver, files: {}, notify: () => {}, report: async () => {},
    step: async (req) => {
      if (++calls === 1) {
        agent.pause(); agent.resume();
        return { session_id: "test", status: "continue", actions: [{ type: "click", ref: "0.1" }] };
      }
      assert.equal(req.results[0].ok, false);
      assert.equal(req.observation.screenshot, "SHOT");
      return { session_id: "test", status: "ready_for_review", actions: [] };
    },
  });
  await agent.run();
  assert.equal(calls, 2);
  assert.equal(driver.calls.some(([name]) => name === "click"), false);
});

class GuardedDriver extends FakeDriver {
  async call(frame, name, ...args) {
    if (name === "freshState") return { document_id: this.documentId ?? "doc", user_edited: false, value: "" };
    if (name === "executionState" || name === "snapshotState") return;
    if (name === "hitTest") return true;
    return super.call(frame, name, ...args);
  }
}

test("the form agent drives a verified Agent based form assistant run without submitting", async () => {
  let value = "";
  const driver = new GuardedDriver({ top: () => frameObs([{ ref: "1", role: "textarea", name: "Describe a project", value, required: true }], { document_id: "doc" }) });
  driver.insertText = async (text) => { value = text; };
  driver.committed = "Built a system.";
  driver.pickerOpen = false;
  let calls = 0;
  // Changed 2026-11-18: the model is the tool-calling form agent now (two writes, then done).
  const step = formAgent({}, {}, {}, async () => ++calls <= 2 ? { text: JSON.stringify({ message: "", actions: [] }), tool_calls: [{ name: "type_text", arguments: { ref: "0.1", text: "Built a system." } }] } : { text: JSON.stringify({ message: "Ready for review", actions: [] }), tool_calls: [{ name: "done", arguments: { summary: "Ready for review" } }] }, undefined, true, undefined, { vision: false });
  let ready;
  let agent;
  let draftRequested = false;
  agent = new Agent({ tabId: 1, appId: null, driver, files: async () => null, verifiedCommands: true,
    step, report: async () => {}, notify: (update) => {
      if (update.status === "waiting" && update.question?.kind === "question" && !draftRequested) { draftRequested = true; queueMicrotask(() => agent.reply("Draft it for me")); }
      if (update.status === "ready") { ready = update; agent.stop(); }
    } });
  await agent.run();
  assert.equal(value, "Built a system.");
  assert.equal(ready.agent_engine, "ai_led");
  assert.equal(ready.filled[0].needs_review, true);
  assert.equal(driver.calls.some(([name]) => name === "submit"), false);
});

test("a wait action pauses on the page without touching it, then the run carries on", async () => {
  const driver = new GuardedDriver({ top: () => frameObs([{ ref: "1", role: "button", name: "Next" }], { document_id: "doc" }) });
  const bodies = [];
  const started = Date.now();
  await new Agent({ tabId: 1, appId: null, driver, files: {}, notify: () => {}, report: async () => {}, agentAvailable: true,
    step: async (req) => {
      bodies.push(structuredClone(req));
      return bodies.length === 1
        ? { guarded_commands: true, session_id: "s", status: "continue", actions: [{ type: "wait", label: "Waiting for the page to load", command_id: "w", observation_id: req.observation.observation_id }] }
        : { guarded_commands: true, session_id: "s", status: "failed", actions: [] };
    } }).run();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].results[0].ok, true);
  assert.ok(Date.now() - started >= 3500);
  assert.equal(driver.calls.some(([name]) => ["click", "insertText", "submit"].includes(name)), false);
});

for (const scenario of ["stale", "navigation", "message"]) test(`controller rejects outdated plans: ${scenario}`, async () => {
  const driver = new GuardedDriver({ top: () => frameObs([{ ref: "1", role: "button", name: "Next" }], { document_id: "doc", viewport_width: 1000, viewport_height: 800 }) });
  let calls = 0;
  let agent;
  agent = new Agent({ tabId: 1, appId: null, driver, files: {}, notify: () => {}, report: async () => {}, agentAvailable: true,
    step: async (req) => {
      if (++calls === 1) {
        if (scenario === "navigation") driver.documentId = "new-doc";
        if (scenario === "message") agent.message("Can you see City?");
        return { guarded_commands: true, session_id: "s", status: "continue", actions: [{ type: "click", ref: "0.1", command_id: "c", observation_id: scenario === "stale" ? "stale" : req.observation.observation_id }] };
      }
      assert.equal(req.results[0].ok, false);
      if (scenario === "message") {
        assert.equal(req.user_message, "Can you see City?");
        assert.equal(req.inspect_only, undefined);
        assert.equal(req.observation.screenshot, "SHOT");
      }
      return { guarded_commands: true, session_id: "s", status: "failed", actions: [] };
    },
  });
  await agent.run();
  assert.equal(calls, 2);
  assert.equal(driver.calls.some(([name]) => name === "click"), false);
});

test("controller reports truncated observations explicitly", async () => {
  const driver = new GuardedDriver({ top: () => frameObs(Array.from({ length: 401 }, (_, i) => ({ ref: String(i), role: "button", name: "Next" })), { document_id: "doc" }) });
  const { observation } = await observeTab(driver, { extended: true });
  assert.equal(observation.elements.length, 400);
  assert.ok(observation.coverage.some((t) => /transport limit/.test(t)));
});

for (const approve of [false, true]) test(`controller pauses on an unexpected origin; continue=${approve}`, async () => {
  const driver = new GuardedDriver({ top: () => frameObs([], { document_id: "doc" }) });
  let calls = 0;
  let agent;
  agent = new Agent({ tabId: 1, appId: null, driver, files: {}, report: async () => {}, startUrl: "https://original.example.test/job",
    notify: (message) => { if (message.status === "waiting") queueMicrotask(() => approve ? agent.resume() : agent.stop()); },
    step: async () => { calls += 1; return { session_id: "s", guarded_commands: true, status: "failed", actions: [] }; },
  });
  await agent.run();
  assert.equal(calls, approve ? 1 : 0);
});


test("progress guard stops unchanged and cycling pages before more paid calls", () => {
  const guard = new ProgressGuard();
  const obs = (value) => frameObs([{ role: "textbox", name: "Name", value }]);
  for (let i = 0; i < 2; i++) assert.equal(guard.check({ ...obs(""), observation_id: String(i), screenshot: String(i) }), null);
  assert.match(guard.check(obs("")), /without progress/);
  guard.reset();
  // A pop-up that closes and reopens: two states taking turns.
  for (let i = 0; i < 4; i++) assert.equal(guard.check(obs(String(i % 2))), null);
  assert.match(guard.check(obs("0")), /without progress/);
  guard.reset();
  for (let i = 0; i < 40; i++) assert.equal(guard.check(obs(String(i))), null);
  assert.match(guard.check(obs("40")), /40-call safety limit/);
});

test("a step that only looked at the page is no stall", () => {
  const guard = new ProgressGuard();
  const same = frameObs([{ role: "textbox", name: "Name", value: "" }]);
  assert.equal(guard.check(same), null);
  for (let i = 0; i < 5; i++) {
    guard.noteReading(true); // a screenshot or review turn, then the same page again
    assert.equal(guard.check(same), null);
  }
  // Real inaction still stalls.
  assert.equal(guard.check(same), null);
  assert.match(guard.check(same), /without progress/);
});

test("a stall after failed fills asks the user instead of pausing", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "Describe a project" }], { document_id: "doc" }) });
  let calls = 0;
  const seen = [];
  const agent = new Agent({
    tabId: 4, driver, files: async () => null,
    notify: async (update) => {
      seen.push(update.status);
      if (update.status === "waiting") { agent.stop(); }
    },
    report: async () => {},
    step: async () => {
      calls += 1;
      return { guarded_commands: true, session_id: "s", status: "continue", actions: [{ type: "bogus", label: "Filled Describe a project", command_id: "c" + calls, observation_id: "stale" }] };
    },
  });
  await agent.run();
  assert.equal(seen.includes("paused"), false);
  assert.equal(seen.includes("waiting"), true);
  // The card names the field ("Describe a project"), not the verb the action's label starts with.
  assert.match(agent.log.join("\n"), /couldn't fill: Describe a project\./i);
});

test("a stall after failed fills takes one more look, with a fresh screenshot, before asking the user", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "Describe a project" }], { document_id: "doc" }) });
  const bodies = [];
  let asked = 0;
  const agent = new Agent({
    tabId: 4, driver, files: async () => null,
    notify: async (update) => { if (update.status === "waiting") { asked += 1; agent.stop(); } },
    report: async () => {},
    step: async (body) => {
      bodies.push(body);
      return { guarded_commands: true, session_id: "s", status: "continue", actions: [{ type: "bogus", label: "Filled Describe a project", command_id: "c" + bodies.length, observation_id: "stale" }] };
    },
  });
  await agent.run();
  const retries = bodies.filter((b) => b.stuck_retry);
  assert.equal(retries.length >= 1, true);
  assert.deepEqual(retries[0].stuck_retry.fields, ["Describe a project"]);
  assert.equal(bodies.findIndex((b) => b.stuck_retry) > 0, true); // after the first attempts, not before
  assert.equal(asked, 1); // the user is asked once, after the retry also failed
  assert.deepEqual(agent.recoveries.map((r) => r.kind), ['stuck_retry']);
});

test("the hand-off for a field the agent could not fill says what was tried and why it failed", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "Describe a project" }], { document_id: "doc" }) });
  let calls = 0;
  const agent = new Agent({
    tabId: 4, driver, files: async () => null,
    notify: async (update) => { if (update.status === "waiting") agent.stop(); },
    report: async () => {},
    step: async () => { calls += 1; return { guarded_commands: true, session_id: "s", status: "continue", actions: [{ type: "bogus", text: "Other", label: "Filled Describe a project", command_id: "c" + calls, observation_id: "stale" }] }; },
  });
  await agent.run();
  const handoff = agent.log.find((line) => /^I couldn't fill: Describe a project\./.test(line) && /Fill it yourself/.test(line));
  assert.ok(handoff, agent.log.join("\n"));
  assert.match(handoff, /Tried "Other": .+\. Fill it yourself/);
});

test("ProgressGuard keeps the labels of the latest failed actions", () => {
  const guard = new ProgressGuard();
  guard.noteFailures(["a", "b", "c", "d"]);
  assert.deepEqual(guard.failures, ["a", "b", "c"]);
  guard.reset();
  assert.deepEqual(guard.failures, []);
});

test("controller asks for help on a stalled run without issuing a third planning request", async () => {
  const driver = new FakeDriver({ top: () => frameObs([], { document_id: "doc" }) });
  let calls = 0;
  const seen = [];
  const agent = new Agent({
    tabId: 3, driver, files: async () => null,
    notify: async (update) => {
      seen.push(update.status);
      if (update.status === "waiting") agent.stop();
    },
    report: async () => {},
    step: async () => {
      calls += 1;
      return { guarded_commands: true, session_id: "s", status: "continue", actions: [] };
    },
  });
  await agent.run();
  assert.equal(calls, 2);
  assert.equal(seen.includes("paused"), false);
  assert.equal(seen.includes("waiting"), true);
  assert.match(agent.log.join("\n"), /not getting any further/i);
  assert.equal(driver.calls.at(-1)[0], "detach");
});

test("a dropdown with no match is closed with Escape only when its own list is open", async () => {
  class NoMatch extends FakeDriver {
    async call(frame, name, ...args) {
      if (name === "matchOption") return { ok: false, options: [] };
      if (name === "focusForTyping") return { ok: true, mode: "direct" };
      if (name === "scrollOptions") return false;
      return super.call(frame, name, ...args);
    }
  }
  const driver = new NoMatch({ top: () => frameObs([{ ref: "1", role: "combobox", name: "Country" }], { dialog: "Apply to Acme" }) });
  const { refs, frames } = await observeTab(driver);
  driver.pickerOpen = false; // the list never opened: Escape would close the Apply dialog
  await assert.rejects(execute(driver, refs, frames, { type: "select", ref: "0.1", text: "India" }, async () => null), /No option matches/);
  assert.equal(driver.calls.some((c) => c[0] === "press"), false);
  driver.pickerOpen = true;
  await assert.rejects(execute(driver, refs, frames, { type: "select", ref: "0.1", text: "India" }, async () => null), /No option matches/);
  assert.deepEqual(driver.calls.filter((c) => c[0] === "press"), [["press", "Escape"]]);
});

test("a model pick takes the single suggestion a search narrowed a role-less list to, and only an exact one", async () => {
  class Single extends FakeDriver {
    async call(frame, name, ...args) {
      if (name === "matchOption") return { ok: false, options: [] };
      if (name === "scrollOptions") return false;
      if (name === "typedSuggestion") return args[1] === "FastAPI" ? { ok: true, ref: "only", text: "FastAPI" } : { ok: false };
      if (name === "box" && args[0] === "only") this.committed = "FastAPI";
      return super.call(frame, name, ...args);
    }
  }
  const pick = async (text) => {
    const driver = new Single({ top: () => frameObs([{ ref: "1", role: "textbox", name: "Skill Set" }]) });
    driver.committed = "";
    const { refs, frames } = await observeTab(driver);
    return execute(driver, refs, frames, { type: "select", ref: "0.1", text, command_id: "c1" }, async () => null, true);
  };
  assert.deepEqual(await pick("FastAPI"), { matched: "FastAPI", committed: "FastAPI", verified: true });
  await assert.rejects(pick("Fast"), /No option matches "Fast"/);
});

test("select retries once when the first open shows no options, and opens the list again if it closed", async () => {
  class Slow extends FakeDriver {
    asked = 0;
    async call(frame, name, ...args) {
      if (name === "matchOption") return ++this.asked < 4 ? { ok: false, options: [] } : { ok: true, ref: "opt", text: "India +91" };
      if (name === "pickerOpen") return false;
      if (name === "scrollOptions") return false;
      return super.call(frame, name, ...args);
    }
  }
  const driver = new Slow({ top: () => frameObs([{ ref: "1", role: "combobox", name: "Country" }]) });
  driver.committed = "India +91";
  const { refs, frames } = await observeTab(driver);
  const result = await execute(driver, refs, frames, { type: "select", ref: "0.1", text: "India" }, async () => null);
  assert.deepEqual(result, { matched: "India +91", committed: "India +91", verified: true });
  assert.equal(driver.calls.filter((c) => c[0] === "click").length >= 3, true, "opened, re-opened, then clicked the option");
});

test("search text left in a combobox is not a pick: the key fallback needs the widget to show it", async () => {
  class Typed extends FakeDriver {
    async call(frame, name, ...args) {
      if (name === "matchOption") return { ok: false, options: [] };
      if (name === "scrollOptions") return false;
      if (name === "prepareKey") return true;
      if (name === "typedText") return "Yes";
      if (name === "committedValue") return args[1] ? (this.widgetShows ?? "") : "Yes";
      return super.call(frame, name, ...args);
    }
  }
  const driver = new Typed({ top: () => frameObs([{ ref: "1", role: "combobox", name: "Reference calls" }]) });
  const { refs, frames } = await observeTab(driver);
  await assert.rejects(execute(driver, refs, frames, { type: "select", ref: "0.1", text: "Yes" }, async () => null), /No option matches/);
  driver.widgetShows = "Yes";
  const ok = await execute(driver, refs, frames, { type: "select", ref: "0.1", text: "Yes" }, async () => null);
  assert.equal(ok.verified, true);
});

test("no option matches and nothing was typed: the first entry of the open menu is never pressed", async () => {
  class Unfiltered extends FakeDriver {
    async call(frame, name, ...args) {
      if (name === "matchOption") return { ok: false, options: [] };
      if (name === "scrollOptions") return false;
      if (name === "prepareKey") return true;
      if (name === "typedText") return ""; // the menu is open but unfiltered
      if (name === "committedValue") return "";
      return super.call(frame, name, ...args);
    }
  }
  const driver = new Unfiltered({ top: () => frameObs([{ ref: "1", role: "combobox", name: "Disability" }]) });
  const { refs, frames } = await observeTab(driver);
  await assert.rejects(execute(driver, refs, frames, { type: "select", ref: "0.1", text: "I don't wish to answer" }, async () => null), /No option matches/);
  assert.equal(driver.calls.some((c) => c[0] === "press" && (c[1] === "ArrowDown" || c[1] === "Enter")), false);
});

test("a list whose first entry is another option is never committed with Enter (a country list does not filter on +91)", async () => {
  class Afghanistan extends FakeDriver {
    async call(frame, name, ...args) {
      if (name === "matchOption") return { ok: false, options: [] };
      if (name === "scrollOptions") return false;
      if (name === "prepareKey") return true;
      if (name === "typedText") return "+91";
      if (name === "firstOptionMatches") return { known: true, matches: false }; // the first entry is Afghanistan +93
      if (name === "committedValue") return "";
      return super.call(frame, name, ...args);
    }
  }
  const driver = new Afghanistan({ top: () => frameObs([{ ref: "1", role: "combobox", name: "Country" }]) });
  const { refs, frames } = await observeTab(driver);
  await assert.rejects(execute(driver, refs, frames, { type: "select", ref: "0.1", text: "India (+91)" }, async () => null), /No option matches/);
  assert.equal(driver.calls.some((c) => c[0] === "press" && (c[1] === "ArrowDown" || c[1] === "Enter")), false);
});

test("a dial code is never typed into a country list's search box", async () => {
  class Slow extends FakeDriver {
    asked = 0;
    async call(frame, name, ...args) {
      if (name === "matchOption") return ++this.asked < 3 ? { ok: false, options: [] } : { ok: true, ref: "opt", text: "India +91" }; // the list renders late
      if (name === "committedValue") return "+91";
      return super.call(frame, name, ...args);
    }
  }
  const driver = new Slow({ top: () => frameObs([{ ref: "1", role: "combobox", name: "Country" }]) });
  const { refs, frames } = await observeTab(driver);
  const out = await execute(driver, refs, frames, { type: "select", ref: "0.1", text: "+91", command_id: "c" }, async () => null);
  assert.equal(out.verified, true);
  assert.equal(driver.calls.some((c) => c[0] === "insertText"), false);
});

test("a wrong entry that took the Enter is taken back and reported", async () => {
  class Wrong extends FakeDriver {
    shown = "";
    async press(key) { await super.press(key); if (key === "Enter") this.shown = "Yes, I have a disability"; if (key === "Backspace") this.shown = ""; }
    async call(frame, name, ...args) {
      if (name === "matchOption") return { ok: false, options: [] };
      if (name === "scrollOptions") return false;
      if (name === "prepareKey") return true;
      if (name === "typedText") return "I don't wish to answer";
      if (name === "committedValue") return this.shown;
      return super.call(frame, name, ...args);
    }
  }
  const driver = new Wrong({ top: () => frameObs([{ ref: "1", role: "combobox", name: "Disability" }]) });
  const { refs, frames } = await observeTab(driver);
  await assert.rejects(execute(driver, refs, frames, { type: "select", ref: "0.1", text: "I don't wish to answer" }, async () => null), /No option matches/);
  assert.equal(driver.shown, "", "the wrong pick was cleared");
  assert.equal(driver.calls.some((c) => c[0] === "press" && c[1] === "Backspace"), true);
});

test("check reads the box back, falls back to activating it, and flags one that will not tick", async () => {
  class Box extends FakeDriver {
    constructor(opts, behaviour) { super(opts); this.behaviour = behaviour; this.on = false; }
    async click(x, y) { await super.click(x, y); if (this.behaviour === "click") this.on = true; }
    async call(frame, name, ...args) {
      if (name === "state") return { checked: this.on };
      if (name === "activate") { if (this.behaviour === "activate") this.on = true; return true; }
      return super.call(frame, name, ...args);
    }
  }
  const run = async (behaviour, checked = true) => {
    const driver = new Box({ top: () => frameObs([{ ref: "1", role: "checkbox", name: "Asian" }]) }, behaviour);
    const { refs, frames } = await observeTab(driver);
    return { driver, result: await execute(driver, refs, frames, { type: "check", ref: "0.1", checked }, async () => null) };
  };
  assert.equal((await run("click")).result.verified, true);
  const viaActivate = await run("activate");
  assert.equal(viaActivate.result.verified, true);
  assert.equal(viaActivate.driver.calls.filter((c) => c[0] === "click").length, 1);
  assert.deepEqual(await run("never").then((r) => [r.result.checked, r.result.verified]), [false, false]);
  // Already in the wanted state: no click.
  const same = await run("click", false);
  assert.equal(same.result.verified, true);
  assert.equal(same.driver.calls.some((c) => c[0] === "click"), false);
});

test("hover, drag and wait_for", async () => {
  class Pointer extends FakeDriver {
    async hover(x, y) { this.calls.push(["hover", x, y]); }
    async drag(from, to) { this.calls.push(["drag", from, to]); }
  }
  const driver = new Pointer({ top: () => frameObs([{ ref: "1", role: "button", name: "Menu" }, { ref: "2", role: "listbox", name: "Order" }]) });
  const { refs, frames } = await observeTab(driver);
  await execute(driver, refs, frames, { type: "hover", ref: "0.1" }, async () => null);
  await execute(driver, refs, frames, { type: "drag", ref: "0.2", to_ref: "0.1" }, async () => null);
  assert.deepEqual(driver.calls.map((c) => c[0]), ["hover", "drag"]);
  driver.texts = ["Upload complete"];
  assert.equal(await execute(driver, refs, frames, { type: "wait_for", text: "Upload complete", ms: 500 }, async () => null), null);
  await assert.rejects(execute(driver, refs, frames, { type: "wait_for", text: "Never shown", ms: 300 }, async () => null), /did not appear/);
});

test("a browser dialog is handed to the user and the run resumes when it closes, without a model call", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "Name" }]) });
  let closeDialog;
  driver.dialog = { type: "confirm", message: "Leave site?" };
  driver.dialogClosed = () => new Promise((resolve) => { closeDialog = () => { driver.dialog = null; resolve(); }; });
  const updates = [];
  let steps = 0;
  const agent = new Agent({
    tabId: 3, driver, files: async () => null, report: async () => {},
    notify: async (update) => {
      updates.push(update);
      if (update.question?.kind === "blocker") setTimeout(() => closeDialog(), 10);
    },
    step: async () => {
      steps += 1;
      agent.stop();
      return { session_id: "s", status: "continue", actions: [] };
    },
  });
  await agent.run();
  const blocker = updates.find((u) => u.question?.kind === "blocker");
  assert.match(blocker.question.text, /Leave site\?.*Answer it yourself/);
  assert.equal(steps, 1); // one decision, after the dialog closed; none while it was open
});

test("a busy 409 is sent again with the same request_id; other errors are not", async () => {
  const sent = [];
  let calls = 0;
  const flaky = async (body) => { sent.push(body.request_id); if (++calls === 1) throw new BridgeError(409, "An agent decision is already running."); return { status: "ask_user" }; };
  assert.deepEqual(await stepWithRetry(flaky, { request_id: "r1" }, [0, 0]), { status: "ask_user" });
  assert.deepEqual(sent, ["r1", "r1"]);
  const verify = async () => { throw new BridgeError(409, "Verify the previous submission before autofilling again."); };
  await assert.rejects(stepWithRetry(verify, { request_id: "r2" }, [0, 0]), /Verify/);
  let tries = 0;
  const stuck = async () => { tries++; throw new BridgeError(409, "An agent decision is already running."); };
  await assert.rejects(stepWithRetry(stuck, { request_id: "r3" }, [0, 0]), /already running/);
  assert.equal(tries, 3);
});

test("a model turn past the platform's deadline (504) is not sent again; a 502 is", async () => {
  let slow = 0;
  const timedOut = async () => { slow++; throw new BridgeError(504, "The AI provider took too long to answer. Resume to try again."); };
  await assert.rejects(stepWithRetry(timedOut, { request_id: "r4" }, [0, 0]), /too long/);
  assert.equal(slow, 1);
  let bad = 0;
  const gateway = async () => { if (++bad === 1) throw new BridgeError(502, "The AI provider is unavailable right now."); return { status: "continue" }; };
  assert.deepEqual(await stepWithRetry(gateway, { request_id: "r5" }, [0, 0]), { status: "continue" });
  assert.equal(bad, 2);
});


test("Agent: a form that lives only in a child frame reports its required fields when ready", async () => {
  const driver = new FakeDriver({
    top: () => frameObs([]),
    child: () => frameObs([
      { ref: "1", role: "textbox", name: "Full name", required: true, value: "Ada Lovelace" },
      { ref: "2", role: "textbox", name: "Email", required: true, value: "" },
    ]),
  });
  const updates = [];
  const agent = new ScriptedAgent({
    tabId: 4, appId: 9, driver,
    step: async () => ({ session_id: "s", status: "ready_for_review", actions: [], filled: [], unresolved: [] }),
    files: async () => null,
    notify: (m) => updates.push(m), report: async () => {},
  });
  await agent.run();
  const ready = updates.find((u) => u.status === "ready");
  assert.deepEqual(ready.readiness, { total: 2, framed: 2, missing: [{ name: "Email", role: "textbox", framed: true }] });
});

test("Agent: a form split between the page and a frame counts both parts as the agent saw them", async () => {
  const driver = new FakeDriver({
    top: () => frameObs([{ ref: "1", role: "textbox", name: "Full name", required: true, value: "" }]),
    child: () => frameObs([{ ref: "1", role: "textbox", name: "Email", required: true, value: "ada@example.com" }]),
  });
  const updates = [];
  const agent = new ScriptedAgent({
    tabId: 4, appId: 9, driver,
    step: async () => ({ session_id: "s", status: "ready_for_review", actions: [], filled: [], unresolved: [] }),
    files: async () => null,
    notify: (m) => updates.push(m), report: async () => {},
  });
  await agent.run();
  const ready = updates.find((u) => u.status === "ready");
  assert.equal(ready.readiness.total, 2);
  assert.equal(ready.readiness.framed, 1);
  assert.deepEqual(ready.readiness.missing, [{ name: "Full name", role: "textbox", framed: false }]);
});

test("Agent: an embedded CAPTCHA does not interrupt accessible application fields", async () => {
  const driver = new FakeDriver({ top: () => frameObs([
    { ref: "1", role: "textbox", name: "Email" },
  ], { blockers: ["captcha"] }) });
  const updates = [];
  let calls = 0;
  const agent = new ScriptedAgent({
    tabId: 4, appId: 9, driver,
    step: async () => {
      calls++;
      return { session_id: "s", status: "ready_for_review", actions: [], filled: [], unresolved: [] };
    },
    files: async () => null,
    notify: (m) => updates.push(m), report: async () => {},
  });
  await agent.run();
  assert.equal(calls, 1);
  assert.equal(updates.some((u) => u.status === "waiting"), false);
  assert.equal(agent.status, "ready");
  assert.equal(updates.find((u) => u.status === "ready").captchaPending, true);
});

test("transient planning failures retry the identical request, including cached receipt identity", async () => {
  const body = { request_id: "same-decision", session_id: "s", results: [{ command_id: "c", ok: true }] };
  const seen = [];
  const result = await stepWithRetry(async (request) => {
    seen.push(request);
    if (seen.length < 3) throw new TypeError("Failed to fetch");
    return { session_id: "s", actions: [] };
  }, body, [0, 0]);
  assert.equal(result.session_id, "s");
  assert.equal(seen.length, 3);
  assert.ok(seen.every(request => request === body));
  for (const status of [400, 401, 403, 410]) {
    let calls = 0;
    await assert.rejects(stepWithRetry(async () => { calls++; throw { status }; }, body, [0]));
    assert.equal(calls, 1);
  }
});

test("an exhausted network retry pauses then preserves the request when resumed", async () => {
  const body = { request_id: "resume-identical" };
  const seen = [];
  const agent = new Agent({ driver: {}, step: async request => {
    seen.push(request);
    if (seen.length <= 3) throw Object.assign(new Error("Unavailable"), { status: 503 });
    return { session_id: "s" };
  }, notify() {}, report() {} });
  const emit = agent.emit.bind(agent);
  agent.emit = (...args) => { emit(...args); if (agent.paused) queueMicrotask(() => agent.resume()); };
  assert.equal((await agent.planningStep(body)).session_id, "s");
  assert.ok(seen.every(request => request === body));
  assert.equal(agent.controlRevision, 1, "the old plan is invalidated by the pause");
  assert.match(agent.log.join(" "), /AI provider is temporarily unavailable/);
});

test("a spent run limit stops with that reason instead of blaming the provider and retrying", async () => {
  let calls = 0;
  const agent = new Agent({ driver: {}, step: async () => { calls++; throw Object.assign(new Error("The form agent reached its run limit."), { status: 429 }); }, notify() {}, report() {} });
  await assert.rejects(agent.planningStep({ request_id: "limit" }), (error) => /reached its limit for this application/.test(error.message) && error.failure_code === "agent_budget");
  assert.equal(agent.paused, false);
  assert.ok(!/temporarily unavailable/.test(agent.log.join(" ")), agent.log.join(" "));
  assert.ok(calls <= 4, `${calls} calls`);
});

test("expired sessions require Resume and restart from a fresh observation without pending permissions", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const bodies = [];
  let agent;
  agent = new Agent({ tabId: 1, appId: null, driver,
    step: async body => {
      bodies.push(body);
      if (bodies.length === 1) return { guarded_commands: true, session_id: "expired", status: "continue", actions: [] };
      if (bodies.length === 2) throw new BridgeError(410, "gone");
      return { guarded_commands: true, session_id: "replacement", status: "ready_for_review", actions: [] };
    }, agentAvailable: true,
    files: async () => null, report: async () => { setTimeout(() => agent.input("stop"), 0); },
    notify: async message => {
      if (message.status === "paused" && /planning session expired/.test(message.message ?? "")) queueMicrotask(() => agent.resume());
    },
  });
  await agent.run();
  assert.equal(agent.status, "ready");
  assert.equal(bodies[1].session_id, "expired");
  assert.equal(bodies[2].session_id, null);
  assert.notEqual(bodies[2].observation.observation_id, bodies[1].observation.observation_id);
  assert.deepEqual(bodies[2].results, []);
  assert.equal(bodies[2].resumed, undefined);
  assert.equal(bodies[2].user_reply, undefined);
});

test("a custom provider outage pauses for Resume and retries the same request once the user resumes", async () => {
  let calls = 0;
  const agent = new Agent({ driver: {}, step: async () => { calls++; if (calls === 1) throw new TypeError("provider unavailable"); return { ok: true }; }, notify() {}, report() {} });
  agent.planner = "custom";
  const pending = agent.planningStep({ request_id: "local" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(agent.status, "paused");
  assert.equal(calls, 1, "no automatic replay while paused");
  assert.match(agent.log.join(" "), /AI provider is temporarily unavailable/);
  agent.resume();
  assert.deepEqual(await pending, { ok: true });
  assert.equal(calls, 2);
});

test("a slow planning call is reported while it runs, so the chat is not silent", async () => {
  const agent = new Agent({ driver: {}, step: async () => { await new Promise((resolve) => setTimeout(resolve, 90)); return { ok: true }; }, notify() {}, report() {} });
  agent.silenceMs = 25;
  assert.deepEqual(await agent.planningStep({ request_id: "slow" }), { ok: true });
  assert.ok(agent.log.some((line) => /Still waiting for the AI provider \(\d+s\)/.test(line)), agent.log.join("|"));
  const quick = new Agent({ driver: {}, step: async () => ({ ok: true }), notify() {}, report() {} });
  quick.silenceMs = 25;
  await quick.planningStep({ request_id: "fast" });
  assert.equal(quick.log.some((line) => /Still waiting/.test(line)), false);
});

test("stopping while the custom provider is down ends the step without another call", async () => {
  let calls = 0;
  const agent = new Agent({ driver: {}, step: async () => { calls++; throw new TypeError("provider unavailable"); }, notify() {}, report() {} });
  agent.planner = "custom";
  const pending = agent.planningStep({ request_id: "local" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  agent.stop("test over");
  assert.equal(await pending, null);
  assert.equal(calls, 1);
});

test("a provider that rejects the key is not treated as an outage", async () => {
  const agent = new Agent({ driver: {}, step: async () => { throw Object.assign(new Error("AI provider returned HTTP 401. Check your endpoint, key and model."), { status: 401 }); }, notify() {}, report() {} });
  agent.planner = "custom";
  await assert.rejects(agent.planningStep({ request_id: "local" }), /HTTP 401/);
});

test("the controller refuses an incompatible server before executing any command", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "Name" }]) });
  const agent = new Agent({ tabId: 1, driver, files: async () => null, notify() {}, report: async () => {},
    step: async () => ({ session_id: "old", status: "continue", actions: [{ type: "type", ref: "0.1", text: "must not run" }] }),
  });
  await agent.run();
  assert.equal(agent.status, "failed");
  assert.match(agent.log.join(" "), /does not support guarded commands/);
  assert.equal(driver.calls.some(([name]) => name === "insertText" || name === "click"), false);
});

test('ready hand-off adds no line from the loop', async () => {
  const driver = new FakeDriver({ top: () => frameObs([
    { ref: '1', role: 'textbox', name: 'Work authorization', required: true, value: '' },
    { ref: '2', role: 'checkbox', name: 'Optional contact consent', required: false, checked: false },
  ]) });
  const updates = [];
  const agent = new ScriptedAgent({ tabId: 4, appId: 9, driver,
    step: async () => ({ session_id: 's', status: 'ready_for_review', actions: [], filled: [], unresolved: ['Work authorization', 'Optional contact consent'] }),
    files: async () => null, notify: (m) => updates.push(m), report: async () => {},
  });
  await agent.run();
  const ready = updates.find((u) => u.status === 'ready');
  assert.doesNotMatch(ready.log.join('\n'), /Everything I could fill is done|Continuing|Started\. Watching/);
  assert.equal(ready.log.join("\n"), ""); // the loop writes no line of its own at the hand-off; the agent's message is shown by the panel
  assert.equal(driver.calls.some(([name]) => name === 'submit'), false);
});

test('a trusted click waits for a smoothly scrolling field to stop moving', async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const baseCall = driver.call.bind(driver);
  const positions = [2800, 2800, 1600, 800, 800];
  driver.call = async (frame, name, ...args) => name === 'box'
    ? { x: 200, y: positions.length > 1 ? positions.shift() : positions[0], width: 100, height: 30 }
    : baseCall(frame, name, ...args);
  const refs = new Map([['field', { frame: TOP, local: '1', role: 'combobox', inViewport: false, viewportHeight: 1600 }]]);
  await execute(driver, refs, [TOP], { type: 'click', ref: 'field' }, async () => null);
  assert.deepEqual(driver.calls.filter(([name]) => name === 'click'), [['click', 200, 800]]);
});

test('reading picker choices clears only an uncommitted filter, preserving selected values', async () => {
  for (const query of ['Unsupported search', '']) {
    let typed = query;
    const driver = new FakeDriver({ top: () => frameObs([]) });
    const baseCall = driver.call.bind(driver);
    driver.call = async (frame, name, ...args) => name === 'typedText' ? typed
      : name === 'shownChoices' ? (typed ? [] : ['General category', 'Other'])
      : baseCall(frame, name, ...args);
    driver.press = async (key) => { driver.calls.push(['press', key]); if (key === 'Backspace') typed = ''; };
    const refs = new Map([['picker', { frame: TOP, local: '1' }]]);
    const choices = await questionChoices(driver, refs, [TOP], { elements: [{ ref: 'picker', role: 'combobox', value: 'A committed category' }] }, { ref: 'picker' });
    assert.deepEqual(choices, ['General category', 'Other']);
    assert.equal(driver.calls.some(([name, key]) => name === 'press' && key === 'Backspace'), Boolean(query));
  }
});

test("reading picker choices marks its own clicks and keys as the agent's, so the field is not locked as edited by the user", async () => {
  // The page records trusted input outside this window as the user's own edit. Clearing a search that matched
  // nothing used to lock a blank Location: the agent could neither ask about it nor fill it.
  for (const expanded of [false, true]) {
    let typed = "Austin, Texas, United States";
    let executing = false;
    let listOpen = expanded;
    const outside = [];
    const driver = new FakeDriver({ top: () => frameObs([]) });
    const baseCall = driver.call.bind(driver);
    driver.call = async (frame, name, ...args) => {
      if (name === "executionState") { executing = args[0]; return; }
      if (name === "typedText") return typed;
      if (name === "pickerOpen") return listOpen;
      if (name === "shownChoices") return expanded || !typed ? ["Austin, TX, USA"] : [];
      return baseCall(frame, name, ...args);
    };
    driver.click = async () => { listOpen = true; if (!executing) outside.push("click"); };
    driver.press = async (key) => { if (key === "Backspace") typed = ""; if (!executing) outside.push(key); };
    const refs = new Map([["location", { frame: TOP, local: "1" }]]);
    const choices = await questionChoices(driver, refs, [TOP], { elements: [{ ref: "location", role: "combobox", name: "Location", value: "", expanded }] }, { ref: "location" });
    assert.deepEqual(choices, ["Austin, TX, USA"]);
    assert.deepEqual(outside, []);
    assert.equal(executing, false, "the user's own edits are tracked again afterwards");
  }
});

test('a dropdown option is not clicked when its point hits a different control', async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const baseCall = driver.call.bind(driver);
  driver.call = async (frame, name, ...args) => name === 'matchOption'
    ? { ok: true, ref: 'option', text: 'Bengaluru' }
    : name === 'activateOption' ? { ok: false, detail: 'not an option the page script accepts' }
    : name === 'hitTest' ? args[2] !== 'option' : baseCall(frame, name, ...args);
  const refs = new Map([['field', { frame: TOP, local: '1', role: 'combobox' }]]);
  await assert.rejects(execute(driver, refs, [TOP], { type: 'select', ref: 'field', text: 'Bengaluru', command_id: 'c' }, async () => null), /obscured|changed/);
});

test('an option whose point hits another control is activated on the option itself, and only when the page script accepts it', async () => {
  const make = (activation) => {
    const driver = new FakeDriver({ top: () => frameObs([]) });
    const baseCall = driver.call.bind(driver);
    driver.call = async (frame, name, ...args) => {
      if (name === 'matchOption') return { ok: true, ref: 'option', text: 'Other' };
      if (name === 'hitTest') return args[2] !== 'option';
      if (name === 'activateOption') { driver.calls.push(['activateOption', args[0]]); return activation; }
      if (name === 'committedValue') return 'Other';
      if (name === 'showsChoice') return true;
      return baseCall(frame, name, ...args);
    };
    return driver;
  };
  const refs = new Map([['field', { frame: TOP, local: '1', role: 'combobox' }]]);
  const action = { type: 'select', ref: 'field', text: 'Other', command_id: 'c' };
  const driver = make({ ok: true });
  const result = await execute(driver, refs, [TOP], action, async () => null);
  assert.equal(result.verified, true);
  assert.deepEqual(driver.calls.filter(([name]) => name === 'activateOption'), [['activateOption', 'option']]);
  assert.equal(result.via, 'activateOption');
  // The page script refuses (not an option, a submit control, gone): the original refusal stands.
  await assert.rejects(execute(make({ ok: false, detail: 'refused' }), refs, [TOP], action, async () => null), /obscured|changed/);
});

test('phone verification rejects the right national digits under the wrong international prefix', async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  driver.phonePlans = [{ ok: true, text: '6381868258', countryRef: 'country' }];
  driver.committed = '+93 6381868258';
  const refs = new Map([['phone', { frame: TOP, local: '1', inputType: 'tel' }]]);
  const result = await execute(driver, refs, [TOP], { type: 'type', ref: 'phone', text: '+91 6381868258', command_id: 'phone-write' }, async () => null);
  assert.equal(result.verified, false);
});

test("console and network notes ride on an extended observation, never on a plain one", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "First name" }]) });
  driver.diagnostics = () => ({ console: [{ level: "error", text: "x" }], network: [] });
  assert.equal((await observeTab(driver)).observation.diagnostics, undefined);
  assert.deepEqual((await observeTab(driver, { extended: true })).observation.diagnostics.console[0].text, "x");
});

test("a page step that never returns fails with a message instead of stalling the run", async () => {
  const { withDeadline } = await import("../src/page-control/loop.js");
  assert.equal(await withDeadline(Promise.resolve("fine"), 50, "observing the page"), "fine");
  await assert.rejects(() => withDeadline(new Promise(() => {}), 30, "observing the page"), /Timed out after 0\.03 s observing the page|Timed out.*observing the page/);
});

test("execute passes ruleMatch=true for rules_led selects and ruleMatch=false for model-driven selects", async () => {
  const seen = [];
  const makeDriver = () => {
    const driver = new FakeDriver({ top: () => frameObs([]) });
    const baseCall = driver.call.bind(driver);
    driver.call = async (frame, name, ...args) => {
      if (name === "selectNative") {
        seen.push(args[2]);
        return { native: true, ok: true, value: "India (+91)" };
      }
      return baseCall(frame, name, ...args);
    };
    return driver;
  };
  const refs = new Map([["0.1", { frame: TOP, local: "1", role: "select" }]]);
  const action = { type: "select", ref: "0.1", text: "+91" };
  await execute(makeDriver(), refs, [TOP], action, async () => null, false);
  await execute(makeDriver(), refs, [TOP], action, async () => null, true);
  assert.deepEqual(seen, [true, false]);
});

test("execute marks model-driven formatted writes as changed (not failed), while dropped writes stay unverified", async () => {
  const makeDriver = (afterValue) => {
    const driver = new FakeDriver({ top: () => frameObs([]) });
    let typed = false;
    const baseInsert = driver.insertText.bind(driver);
    driver.insertText = async (t) => { typed = true; return baseInsert(t); };
    const baseCall = driver.call.bind(driver);
    driver.call = async (frame, name, ...args) => {
      if (name === "committedValue") return typed ? afterValue : "";
      if (name === "pickerOpen") return false;
      return baseCall(frame, name, ...args);
    };
    return driver;
  };
  const refs = new Map([["0.1", { frame: TOP, local: "1", role: "textbox" }]]);
  const formatted = await execute(makeDriver("(555) 010-0199"), refs, [TOP], { type: "type", ref: "0.1", text: "5550100199", command_id: "c1" }, async () => null, true);
  assert.deepEqual(formatted, { matched: "5550100199", committed: "(555) 010-0199", verified: false, changed: true });

  const dropped = await execute(makeDriver(""), refs, [TOP], { type: "type", ref: "0.1", text: "~5 years", command_id: "c2" }, async () => null, true);
  assert.deepEqual(dropped, { matched: "~5 years", committed: "", verified: false });
});

test("execute does not verify an echoed value when the page rejects it", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const baseCall = driver.call.bind(driver);
  driver.call = async (frame, name, ...args) => {
    if (name === "state") return { value: "5550100199", invalid: true, error: "Please enter a valid Mobile." };
    if (name === "pickerOpen") return false;
    return baseCall(frame, name, ...args);
  };
  const refs = new Map([["0.1", { frame: TOP, local: "1", role: "textbox" }]]);
  const action = { type: "type", ref: "0.1", text: "5550100199", command_id: "c1" };
  assert.deepEqual(await execute(driver, refs, [TOP], action, async () => null, true), {
    matched: "5550100199", verified: false, error: "Please enter a valid Mobile.",
  });
});

test("ProgressGuard keeps a failed action's field even if it mutated the DOM, and clears it after a succeeding state change", () => {
  const guard = new ProgressGuard();
  const s1 = frameObs([{ role: "textbox", name: "Current Location", value: "" }]);
  const s2 = frameObs([{ role: "textbox", name: "Current Location", value: "" }], { errors: ["Please enter your location"] });
  const s3 = frameObs([{ role: "textbox", name: "Current Location", value: "Trichy, Tamil Nadu, India" }]);
  assert.equal(guard.check(s1), null);
  guard.noteFailures(["Current Location"], [{ label: "Current Location", tried: "Trichy", error: "No match" }]);
  assert.equal(guard.check(s2), null);
  assert.deepEqual(guard.failures, ["Current Location"]);
  guard.noteFailures([], []);
  assert.equal(guard.check(s2), null);
  assert.deepEqual(guard.failures, ["Current Location"]);
  assert.equal(guard.check(s3), null);
  assert.deepEqual(guard.failures, []);
});

test("isInsufficientCreditsError distinguishes platform credit exhaustion from plan limits and other statuses", () => {
  assert.equal(isInsufficientCreditsError(new BridgeError(402, "This needs 5 credits; you have 0.", "insufficient_credits")), true);
  assert.equal(isInsufficientCreditsError(new BridgeError(402, "Plan limit reached.", "plan_limit")), false);
  assert.equal(isInsufficientCreditsError(new BridgeError(402, "Not enough credits")), true);
  assert.equal(isInsufficientCreditsError(new BridgeError(402, "Payment required")), false);
  assert.equal(isInsufficientCreditsError(new BridgeError(500, "credits")), false);
  assert.equal(isInsufficientCreditsError(null), false);
});

test("platform 402 insufficient_credits falls back to rule-based for this run and continues seamlessly", async () => {
  const driver = new GuardedDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "First name", value: "" }], { document_id: "doc" }) });
  const notices = [];
  let aiCalls = 0;
  let fallbackCreated = 0;
  let fallbackCalls = 0;
  const fallbackObsIds = [];
  const agent = new Agent({
    tabId: 1,
    appId: null,
    driver,
    files: {},
    notify: (m) => { notices.push(m); },
    report: async () => {},
    step: async () => {
      aiCalls += 1;
      throw new BridgeError(402, "This needs 5 credits; you have 0.", "insufficient_credits");
    },
    fallbackStep: () => {
      fallbackCreated += 1;
      return async (req) => {
        fallbackCalls += 1;
        fallbackObsIds.push(req.observation.observation_id);
        if (fallbackCalls === 1) {
          return {
            guarded_commands: true,
            session_id: "rules-1",
            agent_engine: "rules_led",
            status: "continue",
            want_screenshot: false,
            actions: [{ type: "type", ref: "0.1", text: "Ada", command_id: "r1", observation_id: req.observation.observation_id }],
            message: "Filled First name.",
          };
        }
        return {
          guarded_commands: true,
          session_id: "rules-1",
          agent_engine: "rules_led",
          status: "ready_for_review",
          want_screenshot: false,
          actions: [],
          message: "Ready to review.",
        };
      };
    },
  });
  const runPromise = agent.run();
  // Stop once it reaches ready_for_review so waitForUser resolves.
  await new Promise((resolve) => {
    const origNotify = agent.notify;
    agent.notify = (m) => { origNotify(m); if (m.status === "ready") { agent.stop("Done"); resolve(); } };
  });
  await runPromise;
  assert.equal(aiCalls, 1);
  assert.equal(fallbackCreated, 1);
  assert.equal(fallbackCalls, 2);
  assert.equal(agent.planner, "rules");
  assert.equal(agent.last.agent_engine, "rules_led");
  assert.ok(agent.log.includes(CREDIT_FALLBACK_NOTICE));
  assert.ok(notices.some((m) => m.message === CREDIT_FALLBACK_NOTICE));
  assert.equal(fallbackObsIds.every(Boolean), true);
});

test("402 plan_limit, non-402 errors, custom planner, and stopped runs do not fall back", async () => {
  const cases = [
    { name: "plan_limit", planner: "platform", error: new BridgeError(402, "Plan limit reached.", "plan_limit") },
    { name: "server_500", planner: "platform", error: new BridgeError(500, "Internal error") },
    { name: "custom_402", planner: "custom", error: new BridgeError(402, "Insufficient credits", "insufficient_credits") },
  ];
  for (const c of cases) {
    const driver = new GuardedDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "First name", value: "" }], { document_id: "doc" }) });
    let fallbackCreated = 0;
    const agent = new Agent({
      tabId: 1,
      appId: null,
      driver,
      files: {},
      notify: () => {},
      report: async () => {},
      step: async () => { throw c.error; },
      fallbackStep: () => { fallbackCreated += 1; return async () => ({ guarded_commands: true, session_id: "r", agent_engine: "rules_led", status: "ready_for_review", actions: [] }); },
    });
    agent.planner = c.planner;
    await agent.run();
    assert.equal(fallbackCreated, 0, `${c.name} should not fall back`);
    assert.equal(agent.status, "failed", `${c.name} should fail closed`);
    assert.equal(agent.planner, c.planner, `${c.name} should preserve planner`);
  }

  // A run stopped while the model call is in flight does not fall back either.
  const driver = new GuardedDriver({ top: () => frameObs([{ ref: "1", role: "textbox", name: "First name", value: "" }], { document_id: "doc" }) });
  let fallbackCreated = 0;
  let rejectModel;
  const agent = new Agent({
    tabId: 1,
    appId: null,
    driver,
    files: {},
    notify: () => {},
    report: async () => {},
    step: () => new Promise((_, reject) => { rejectModel = reject; }),
    fallbackStep: () => { fallbackCreated += 1; return async () => ({ guarded_commands: true, session_id: "r", agent_engine: "rules_led", status: "ready_for_review", actions: [] }); },
  });
  const running = agent.run();
  while (!rejectModel) await new Promise((r) => setTimeout(r, 5));
  agent.stop("User stopped");
  rejectModel(new BridgeError(402, "This needs 5 credits; you have 0.", "insufficient_credits"));
  await running;
  assert.equal(fallbackCreated, 0);
});

test("transient AI provider outage switches to the local rule engine with a notification when fallbackStep is attached", async () => {
  const driver = new GuardedDriver({
    top: () => frameObs([{ ref: "1", role: "textbox", name: "First name", value: "" }], { document_id: "doc" }),
  });
  const notices = [];
  let aiCalls = 0;
  let fallbackCreated = 0;
  let fallbackCalls = 0;
  const agent = new Agent({
    tabId: 1,
    appId: null,
    driver,
    files: {},
    notify: (m) => { notices.push(m); },
    report: async () => {},
    step: async () => {
      aiCalls += 1;
      throw new BridgeError(503, "The AI provider is unavailable right now. Try again shortly.");
    },
    fallbackStep: () => {
      fallbackCreated += 1;
      return async (req) => {
        fallbackCalls += 1;
        if (fallbackCalls === 1) {
          return {
            guarded_commands: true,
            session_id: "rules-1",
            agent_engine: "rules_led",
            status: "continue",
            want_screenshot: false,
            actions: [{ type: "type", ref: "0.1", text: "Ada", command_id: "r1", observation_id: req.observation.observation_id }],
            message: "Filled First name.",
          };
        }
        return {
          guarded_commands: true,
          session_id: "rules-1",
          agent_engine: "rules_led",
          status: "ready_for_review",
          want_screenshot: false,
          actions: [],
          message: "Ready to review.",
        };
      };
    },
  });
  const runPromise = agent.run();
  await new Promise((resolve) => {
    const origNotify = agent.notify;
    agent.notify = (m) => { origNotify(m); if (m.status === "ready") { agent.stop("Done"); resolve(); } };
  });
  await runPromise;
  assert.ok(aiCalls >= 1);
  assert.equal(fallbackCreated, 1);
  assert.equal(fallbackCalls, 2);
  assert.equal(agent.planner, "rules");
  assert.equal(agent.last.agent_engine, "rules_led");
  assert.ok(agent.log.includes(PROVIDER_FALLBACK_NOTICE));
  assert.ok(notices.some((m) => m.message === PROVIDER_FALLBACK_NOTICE));
});

test("Agent clears previous tab log messages after switch_tab so referral-tab messages do not replay", async () => {
  let switched = false;
  const driver = new GuardedDriver({
    top: () => frameObs(
      switched
        ? [{ ref: "1", role: "textbox", name: "Name*", value: "" }]
        : [{ ref: "1", role: "link", name: "Apply" }],
      {
        url: switched ? "https://jobs.ashbyhq.com/acme/1/application" : "https://arbeitnow.co.uk/jobs/1",
        document_id: switched ? "doc-ats" : "doc-board",
      },
    ),
  });
  driver.documentId = "doc-board";
  driver.applicationTabs = async () => (switched ? [] : [{ id: 99, url: "https://jobs.ashbyhq.com/acme/1/application" }]);
  driver.switchTab = async (id) => {
    assert.equal(id, 99);
    switched = true;
    driver.documentId = "doc-ats";
  };
  let turn = 0;
  const notices = [];
  const agent = new Agent({
    tabId: 1,
    appId: null,
    driver,
    files: {},
    notify: (m) => { notices.push(m); },
    report: async () => {},
    step: async (req) => {
      turn += 1;
      if (turn === 1) {
        return {
          guarded_commands: true,
          session_id: "s-tab",
          agent_engine: "ai_led",
          status: "continue",
          want_screenshot: false,
          pre_messages: ["Filled Email address."],
          actions: [{ type: "switch_tab", tab_id: 99, command_id: "sw-1", observation_id: req.observation.observation_id }],
          message: "",
        };
      }
      return {
        guarded_commands: true,
        session_id: "s-tab",
        agent_engine: "ai_led",
        status: "ready_for_review",
        want_screenshot: false,
        pre_messages: ["Filled Name."],
        actions: [],
        message: "Ready to review.",
      };
    },
  });
  const runPromise = agent.run();
  await new Promise((resolve) => {
    const origNotify = agent.notify;
    agent.notify = (m) => { origNotify(m); if (m.status === "ready") { agent.stop("Done"); resolve(); } };
  });
  await runPromise;
  assert.ok(!agent.log.includes("Filled Email address."));
  assert.ok(agent.log.includes("Filled Name."));
});

// Zoho Recruit (live, 2026-12-01): every step uploaded the resume into an autofill box that rewrote the form. Each upload
// succeeded and the page came back the same, so the hand-off named the first open field instead of what kept repeating.
test("a stall after actions that succeed but change nothing names the repeated action", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "button", name: "Autofill" }, { ref: "2", role: "textbox", name: "Experience in Months" }], { document_id: "doc" }) });
  let calls = 0;
  const agent = new Agent({
    tabId: 4, driver, files: async () => null,
    notify: async (update) => { if (update.status === "waiting") agent.stop(); },
    report: async () => {},
    step: async (body) => {
      calls += 1;
      const ref = body.observation.elements.find((e) => e.name === "Autofill")?.ref;
      return { guarded_commands: true, session_id: "s", status: "continue", actions: [{ type: "click", ref, label: "Upload resume", command_id: "c" + calls, observation_id: body.observation.observation_id }] };
    },
  });
  await agent.run();
  const handoff = agent.log.find((line) => /Upload resume/.test(line));
  assert.ok(handoff, agent.log.join("\n"));
  assert.doesNotMatch(handoff, /stuck on: Experience in Months/);
});

test("a stall after an unlabeled repeated action includes the target element name", async () => {
  const driver = new FakeDriver({ top: () => frameObs([{ ref: "1", role: "button", name: "Next" }, { ref: "2", role: "textbox", name: "Location (city)", value: "Trichy" }], { document_id: "doc" }) });
  let calls = 0;
  const agent = new Agent({
    tabId: 5, driver, files: async () => null,
    notify: async (update) => { if (update.status === "waiting") agent.stop(); },
    report: async () => {},
    step: async (body) => {
      calls += 1;
      const ref = body.observation.elements.find((e) => e.name === "Next")?.ref;
      return { guarded_commands: true, session_id: "s", status: "continue", actions: [{ type: "click", ref, command_id: "c" + calls, observation_id: body.observation.observation_id }] };
    },
  });
  await agent.run();
  const handoff = agent.log.find((line) => /I kept repeating: click Next\b/.test(line));
  assert.ok(handoff, agent.log.join("\n"));
});

test("fastFail select clears unpicked search text when no option matches", async () => {
  const driver = new FakeDriver({
    top: () => frameObs([{ ref: "1", role: "textbox", name: "Location (city)", popup: true, value: "" }], { document_id: "doc" }),
  });
  const origCall = driver.call.bind(driver);
  driver.call = async (frame, name, ...args) => {
    if (name === "selectNative") return { native: false };
    if (name === "focusForTyping") return { ok: true, mode: "keys", popup: true };
    if (name === "matchOption") return { ok: false, options: ["Tiruchirappalli, Tamil Nadu, India"] };
    if (name === "pickerOpen") return true;
    if (name === "scrollOptions") return false;
    if (name === "blur") return true;
    return origCall(frame, name, ...args);
  };
  const pressed = [];
  const origPress = driver.press.bind(driver);
  driver.press = async (key) => { pressed.push(key); return origPress(key); };
  let seenResult = null;
  let calls = 0;
  const agent = new Agent({
    tabId: 5, driver, files: async () => null,
    notify: async () => {},
    report: async () => {},
    step: async (body) => {
      calls += 1;
      if (calls === 1) {
        const ref = body.observation.elements[0].ref;
        return {
          guarded_commands: true, local_rule_step: true, session_id: "s", status: "continue",
          actions: [{ type: "select", ref, text: "Trichy, Tamil Nadu", fast_fail: true, command_id: "c1", observation_id: body.observation.observation_id }],
        };
      }
      seenResult = body.results?.[0];
      return { session_id: "s", status: "done", message: "done", actions: [] };
    },
  });
  await agent.run();
  assert.equal(seenResult?.ok, false);
  assert.match(seenResult?.detail ?? "", /Tiruchirappalli, Tamil Nadu, India/);
  assert.ok(pressed.includes("Escape"), `expected Escape to close picker, got ${JSON.stringify(pressed)}`);
  assert.ok(pressed.includes("Backspace"), `expected Backspace to clear unpicked search text, got ${JSON.stringify(pressed)}`);
});

test("Agent: already_applied ends the run with status submitted and reports submitted", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const updates = [];
  const reports = [];
  const agent = new ScriptedAgent({
    tabId: 12, appId: 42, driver,
    step: async () => ({
      session_id: "s-sub",
      status: "already_applied",
      message: "Site confirms you have already applied.",
      actions: [],
    }),
    files: async () => null,
    notify: async (m) => updates.push(m),
    report: async (event, res, url) => reports.push([event, res.status, res.message, url]),
  });
  await agent.run();
  assert.equal(agent.status, "submitted");
  assert.deepEqual(reports, [["submitted", "already_applied", "Site confirms you have already applied.", "https://careers.example.com/apply"]]);
  assert.ok(updates.some((u) => u.status === "submitted" && u.message === "Site confirms you have already applied."));
  assert.deepEqual(driver.calls.at(-1), ["detach"]);
});

test("a run that ends without an outcome is reported once, with why", async () => {
  const reports = [];
  const make = () => new Agent({ driver: {}, step: async () => null, notify() {}, report: async (event, res) => { reports.push([event, res.failure_code]); } });
  const stopped = make();
  stopped.stop("The tab was closed.", "tab_closed");
  stopped.stop("Again.");
  make().stop();
  make().stop("Restarted.", null);
  const gaveUp = make();
  gaveUp.last = { question: { kind: "blocker", reason: "agent_gave_up" } };
  gaveUp.stop("The page was reloaded.", "page_reloaded");
  const ready = make();
  ready.status = "ready";
  ready.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reports, [["stopped", "tab_closed"], ["stopped", "cancelled"], ["stopped", "agent_gave_up"]]);
});

test("observeTab caches driver.offset once per frame and execute wait honors action.ms", async () => {
  let offsetCalls = 0;
  const driver = new FakeDriver({
    top: () => frameObs([
      { ref: "1", role: "textbox", name: "A", bounds: [1, 2, 100, 20] },
      { ref: "2", role: "textbox", name: "B", bounds: [1, 30, 100, 20] },
      { ref: "3", role: "textbox", name: "C", bounds: [1, 60, 100, 20] },
    ]),
  });
  driver.offset = async () => { offsetCalls += 1; return { x: 10, y: 20 }; };
  const { observation } = await observeTab(driver, { extended: true });
  assert.equal(offsetCalls, 1);
  assert.deepEqual(observation.elements[0].bounds, [11, 22, 100, 20]);

  const started = Date.now();
  await execute(driver, new Map(), [TOP], { type: "wait", ms: 20 }, async () => null);
  assert.ok(Date.now() - started < 1000, "wait should honor short action.ms instead of sleeping 4000ms");
});

test("questionChoices reads already-expanded controls without clicking first, including custom textboxes", async () => {
  const driver = new FakeDriver({ top: () => frameObs([
    { ref: "1", role: "textbox", name: "LLM comfort", expanded: true },
  ]) });
  driver.shown = ["Not comfortable", "Expert"];
  const { observation, refs, frames } = await observeTab(driver);
  const got = await questionChoices(driver, refs, frames, observation, { kind: "question", text: "?", ref: "0.1" });
  assert.deepEqual(got, ["Not comfortable", "Expert"]);
  assert.deepEqual(driver.calls.filter((c) => c[0] === "click"), []);
});

test("execute verifies rule-based formatted numeric writes via holdsTyped", async () => {
  const driver = new FakeDriver({ top: () => frameObs([]) });
  const baseCall = driver.call.bind(driver);
  driver.call = async (frame, name, ...args) => {
    if (name === "committedValue") return "22,00,000";
    if (name === "pickerOpen") return false;
    return baseCall(frame, name, ...args);
  };
  const refs = new Map([["0.1", { frame: TOP, local: "1", role: "textbox" }]]);
  const res = await execute(driver, refs, [TOP], { type: "type", ref: "0.1", text: "2200000", command_id: "c1" }, async () => null, false);
  assert.equal(res.verified, true);
  assert.equal(res.committed, "22,00,000");
});

test("controller skips turn-0 and reply/skip screenshots and idle settles, and preserves results across combined write + ask_user", async () => {
  let salary = "";
  const settleArgs = [];
  const driver = new GuardedDriver({
    top: () => frameObs([
      { ref: "1", role: "textbox", name: "Salary", value: salary, required: true },
      { ref: "2", role: "textbox", name: "Notice", value: "", required: true },
    ], { document_id: "doc" }),
  });
  driver.pickerOpen = false;
  driver.insertText = async (text) => { salary = text; };
  driver.committed = "90000";
  const baseCall = driver.call.bind(driver);
  driver.call = async (frame, name, ...args) => {
    if (name === "settle") settleArgs.push(args[0]);
    return baseCall(frame, name, ...args);
  };
  const seen = [];
  const questions = [];
  let agent;
  agent = new Agent({
    tabId: 1, appId: null, driver, files: async () => null, verifiedCommands: true,
    report: async () => {},
    notify: (u) => {
      if (u.status === "waiting" && u.question?.kind === "question") {
        questions.push(u.question.text);
        if (questions.length === 1) queueMicrotask(() => agent.reply("90000"));
        else if (questions.length === 2) queueMicrotask(() => agent.skip());
      }
      if (u.status === "ready") agent.stop();
    },
    step: async (req) => {
      seen.push({ screenshot: req.observation.screenshot, results: req.results, user_reply: req.user_reply, skip_question: req.skip_question, ask_deferred: req.ask_deferred });
      if (seen.length === 1) {
        return { guarded_commands: true, session_id: "s", status: "ask_user", want_screenshot: true, actions: [], question: { kind: "question", ref: "0.1", text: "Salary?" } };
      }
      if (seen.length === 2) {
        return {
          guarded_commands: true, session_id: "s", status: "ask_user", want_screenshot: true,
          actions: [{ type: "type", ref: "0.1", text: "90000", command_id: "c1", observation_id: req.observation.observation_id }],
          question: { kind: "question", ref: "0.2", text: "Notice?" },
        };
      }
      return { guarded_commands: true, session_id: "s", status: "ready_for_review", actions: [] };
    },
  });
  await agent.run();
  assert.equal(seen[0].screenshot, undefined, "turn 0 should not capture a screenshot");
  assert.equal(seen[1].screenshot, undefined, "reply to ask_user should not capture a screenshot");
  assert.equal(seen[1].user_reply, "90000");
  assert.equal(seen[2].screenshot, undefined, "skip to ask_user should not capture a screenshot");
  assert.equal(seen[2].skip_question, true);
  assert.equal(seen[2].results.length, 1, "action result from combined write + ask_user must be preserved");
  assert.equal(seen[2].results[0].ok, true);
  assert.deepEqual(questions, ["Salary?", "Notice?"]);
  // Turn 0 settle (400) + post-write verify settle (100); no idle settles on reply or skip.
  assert.deepEqual(settleArgs, [400, 100]);
});

test("controller defers ask_user without showing it when an earlier action in the same turn fails", async () => {
  const driver = new GuardedDriver({
    top: () => frameObs([
      { ref: "1", role: "textbox", name: "Salary", value: "", required: true },
      { ref: "2", role: "textbox", name: "Notice", value: "", required: true },
    ], { document_id: "doc" }),
  });
  driver.pickerOpen = false;
  driver.committed = "";
  const seen = [];
  const questions = [];
  let agent;
  agent = new Agent({
    tabId: 1, appId: null, driver, files: async () => null, verifiedCommands: true,
    report: async () => {},
    notify: (u) => {
      if (u.status === "waiting" && u.question?.kind === "question") questions.push(u.question.text);
      if (u.status === "ready") agent.stop();
    },
    step: async (req) => {
      seen.push({ ask_deferred: req.ask_deferred, results: req.results, screenshot: req.observation.screenshot });
      if (seen.length === 1) {
        return {
          guarded_commands: true, session_id: "s", status: "ask_user",
          actions: [{ type: "type", ref: "0.1", text: "90000", command_id: "c1", observation_id: req.observation.observation_id }],
          question: { kind: "question", ref: "0.2", text: "Notice?" },
        };
      }
      return { guarded_commands: true, session_id: "s", status: "ready_for_review", actions: [] };
    },
  });
  await agent.run();
  assert.deepEqual(questions, []);
  assert.equal(seen[1].ask_deferred, true);
  assert.equal(seen[1].results[0].ok, false);
  assert.equal(seen[1].screenshot, "SHOT");
});
