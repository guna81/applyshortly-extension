// The form agent's loop in the background service worker: observe the tab, ask the platform
// (POST /api/extension/agent/step) what to do, act, let the page settle, repeat.
//
// The platform decides; this file only carries out vetted actions. It still refuses to click a
// final submit button (page.js clickable()), and it stops whenever the platform says
// ready_for_review: the user reviews the form and submits it themselves.

import { CommandRunner, choiceGroup, isChoiceOption, readinessOf, scanFields } from "./commands.js";

const STEP_DEADLINE_MS = 60000; // one page step (observe, one action) may not take longer than this
const MAX_OBSERVED = 400; // the API's limit on elements per observation
const TEXT_LIMIT = 12000;
const TYPEAHEAD_WAIT_MS = 700;
const KEY_TYPING_LIMIT = 200; // longer text is never a masked input; insertText stays
const DROPDOWN_WAIT_MS = 350;
const OPTION_SCROLL_WAIT_MS = 120;
const MAX_OPTION_PAGES = 80;
const ACTION_PAUSE_MS = 40;
const WAIT_ACTION_MS = 4000; // one "wait": the planner asked for the page to finish loading
const CAPTCHA_HANDOFF = "There's a CAPTCHA on this page. Please solve it yourself.";
// An embedded verification widget must not prevent filling the accessible application.
// Challenge-only pages still need the user's intervention before any work can continue.
export function hasApplicationFields(observation) {
  return observation.elements.some((e) =>
    ["textbox", "textarea", "combobox", "select", "radio", "checkbox", "file"].includes(e.role) &&
    !e.disabled && !["password", "hidden", "search"].includes(e.input_type) &&
    !/captcha|recaptcha|hcaptcha|security code|verification code|i.?m not a robot/i.test(`${e.name ?? ""} ${e.identity ?? ""}`));
}

const LOAD_WAIT_MS = 10_000;
const WAIT_FOR_POLL_MS = 250;
// A state seen this often among the recent ones is a loop (one state, or two alternating, as
// when a pop-up keeps closing and reopening): pause before spending more.
const REPEAT_LIMIT = 3;
const RECENT_STATES = 10;
const CALL_LIMIT = 40;
const LOCAL_CALL_LIMIT = 80;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Ignore transient IDs and screenshot bytes when detecting stalled planning.
export class ProgressGuard {
  states: string[] = [];
  calls: number = 0;
  localCalls: number = 0;
  failures: string[] = [];
  failureDetails: any[] = [];
  failedLastTurn: boolean = false;
  /** Labels of the actions that succeeded in the latest step: when the page still comes back the same, these are what kept repeating. */
  repeated: string[] = [];
  reading: boolean = false;
  localRule: boolean = false;

  constructor() { this.reset(); }
  reset() { this.states = []; this.calls = 0; this.localCalls = 0; this.failures = []; this.failureDetails = []; this.failedLastTurn = false; this.repeated = []; this.reading = false; this.localRule = false; }
  /** The step just taken only looked (a screenshot, review, options): the same page after it is no stall. */
  noteReading(reading) { this.reading = Boolean(reading); }
  /** The step just taken was a local 0-LLM rule step: keep stall checks, but do not burn the LLM call budget. */
  noteLocalRule(local) { this.localRule = Boolean(local); }
  /** Labels of the actions that failed in the latest step ([] when all stuck). A stall with failures is a field the agent cannot fill. */
  /** `details`: for each failed action its label, the text it tried and the error, so a hand-off can say why it failed. */
  noteFailures(labels, details = []) {
    this.failedLastTurn = labels.length > 0;
    if (!labels.length) return;
    this.failures = labels.slice(0, 3);
    this.failureDetails = details.slice(0, 3);
  }
  noteDone(labels) { this.repeated = labels.slice(0, 3); }
  check(observation) {
    if (this.reading) { this.reading = false; this.calls += 1; return this.calls >= CALL_LIMIT ? `The agent reached its ${CALL_LIMIT}-call safety limit.` : null; }
    const state = JSON.stringify({
      url: observation.url, dialog: observation.dialog, text: observation.text,
      errors: observation.errors, blockers: observation.blockers,
      elements: observation.elements.map((e) => [e.role, e.name, e.value, e.checked,
        e.disabled, e.expanded, e.bounds]),
    });
    if (this.states.length && this.states.at(-1) !== state && !this.failedLastTurn) {
      this.failures = [];
      this.failureDetails = [];
    }
    this.failedLastTurn = false;
    this.states.push(state);
    this.states = this.states.slice(-RECENT_STATES);
    const isLocalRule = this.localRule;
    this.localRule = false;
    if (this.calls >= CALL_LIMIT) return `The agent reached its ${CALL_LIMIT}-call safety limit.`;
    if (this.localCalls >= LOCAL_CALL_LIMIT) return `The rule assistant reached its ${LOCAL_CALL_LIMIT}-step safety limit.`;
    if (this.states.filter((previous) => previous === state).length >= REPEAT_LIMIT) {
      return "The page keeps coming back to the same state without progress.";
    }
    if (isLocalRule) this.localCalls += 1;
    else this.calls += 1;
    return null;
  }
}

/** Whether one line only repeats the other (the agent's message and the question it asks are often the same words). */
const echoes = (a, b) => {
  const flat = (x) => String(x ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const [x, y] = [flat(a), flat(b)];
  return Boolean(x) && Boolean(y) && (x === y || y.includes(x) || x.includes(y));
};

/** A platform from before the agent answers its route with FastAPI's bare 404. */
const unsupported = (error) => error?.status === 404 && error.message === "Not Found";

const BUSY_RETRIES = [1000, 2500];
/**
 * One step request. "Already running" (409) is the platform's session lock: it can answer that
 * while it still finishes this very decision. Sent again with the same request_id, the finished
 * decision comes back from its cache instead of the run ending. Other 409s are not retried.
 * Nor is 504: the platform sends it when one model turn ran past its overall deadline, so the
 * provider already had minutes and another try would only make the user wait as long again.
 */
export function transientStepError(error) {
  return error instanceof TypeError || [408, 429, 502, 503].includes(error?.status);
}

export async function stepWithRetry(step, body, waits = BUSY_RETRIES) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await step(body);
    } catch (error: any) {
      const busy = error?.status === 409 && /already running/i.test(String(error?.message ?? ""));
      if ((!busy && !transientStepError(error)) || !body.request_id || attempt >= waits.length) throw error;
      await sleep(waits[attempt]);
    }
  }
}

export const CREDIT_FALLBACK_NOTICE = "You're out of AI credits — continuing with the Rule based form assistant (free, no AI calls).";
export const PROVIDER_FALLBACK_NOTICE = "The AI provider is temporarily unavailable — form engine switched to the Rule based form assistant.";

export function isInsufficientCreditsError(error: unknown): boolean {
  const e = error as { status?: number; code?: string; message?: string } | null | undefined;
  if (e?.status !== 402) return false;
  if (typeof e.code === "string") return e.code === "insufficient_credits";
  return /\bcredits?\b/i.test(String(e.message ?? ""));
}

/** Platform errors in words the panel can show. */
export function explain(error) {
  if (unsupported(error)) {
    return "ApplyShortly doesn't have the form agent yet. Use the assistant chat for now; the agent works once ApplyShortly is updated.";
  }
  if (error?.status === 410) return "This agent session ended. Run the agent again.";
  if (error?.status === 401 || error?.status === 403) return "You're not signed in to ApplyShortly. Open settings and sign in again.";
  return error?.message || String(error);
}

/** Observe every frame and merge into one observation; refs become "frame.local". */
/** Presses Escape only when the field's own list is open: otherwise it closes the dialog. */
async function closePicker(driver, target) {
  const open = await driver.call(target.frame, "pickerOpen", target.local).catch(() => false);
  if (open) await driver.press("Escape").catch(() => {});
}

export async function observeTab(driver, { screenshot = false, annotate = false, extended = false, query = "" } = {}) {
  const frames = await driver.frames();
  const refs = new Map();
  const merged: any = { url: "", title: "", dialog: null, blockers: [], errors: [], text: "", elements: [], more_below: false };
  const rawParts = await Promise.all(frames.map(async (frame, index) => {
    let obs;
    try { obs = await driver.call(frame, "observe", { isTop: frame.isTop, extended, query }); }
    catch { return { index, frame, obs: null, failed: true }; } // a frame that navigated away or forbids scripting
    if (obs && extended && driver.accessible) {
      try {
        const ax = await driver.accessible(frame, obs.elements.map((e) => e.ref), query);
        obs.elements.push(...ax.elements);
        if (ax.incomplete) (obs.coverage ??= []).push("Accessibility snapshot incomplete.");
      } catch { (obs.coverage ??= []).push("Accessibility snapshot unavailable."); }
    }
    return { index, frame, obs, failed: false };
  }));
  const parts = [];
  for (const part of rawParts) {
    if (part.failed) { if (extended) (merged.coverage ??= []).push("A frame could not be inspected."); continue; }
    if (part.obs) parts.push({ index: part.index, frame: part.frame, obs: part.obs });
  }
  const top = parts.find((p) => p.frame.isTop);
  if (top) {
    Object.assign(merged, { url: top.obs.url, title: top.obs.title, dialog: top.obs.dialog, more_below: top.obs.more_below });
  }
  if (extended) {
    Object.assign(merged, { observation_id: crypto.randomUUID(), document_id: top?.obs.document_id,
      step_label: top?.obs.step_label, viewport_width: top?.obs.viewport_width || 0,
      viewport_height: top?.obs.viewport_height || 0 });
  }
  if (extended && driver.applicationTabs) merged.tabs = await driver.applicationTabs();
  if (extended && driver.diagnostics) merged.diagnostics = driver.diagnostics();
  const texts = [];
  for (const { index, frame, obs } of parts) {
    // With a modal open in the tab, the rest of the page is behind it; iframes inside it count.
    if (merged.dialog && !frame.isTop && !(await driver.inDialog(frame, frames).catch(() => false))) continue;
    if (extended) (merged.coverage ??= []).push(...(obs.coverage ?? []));
    for (const b of obs.blockers) if (!merged.blockers.includes(b)) merged.blockers.push(b);
    merged.errors.push(...obs.errors);
    if (obs.text) texts.push(obs.text);
    if (!merged.url) merged.url = obs.url;
    const frameOffset = extended && obs.elements.some((e) => e.bounds) ? await driver.offset(frame, frames) : null;
    for (const el of obs.elements) {
      if (merged.elements.length >= MAX_OBSERVED) break;
      const ref = `${index}.${el.ref}`;
      refs.set(ref, { frame, local: el.ref, role: el.role, name: el.name, popup: Boolean(el.popup), inputType: el.input_type, documentId: obs.document_id, value: el.value, href: el.href, inViewport: el.in_viewport, viewportHeight: obs.viewport_height, viewportWidth: obs.viewport_width });
      if (frameOffset && el.bounds) {
        el.bounds = [el.bounds[0] + frameOffset.x, el.bounds[1] + frameOffset.y, el.bounds[2], el.bounds[3]];
      }
      merged.elements.push({ ...el, ...(extended ? { frame: String(index) } : {}), ref });
    }
  }
  if (extended && parts.reduce((n, p) => n + p.obs.elements.length, 0) > MAX_OBSERVED) (merged.coverage ??= []).push("Interactive element transport limit reached.");
  if (extended && texts.join(" | ").length > TEXT_LIMIT) (merged.coverage ??= []).push("Page text truncated.");
  merged.errors = merged.errors.slice(0, 20);
  merged.text = texts.join(" | ").slice(0, TEXT_LIMIT);
  if (screenshot) {
    // Nothing on the page changes for a screenshot: the panel stays where it is (the model is
    // told it is ApplyShortly's own), and ref labels are drawn into the image, not the page.
    // Only a driver without an image canvas falls back to labels on the page.
    const inImage = annotate && extended && driver.canDrawLabels;
    const onPage = annotate && !inImage;
    try {
      if (onPage) {
        for (const frame of frames) {
          const items = [...refs].filter(([, target]) => target.frame === frame)
            .map(([ref, target]) => ({ ref, local: target.local }));
          await driver.call(frame, "screenshotRefs", items);
        }
      }
      const labels = inImage ? merged.elements.filter((e) => e.bounds && e.in_viewport !== false).map((e) => ({ ref: e.ref, bounds: e.bounds })) : [];
      merged.screenshot = await driver.screenshot(labels);
      if (extended && driver.shotScale) merged.screenshot_scale = Math.min(4, Math.max(0.05, driver.shotScale));
    } catch { /* the planner works without it */ }
    finally {
      if (onPage) for (const frame of frames) await driver.call(frame, "clearScreenshotRefs").catch(() => {});
    }
  }
  return { observation: merged, refs, frames };
}

async function clickRef(driver, target, frames) {
  const refusal = await driver.call(target.frame, "clickable", target.local);
  if (refusal) throw new Error(refusal);
  // scrollIntoView can animate under the site's CSS. Clicking the first returned position can
  // miss a distant control; use fresh geometry only after two consecutive reads agree.
  let box = await driver.call(target.frame, "box", target.local);
  const movedIntoView = target.inViewport === false || (box && ((target.viewportHeight && (box.y < 0 || box.y > target.viewportHeight)) || (target.viewportWidth && (box.x < 0 || box.x > target.viewportWidth))));
  let settled = !movedIntoView;
  if (movedIntoView) {
    let previous = box;
    await sleep(100); // allow CSS scrolling to start before comparing two identical initial boxes
    box = await waitForResult(() => driver.call(target.frame, "box", target.local), (next) => {
      const inView = next && (!target.viewportHeight || (next.y >= 0 && next.y <= target.viewportHeight)) && (!target.viewportWidth || (next.x >= 0 && next.x <= target.viewportWidth));
      settled = Boolean(inView && previous && ['x', 'y', 'width', 'height'].every((key) => Math.abs(next[key] - previous[key]) < 0.5));
      previous = next;
      return !next || settled;
    }, 1500);
  }
  if (!box) throw new Error("That element is gone from the page.");
  if (!box.width && !box.height) throw new Error("That element isn't visible.");
  if (!settled) throw new Error("That element is still moving; inspect the page again before clicking.");
  if (target.selectionOption && !(await driver.call(target.frame, 'hitTest', box.x, box.y, target.local))) throw new Error('The option is obscured or changed; inspect the dropdown again.');
  const offset = await driver.offset(target.frame, frames);
  await driver.click(box.x + offset.x, box.y + offset.y);
}

/**
 * Click a dropdown option. When its point lands on another control (hit test), the page script activates the option element itself
 * (`activateOption`: only for an observed option, never a submit control); if it declines, the original refusal stands.
 */
async function clickOption(driver, target, frames) {
  try {
    await clickRef(driver, target, frames);
    return false;
  } catch (error: any) {
    if (!/obscured or changed/.test(String(error?.message))) throw error;
    const done = await driver.call(target.frame, "activateOption", target.local);
    if (!done?.ok) throw error;
    return true;
  }
}

async function waitForResult(probe, ready, timeout = 2500) {
  const deadline = Date.now() + timeout;
  let result;
  do {
    result = await probe();
    if (ready(result)) return result;
    await sleep(100);
  } while (Date.now() < deadline);
  return result;
}

async function typeInto(driver, target, frames, text, adaptive = false, modelDriven = false) {
  await clickRef(driver, target, frames);
  const focus = await driver.call(target.frame, "focusForTyping", target.local);
  if (!focus?.ok) throw new Error(focus?.detail ?? "Couldn't focus that field.");
  if (focus.mode === "direct") {
    const set = await driver.call(target.frame, "setDirect", target.local, text);
    if (!set.ok) throw new Error(set.detail);
  } else {
    await driver.call(target.frame, "noteShown", true, modelDriven ? target.local : null);
    const isPopup = Boolean(target.popup || target.role === "combobox" || focus.popup);
    if (isPopup && text && text.length <= KEY_TYPING_LIMIT && driver.typeKeys) {
      // Async typeaheads (e.g. Google Places) often listen to keydown/keyup rather than Input.insertText.
      await driver.typeKeys(text);
    } else {
      await driver.insertText(text);
    }
    if (!isPopup && text && text.length <= KEY_TYPING_LIMIT && driver.typeKeys) {
      const now = await driver.call(target.frame, "state", target.local);
      if (typeof now?.value === "string" && !(await driver.call(target.frame, "holdsTyped", now.value, text))) {
        // A masked input dropped the inserted string: clear it and type key by key instead.
        await driver.call(target.frame, "focusForTyping", target.local);
        await driver.press("Backspace");
        await driver.typeKeys(text);
      }
    }
    if (modelDriven) {
      // Leave an open picker visible for the next model turn. For popup/combobox inputs
      // (e.g. Google Places autocomplete), wait briefly for async suggestions before blurring.
      const isOpen = () => driver.call(target.frame, "pickerOpen", target.local, true, true);
      if (await isOpen()) return "picker_open";
      if (isPopup) {
        const opened = Boolean(await waitForResult(isOpen, Boolean, 1500));
        // Suggestions can arrive on the next observation. Blurring can discard the search.
        return opened ? "picker_open" : "search_pending";
      }
    } else {
      // A "Search…" box that is really a pick-one typeahead: the page drops text that was never
      // picked from its list, and dependent fields (State after Country) unlock only on a pick.
      // Only wait/poll for async suggestions on popup/combobox inputs; plain textboxes check once
      // immediately so every First Name / Email / Phone field does not burn 1.5 s polling the DOM.
      let pick = null;
      if (isPopup) {
        if (!adaptive) await sleep(TYPEAHEAD_WAIT_MS);
        pick = adaptive
          ? await waitForResult(() => driver.call(target.frame, "typedSuggestion", target.local, text, true, true), (r) => r?.ok, 1500)
          : await driver.call(target.frame, "typedSuggestion", target.local, text, true, true);
      } else {
        pick = await driver.call(target.frame, "typedSuggestion", target.local, text, true, true);
      }
      if (pick?.ok) {
        await clickOption(driver, { ...target, local: pick.ref, selectionOption: true }, frames);
        return;
      }
    }
  }
  await driver.call(target.frame, "blur", target.local);
}

/** Native selects directly; custom dropdowns and typeaheads by opening, typing and picking. */
async function choose(driver, target, frames, answer, adaptive = false, modelDriven = false, fastFail = false) {
  const ruleMatch = !modelDriven;
  const keepSearch = modelDriven && target.popup && target.role === "textbox";
  const native = await driver.call(target.frame, "selectNative", target.local, answer, ruleMatch);
  if (native?.native) {
    if (!native.ok) throw new Error(native.detail);
    return { matched: native.value, committed: native.value, verified: true };
  }
  await driver.call(target.frame, "noteShown", true, modelDriven ? target.local : null);
  await clickRef(driver, target, frames);
  if (!adaptive) await sleep(DROPDOWN_WAIT_MS);
  let match = adaptive
    ? await waitForResult(() => driver.call(target.frame, "matchOption", target.local, answer, true, ruleMatch), (r) => r?.ok || r?.options?.length, target.popup && target.role === "textbox" ? DROPDOWN_WAIT_MS : 2500)
    : await driver.call(target.frame, "matchOption", target.local, answer, true, ruleMatch);
  let didType = false;
  if (!match.ok && !(keepSearch && match.options?.length)) {
    // A typeahead: type the answer and wait for suggestions.
    const focus = await driver.call(target.frame, "focusForTyping", target.local);
    // A dial code ("+91") is not part of any country's name: typed into the search box it would
    // filter every country away (or leave an unfiltered list whose first entry is a different country).
    const dialCode = !modelDriven && /^\+\d{1,4}$/.test(String(answer).trim());
    if (focus?.ok && focus.mode === "keys" && !dialCode) {
      const typed = String(answer ?? "");
      if (typed && typed.length <= KEY_TYPING_LIMIT && driver.typeKeys) await driver.typeKeys(typed);
      else await driver.insertText(typed);
      didType = Boolean(typed);
      if (!adaptive) await sleep(TYPEAHEAD_WAIT_MS);
      match = adaptive
        ? await waitForResult(() => driver.call(target.frame, "matchOption", target.local, answer, true, ruleMatch), (r) => r?.ok || (modelDriven && r?.options?.length))
        : await driver.call(target.frame, "matchOption", target.local, answer, true, ruleMatch);
    }
  }
  if (!match.ok && !match.options?.length && didType && modelDriven) {
    // A role-less list narrowed to its single match: one new item is no list, but it counts when it is exactly the answer.
    const only = await waitForResult(() => driver.call(target.frame, "typedSuggestion", target.local, answer, true, false), (r) => r?.ok, 1500);
    if (only?.ok) match = only;
  }
  if (!match.ok && !match.options?.length) {
    // The first try often races the menu opening: make sure it is open, then wait for options.
    if (!(await driver.call(target.frame, "pickerOpen", target.local).catch(() => false))) await clickRef(driver, target, frames);
    match = await waitForResult(() => driver.call(target.frame, "matchOption", target.local, answer, true, ruleMatch), (r) => r?.ok || r?.options?.length, 3000);
  }
  if (!match.ok && (await driver.call(target.frame, "scrollOptions", target.local, true))) {
    // A virtualized list renders only the options in view: page through it.
    for (let i = 0; i < MAX_OPTION_PAGES; i++) {
      await sleep(OPTION_SCROLL_WAIT_MS);
      match = await driver.call(target.frame, "matchOption", target.local, answer, true, ruleMatch);
      if (match.ok || !(await driver.call(target.frame, "scrollOptions", target.local, false))) break;
    }
  }
  if (!match.ok) {
    // Role-less typeaheads (older react-select): the filtered list's first entry is highlighted,
    // so ArrowDown + Enter commits it; keep it only if the widget then shows the answer.
    // In Auto mode's fast rule pass (fastFail), never press Enter blindly — leave unmatched comboboxes for Agent.
    const keyed = (modelDriven || fastFail) ? { committed: "", verified: false, undone: true } : await commitByKeys(driver, target, answer);
    if (keyed.verified) return { matched: answer, ...keyed };
    // Keep the search and its choices visible so the model can select the site's exact label.
    if (!keepSearch) {
      await closePicker(driver, target);
      if (didType && keyed.undone !== false) {
        const refocused = await driver.call(target.frame, "focusForTyping", target.local).catch(() => null);
        if (refocused?.ok && refocused.mode === "keys") await driver.press("Backspace").catch(() => {});
        await driver.call(target.frame, "blur", target.local).catch(() => {});
      }
    }
    const shown = match.options?.length ? ` Options shown: ${match.options.join(", ")}` : " No options appeared.";
    const left = keyed.undone === false && keyed.committed ? ` The field now shows "${keyed.committed}": fix it by hand.` : "";
    throw new Error(`No option matches "${answer}".${shown}${left}`.slice(0, 290));
  }
  const before = modelDriven ? await driver.call(target.frame, "committedValue", target.local, false).catch(() => null) : null;
  const viaScript = await clickOption(driver, { ...target, local: match.ref, selectionOption: true }, frames);
  const readback = await readCommitted(driver, target, [match.text, answer], false, modelDriven, before);
  // Some widgets (a phone's country list) stay open after a pick, and an open list of 200+ options
  // would fill every later page read: close it now that the choice is made.
  await closePicker(driver, target);
  return { matched: match.text, ...readback, ...(viaScript ? { via: "activateOption" } : {}) };
}

/** Reads the widget's value after a pick, giving React a moment to re-render. */
async function readCommitted(driver, target, wanted, widgetOnly = false, exact = false, before = null) {
  let committed = null;
  let verified = false;
  let changed = false;
  const delays = [100, 200, 250];
  for (let i = 0; i <= delays.length; i++) {
    committed = await driver.call(target.frame, "committedValue", target.local, widgetOnly).catch(() => null);
    verified = exact ? wanted.includes(committed) : Boolean(await driver.call(target.frame, "showsChoice", committed, ...wanted));
    if (verified) break;
    // In model-driven mode, a widget may reformat a chosen option (e.g. "United States +1" -> "+1").
    // If the displayed value actually changed to a non-empty string, report it neutrally and let the model judge.
    if (exact && Boolean(String(committed ?? "").trim()) && String(committed) !== String(before ?? "")) {
      changed = true;
      break;
    }
    if (i < delays.length) await sleep(delays[i]);
  }
  return { committed: committed ?? "", verified, ...(changed ? { changed: true } : {}) };
}

async function commitByKeys(driver, target, answer) {
  // ArrowDown + Enter takes the first entry of whatever list is open. The page decides whether that
  // entry is the answer (the typed search text has narrowed the list to it); nothing is pressed
  // otherwise. The page script is shared with the platform's server driver.
  const start = await driver.call(target.frame, "keyCommitStart", target.local, answer).catch(() => null);
  if (!start?.ok) return { committed: "", verified: false };
  try {
    // Enter on a plain input, or a combobox whose list closed, submits the form: check again right
    // before Enter, after ArrowDown, that the list is still open.
    if (!(await driver.call(target.frame, "prepareKey", target.local, "ArrowDown"))) return { committed: "", verified: false };
    await driver.press("ArrowDown");
    if (!(await driver.call(target.frame, "prepareKey", target.local, "Enter"))) return { committed: "", verified: false };
    await driver.press("Enter");
  } catch {
    return { committed: "", verified: false };
  }
  // Strict: the typed search text sitting in the input must not count as a pick.
  let check = null;
  for (let i = 0; i < 4; i++) {
    await sleep(i === 0 ? 150 : 250);
    check = await driver.call(target.frame, "keyCommitCheck", target.local, answer, start.before).catch(() => null);
    if (check?.verified) break;
  }
  if (check?.verified) return { committed: check.committed, verified: true };
  if (check?.wrong) {
    // A wrong entry took the Enter: take it back (Backspace clears a single-value widget), and
    // say so rather than leave an answer nobody chose.
    await driver.press("Backspace").catch(() => {});
    const now = await driver.call(target.frame, "keyCommitCheck", target.local, answer, start.before).catch(() => null);
    return { committed: now?.committed ?? "", verified: false, undone: now?.undone ?? false };
  }
  return { committed: check?.committed ?? "", verified: false };
}

/**
 * The answers a question about a choice offers, so the panel can show them as buttons: a radio
 * group's options, a dropdown's listed options, or (a list that loads when opened) what shows
 * after opening it for a moment. [] for free-text questions or when nothing could be read.
 * The platform names the field by its ref; radio groups as "g<n>:<ref of one option>".
 */
/**
 * The observation with each search-style picker (a textbox the page marks `popup`, as Greenhouse's
 * dropdowns are) as the dropdown it is, so reading its choices opens it instead of treating it as
 * free text. Shared by the commands (options, fill_form) and the questions put to the candidate.
 */
export function comboView(observation) {
  return { ...observation, elements: observation.elements.map((e) => (e.popup && e.role === "textbox" ? { ...e, role: "combobox" } : e)) };
}

/** The role of the field a question is about (checkbox, file, textbox…), or null when it names none. */
export function questionRole(observation, question) {
  const ref = String(question?.ref ?? "").replace(/^g\d+:/, "");
  return (ref && observation.elements.find((e) => e.ref === ref)?.role) || null;
}

export async function questionChoices(driver, refs, frames, observation, question) {
  const ref = String(question?.ref ?? "").replace(/^g\d+:/, "");
  const el = ref && observation.elements.find((e) => e.ref === ref);
  if (!el) return [];
  if (el.role === "radio" || (el.role === "checkbox" && el.group)) {
    return observation.elements.filter((e) => e.role === el.role && e.group === el.group).map((e) => e.name).filter(Boolean);
  }
  // Buttons, a switch or pills that share one question (Yes / No) are that question's choices too.
  if (isChoiceOption(el) && el.role !== "radio" && el.group) return choiceGroup(observation.elements, el).map((e) => e.name).filter(Boolean);
  if (el.role === "checkbox" && !el.group && el.section) {
    // Boxes the page lists under one question without grouping them (Greenhouse's salary ranges)
    // are that question's choices; the platform folds them the same way.
    const same = observation.elements.filter((e) => e.role === "checkbox" && !e.group && e.section === el.section);
    if (same.length >= 2 && /\?|\b(?:select|choose|pick)\b|all that apply/i.test(el.section)) return same.map((e) => e.name).filter(Boolean);
  }
  if (el.options?.length) return el.options;
  const target = refs.get(ref);
  if (!target) return [];
  // If the control is already expanded in the observation (e.g. a custom dropdown the agent just
  // opened), read its visible options before clicking so we do not toggle it closed or poison noteShown.
  if (el.expanded === true) {
    try {
      const already = (await driver.call(target.frame, "shownChoices", target.local)) ?? [];
      if (already.length) {
        await executing(driver, [target.frame], () => closePicker(driver, target));
        return already;
      }
    } catch { /* fall through to opening below */ }
  }
  if (el.role !== "combobox") return [];
  try {
    // These clicks and keys are the agent's. Outside this window the page would record them as the user's own
    // edit, and a field left blank by the cleared search could then be neither asked about nor filled.
    return await executing(driver, [target.frame], async () => {
      try {
        await driver.call(target.frame, "noteShown");
        await clickRef(driver, target, frames);
        // An unsuccessful search can hide every option. Clear only the input's uncommitted
        // filter, never its selected chip/value or a search the user is editing.
        const query = await driver.call(target.frame, 'typedText', target.local).catch(() => '');
        const state = await driver.call(target.frame, 'freshState', target.local).catch(() => null);
        if (String(query ?? '').trim() && state?.user_edited !== true) {
          const focus = await driver.call(target.frame, 'focusForTyping', target.local);
          if (focus?.ok && focus.mode === 'keys') await driver.press('Backspace');
        }
        await sleep(DROPDOWN_WAIT_MS);
        return (await driver.call(target.frame, "shownChoices", target.local)) ?? [];
      } finally {
        await closePicker(driver, target);
      }
    });
  } catch {
    return [];
  }
}

/** Carries out one vetted action; returns the result the platform sees next step. */
export async function execute(driver, refs, frames, action, files, modelDriven = false, fastFail = false) {
  const target = action.ref ? refs.get(action.ref) : null;
  if (action.ref && !target) throw new Error("That element is no longer on the page.");
  switch (action.type) {
    case "switch_tab":
      if (!driver.switchTab) throw new Error("Application tab switching is unavailable.");
      await driver.switchTab(action.tab_id);
      return null;
    case "click":
      if (action.command_id) {
        const refusal = await driver.call(target.frame, "clickable", target.local);
        if (refusal) throw new Error(refusal);
      }
      if (action.x != null && action.y != null) {
        const offset = await driver.offset(target.frame, frames);
        if (!(await driver.call(target.frame, "hitTest", action.x - offset.x, action.y - offset.y, target.local))) throw new Error("Screenshot point changed or is obscured; reobserve.");
        await driver.click(action.x, action.y);
        return null;
      }
      if (action.command_id) {
        const box = await driver.call(target.frame, "box", target.local);
        if (!box || !(await driver.call(target.frame, "hitTest", box.x, box.y, target.local))) throw new Error("Control is obscured or changed; inspect again.");
      }
      await clickRef(driver, target, frames);
      return null;
    case "type": {
      const text = action.text ?? "";
      // A box with a maxlength silently cuts a longer answer: say so instead of typing half of it.
      const limit = await driver.call(target.frame, "textLimit", target.local).catch(() => 0);
      if (limit > 0 && String(text).length > limit) throw new Error(`This field accepts at most ${limit} characters and the answer has ${String(text).length}. Shorten it to fit.`);
      const before = action.command_id && modelDriven
        ? await driver.call(target.frame, "committedValue", target.local).catch(() => null) : null;
      const committed = await typeInto(driver, target, frames, text, Boolean(action.command_id), modelDriven);
      if (committed === "picker_open") return { matched: text, verified: false, picker_open: true };
      if (committed === "search_pending") return { matched: text, verified: false, search_pending: true };
      if (!action.command_id || target.inputType === "password" || !text) return null;
      const state = await driver.call(target.frame, "state", target.local).catch(() => null);
      if (state?.invalid) return { matched: text, verified: false, error: state.error || "The site rejects this value." };
      const shown = await driver.call(target.frame, "committedValue", target.local).catch(() => null);
      if (shown == null) return null;
      const exact = String(shown) === String(text);
      const formatted = !modelDriven && !exact && Boolean(String(shown).trim())
        && Boolean(await driver.call(target.frame, "holdsTyped", shown, text).catch(() => false));
      const verified = modelDriven ? exact : (exact || formatted);
      const changed = modelDriven && !exact && Boolean(String(shown).trim()) && String(shown) !== String(before ?? "");
      return { matched: text, committed: shown, verified, ...(changed ? { changed: true } : {}) };
    }

    case "select": {
      const first = await choose(driver, target, frames, action.text ?? "", Boolean(action.command_id), modelDriven, fastFail);
      if (first.verified || modelDriven || fastFail) return first;
      // The first pick often lands late or races the menu opening: look once more, then try once
      // more. Choosing the same option again is harmless if the first had already taken.
      try {
        const second = await choose(driver, target, frames, action.text ?? "", Boolean(action.command_id), modelDriven, fastFail);
        return second.verified || !first.committed ? second : first;
      } catch { return first; }
    }
    case "check": {
      const want = Boolean(action.checked);
      const read = async () => Boolean((await driver.call(target.frame, "state", target.local).catch(() => null))?.checked);
      if ((await read()) === want) return { checked: want, committed: String(want), verified: true };
      await clickRef(driver, target, frames);
      let got = false;
      for (let i = 0; i < 3 && (got = await read()) !== want; i++) await sleep(150);
      if (got !== want) {
        // The pointer click landed on something else (a custom checkbox drawn over the input):
        // activate the input itself, once, and read again.
        if (await driver.call(target.frame, "activate", target.local).catch(() => false)) {
          await sleep(150);
          got = await read();
        }
      }
      return { checked: got, committed: String(got), verified: got === want };
    }
    case "upload": {
      const file = await files(action.file);
      if (!file) throw new Error(action.file === "cover_letter" ? "No cover letter to attach." : "No résumé uploaded in ApplyShortly.");
      const res = await driver.call(target.frame, "attach", target.local, file.base64, file.name, file.type);
      if (!res?.ok) throw new Error(res?.detail ?? "The upload didn't take the file.");
      return res.value;
    }
    case "press":
      if (action.command_id && (!target || !(await driver.call(target.frame, "prepareKey", target.local, action.key)))) throw new Error("Key target is unsafe or unfocused.");
      if (target) await driver.call(target.frame, "box", target.local);
      await driver.press(action.key);
      return null;
    case "scroll":
      if (target && action.command_id) await driver.call(target.frame, "scrollControl", target.local, action.direction ?? "down");
      else if (target) await driver.call(target.frame, "box", target.local);
      else await driver.call(frames.find((f) => f.isTop) ?? frames[0], "scrollPage", action.direction ?? "down");
      return null;
    case "wait":
      await sleep(Math.min(action.ms ?? WAIT_ACTION_MS, 5000));
      return null;
    case "hover": {
      const box = await driver.call(target.frame, "box", target.local);
      if (!box || (!box.width && !box.height)) throw new Error("That element isn't visible.");
      const offset = await driver.offset(target.frame, frames);
      await driver.hover(box.x + offset.x, box.y + offset.y);
      return null;
    }
    case "drag": {
      const drop = refs.get(action.to_ref);
      if (!drop) throw new Error("The drop target is no longer on the page.");
      const from = await driver.call(target.frame, "box", target.local);
      const to = await driver.call(drop.frame, "box", drop.local);
      if (!from || !to) throw new Error("That element is gone from the page.");
      const a = await driver.offset(target.frame, frames);
      const b = await driver.offset(drop.frame, frames);
      await driver.drag({ x: from.x + a.x, y: from.y + a.y }, { x: to.x + b.x, y: to.y + b.y });
      return null;
    }
    case "wait_for": {
      const deadline = Date.now() + Math.min(action.ms ?? 5000, 10_000);
      do {
        for (const frame of frames) {
          if (await driver.call(frame, "hasText", action.text ?? "").catch(() => false)) return null;
        }
        await sleep(WAIT_FOR_POLL_MS);
      } while (Date.now() < deadline);
      throw new Error(`"${String(action.text ?? "").slice(0, 80)}" did not appear.`);
    }
    default:
      throw new Error(`Unknown action ${action.type}`);
  }
}

/** Waits for navigation to finish and the DOM to go quiet in the top frame. */
/** A page step (observing, one action) that never returns is a failure with a message, not a silent stall of the whole run. */
export function withDeadline(promise, ms, label) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms / 1000} s ${label}.`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export async function settle(driver, quietMs = 400) {
  const deadline = Date.now() + LOAD_WAIT_MS;
  while (Date.now() < deadline && !driver.dialog) {
    try {
      const frames = await driver.frames();
      const top = frames.find((f) => f.isTop);
      if (top && (await driver.call(top, "settle", quietMs, 4000)) === "complete") return;
    } catch { /* mid-navigation: try again */ }
    await sleep(250);
  }
}

/** Guarded page actions run with the page told to let the agent's clicks through the panel. */
export async function executing(driver, frames, run) {
  for (const frame of frames) await driver.call(frame, "executionState", true);
  try { return await run(); } finally {
    for (const frame of frames) await driver.call(frame, "executionState", false).catch(() => {});
  }
}

/** A command's outcome as the platform accepts it: small, plain JSON. */
function boundedResult(result) {
  const text = JSON.stringify(result);
  return text.length <= 8000 ? result : { truncated: true, ok: result.ok, type: result.type, committed: result.committed, verified: result.verified };
}

/**
 * One agent run in one tab. Control methods come from the panel: reply(text), skip(),
 * resume() after a CAPTCHA/sign-in or a click the user had to make, pause(), stop().
 */
export class Agent {
  trustedOrigins: Set<string>;
  planner: string;
  silenceMs: number;
  verifiedCommands: boolean;
  runPromise: Promise<void> | null;
  messages: string[];
  progressGuard: ProgressGuard;
  executedCommands: Set<string>;
  tabId: number;
  appId: string | null;
  driver: any;
  step: any;
  fallbackStep: (() => any) | null;
  files: any;
  notify: any;
  report: any;
  status: string;
  stopped: boolean;
  paused: boolean;
  controlRevision: number;
  waiting: ((input: any) => void) | null;
  log: string[];
  last: any;
  recoveries: any[];
  fillingNotice: any;
  runner: any;
  progress: any = {};
  url: string = "";
  reviewResult: any = null;

  constructor({ tabId, appId, driver, step, fallbackStep = null, files, notify, report, startUrl = null, verifiedCommands = false }: any) {
    this.trustedOrigins = new Set(startUrl ? [new URL(startUrl).origin] : []);
    this.planner = "platform";
    this.silenceMs = 20000; // a planning call that takes longer than this is reported to the user every interval, so the chat never goes silent
    // The platform understands fill_form / options / review and the per-action `result` (committed, verified).
    this.verifiedCommands = verifiedCommands;
    /** @type {Promise<void> | null} */
    this.runPromise = null;
    this.messages = [];
    this.progressGuard = new ProgressGuard();
    this.executedCommands = new Set();
    this.tabId = tabId;
    this.appId = appId;
    this.driver = driver;
    this.step = step;
    this.fallbackStep = fallbackStep;
    this.files = files;
    this.notify = notify;
    this.report = report;
    this.status = "starting";
    this.stopped = false;
    this.paused = false;
    this.controlRevision = 0;
    this.waiting = null; // resolves with the user's input while status is ask_user / paused
    this.log = [];
    this.last = null;
    this.recoveries = [];
    this.fillingNotice = null;
    driver.onDetached = () => this.stop("You closed the debugging bar, so the agent stopped.", "debugger_detached");
    // The same guarded, verified commands a host assistant gets; this controller never submits.
    this.runner = new CommandRunner({ driver, policy: {
      blockers: false, // blocker handoffs are handled by this loop and the platform policy
      allowHref: (href, origin) => { if (/^https?:/.test(href)) this.trustedOrigins.add(origin); return true; },
      isPaused: () => this.paused,
      modelDriven: () => this.last?.agent_engine === "ai_led",
      files: (kind) => this.files(kind),
      around: (frames, run) => executing(this.driver, frames, run),
    } });
  }

  /** What recovered by itself, for the debug channel (the test harness counts these per run). */
  recovered(kind, detail = "") { this.recoveries.push({ kind, detail: String(detail).slice(0, 70) }); }

  emit(extra = {}) {
    const message = { type: "agentUpdate", guarded_commands: true, status: this.status, filling_notice: this.fillingNotice, log: this.log.slice(-40), appId: this.appId, ...this.progress, ...this.last, ...(this.last?.debug ? { recoveries: this.recoveries.slice(-40) } : {}), ...extra };
    void this.notify(message);
  }

  say(line) {
    if (line) this.log.push(line);
  }

  waitForUser(): Promise<{ kind: string; text?: string }> {
    if (this.stopped) return Promise.resolve({ kind: "stop" });
    if (this.messages.length) return Promise.resolve({ kind: "message" });
    return new Promise((resolve) => { this.waiting = resolve; });
  }

  input(kind: string, text?: string) {
    const resolve = this.waiting;
    this.waiting = null;
    resolve?.({ kind, text });
  }

  message(text) {
    this.progressGuard.reset();
    this.messages.push(text);
    this.controlRevision += 1;
    this.paused = false;
    this.status = "running";
    this.emit();
    this.input("message", text);
  }

  reply(text) { this.progressGuard.reset(); this.input("reply", text); }
  skip() { this.progressGuard.reset(); this.input("skip"); }
  resume() { this.progressGuard.reset(); this.paused = false; this.status = "running"; this.emit(); this.input("resume"); }
  pause() { this.controlRevision += 1; this.paused = true; this.status = "paused"; this.emit(); }

  /**
   * Ends the run. `code` says why, for the platform's troubleshooting records (a FailureCode:
   * "cancelled" for the user's Stop, "tab_closed", "page_reloaded", ...); null reports nothing.
   * A run that already reached an outcome (ready, submitted, failed) is not reported again.
   */
  stop(reason = "Stopped. The form is yours to finish.", code: string | null = "cancelled") {
    if (this.stopped) return;
    const ended = ["ready", "submitted", "failed"].includes(this.status);
    // The agent had handed the form back (it could not continue): that, not the stop, is the cause.
    const gaveUp = this.last?.question?.reason === "agent_gave_up";
    if (code && !ended) {
      void Promise.resolve(this.report?.("stopped", { failure_code: gaveUp ? "agent_gave_up" : code, message: reason }, this.url)).catch(() => {});
    }
    this.stopped = true;
    this.status = "stopped";
    this.say(reason);
    this.input("stop");
    this.emit({ message: reason });
  }

  /**
   * A JavaScript dialog froze the page. It is the user's to answer (never accepted here, a
   * "Leave site?" one least of all); the run carries on by itself once it closes, with no AI call.
   * False when the user stopped the agent instead.
   */
  async dialogHandoff() {
    const dialog = this.driver.dialog;
    const text = `The page opened a browser dialog${dialog?.message ? `: "${String(dialog.message).slice(0, 200)}"` : ""}. Answer it yourself; I'll carry on when it closes.`;
    this.say(text);
    this.last = { ...this.last, question: { kind: "blocker", text } };
    this.status = "waiting";
    this.emit();
    const input = await Promise.race([this.driver.dialogClosed().then(() => ({ kind: "closed" })), this.waitForUser()]);
    this.waiting = null;
    if (input.kind === "stop" || this.stopped) return false;
    this.status = "running";
    this.last = { ...this.last, question: null };
    return true;
  }

  async planningStep(body) {
    // The platform caches a request by its id, so a retry cannot repeat a decision. A custom provider has no such cache, but its
    // failed call changed nothing on the page, so the same request is simply sent again after the user presses Resume.
    const local = this.planner !== "platform";
    const call = () => (local ? this.step(body) : stepWithRetry(this.step, body));
    const attempt = async () => {
      const started = Date.now();
      const timer = setInterval(() => {
        this.say(`Still waiting for the AI provider (${Math.round((Date.now() - started) / 1000)}s). It may be slow or retrying.`);
        this.emit({ message: this.log.at(-1) });
      }, this.silenceMs);
      try { return await call(); } finally { clearInterval(timer); }
    };
    for (let pauses = 0; ; pauses++) {
      try { return await attempt(); }
      catch (error) {
        // The platform's per-run budget is spent: retrying cannot help and the provider is not at fault.
        if (/\brun limit\b/i.test(String(explain(error)))) throw Object.assign(new Error("The form agent reached its limit for this application, so it stopped. Finish the remaining fields on the page."), { failure_code: "agent_budget" });
        if (!transientStepError(error) || (!local && !body.request_id) || this.stopped || pauses >= 3 || (this.planner === "platform" && this.fallbackStep)) throw error;
        this.pause();
        const detail = String(explain(error)).slice(0, 200);
        const alreadyGeneric = /^the ai provider is (?:temporarily )?unavailable\b/i.test(detail);
        this.say(alreadyGeneric
          ? "The AI provider is temporarily unavailable. Resume to retry the same request without repeating page actions."
          : `The AI provider is temporarily unavailable (${detail}). Resume to retry the same request without repeating page actions.`);
        this.emit({ message: this.log.at(-1) });
        while (this.paused && !this.stopped) await this.waitForUser();
        if (this.stopped) return null;
      }
    }
  }

  async run() {
    let sessionId = null;
    let results = [];
    let extra: any = {};
    let wantScreenshot = false;
    let annotateScreenshot = false;
    const stuckLooked = new Set(); // stuck fields already given the one extra look
    let focusQuery = "";
    let observationFailures = 0;
    let recoveries = 0;
    let captchaClearedFor = ""; // the document whose CAPTCHA the user cleared; another page or a new challenge starts over
    let settleQuietMs = 400;
    try {
      await this.driver.attach();
      this.status = "running";
      this.emit();
      while (!this.stopped) {
        if (this.paused) {
          const input = await this.waitForUser();
          if (input.kind === "stop") break;
        }
        if (settleQuietMs > 0) await settle(this.driver, settleQuietMs);
        settleQuietMs = 400;
        let observed = null;
        if (!this.driver.dialog) {
          try {
            observed = await withDeadline(observeTab(this.driver, {
              screenshot: wantScreenshot, annotate: annotateScreenshot, extended: true, query: focusQuery,
            }), STEP_DEADLINE_MS, "reading the page");
          } catch (error) {
            if (!(error instanceof Error && error.name === "DialogOpenError")) {
              // Navigation can destroy an execution context mid-observation. No plan exists yet.
              if (++observationFailures > 2) throw error;
              this.runner.reset();
              await sleep(500);
              continue;
            }
          }
        }
        if (this.driver.dialog || !observed) {
          if (!(await this.dialogHandoff())) break;
          wantScreenshot = true;
          continue;
        }
        observationFailures = 0;
        const { observation, refs, frames } = observed;
        if (this.stopped) break;
        if (this.paused) continue;
        this.url = observation.url;

        const origin = new URL(observation.url).origin;
        if (!this.trustedOrigins.size) this.trustedOrigins.add(origin);
        if (!this.trustedOrigins.has(origin)) {
          this.last = { ...this.last, question: { kind: "click", text: `The application moved to ${origin}. Continue only if this is the intended employer or ATS.` } };
          this.status = "waiting";
          this.emit();
          const input = await this.waitForUser();
          if (input.kind === "stop") break;
          const message = this.messages.shift() || "";
          if (input.kind === "resume" || /^(continue|resume|go ahead)\b/i.test(message)) this.trustedOrigins.add(origin);
          this.status = "running";
          this.last = { ...this.last, question: null };
          wantScreenshot = true;
          continue;
        }

        // A live count from what the agent just saw, so the panel's bar moves while the agent works
        // (including before the first planning step returns).
        try {
          const { fields } = scanFields(observation);
          const next = {
            field_total: fields.length,
            field_answered: fields.filter((f) => f.answered).length,
          };
          const changed = !this.progress || this.progress.field_total !== next.field_total || this.progress.field_answered !== next.field_answered;
          this.progress = next;
          if (changed) this.emit();
        } catch { /* the count is a nicety; never fail a step over it */ }

        // Fill accessible application fields first. Only a challenge without an accessible
        // form blocks the run here; embedded widgets are left for the user at submission.
        const documentKey = observation.document_id ?? observation.url;
        if (!observation.blockers.includes("captcha") || captchaClearedFor !== documentKey) captchaClearedFor = "";
        if (observation.blockers.includes("captcha") && !captchaClearedFor && !hasApplicationFields(observation)) {
          this.last = { agent_engine: this.last?.agent_engine, question: { kind: "blocker", text: CAPTCHA_HANDOFF }, filled: this.last?.filled, unresolved: this.last?.unresolved };
          this.status = "waiting";
          this.emit();
          const input = await this.waitForUser();
          if (input.kind === "stop") break;
          this.status = "running";
          this.last = { ...this.last, question: null };
          captchaClearedFor = documentKey;
          extra = { resumed: true };
          continue;
        }
        if (this.messages.length) {
          extra = { user_message: this.messages.splice(0).join("\n").slice(0, 4000) };
        }
        const stalled = this.progressGuard.check(observation);
        if (stalled) {
          if (/without progress/.test(stalled)) {
            // The page stopped changing: either the same fills keep failing, or the platform keeps answering with
            // nothing that moves the form. Either way the agent can't get further alone. Ask instead of pausing.
            const stuck = this.progressGuard.failures;
            // Before giving up on a field that failed to fill, look once more: the page did not change, so the model has not been
            // sent a new screenshot since it first tried. A fresh one, with the refs drawn on it, is forced for one more plan.
            const stuckKey = stuck.join("|");
            if (stuck.length && !stuckLooked.has(stuckKey)) {
              stuckLooked.add(stuckKey);
              this.recovered("stuck_retry", stuck.slice(0, 1).join(""));
              this.progressGuard.reset();
              wantScreenshot = true;
              annotateScreenshot = true;
              extra = { stuck_retry: { fields: stuck.slice(0, 3) } };
              this.emit();
              continue;
            }
            const rawUnresolved = this.last?.unresolved?.length ? this.last.unresolved : scanFields(observation).missing.map((f) => f.name);
            const all = rawUnresolved.map((u) => String(u?.label ?? u).trim().slice(0, 90)).filter(Boolean);
            // One field at a time, as the platform asks them: the first, and how many more wait.
            const open = all.slice(0, 1);
            const more = all.length > 1 ? ` (and ${all.length - 1} more)` : "";
            const why = this.progressGuard.failureDetails?.[0];
            const tried = why?.error ? ` ${why.tried ? `Tried "${why.tried}": ` : "Last error: "}${why.error.replace(/[.\s]+$/, "")}.` : "";
            const repeated = this.progressGuard.repeated;
            const text = stuck.length
              ? `I couldn't fill: ${stuck.slice(0, 1).join("")}${stuck.length > 1 ? ` (and ${stuck.length - 1} more)` : ""}.${tried} Fill ${stuck.length > 1 ? "them" : "it"} yourself, or type the answer for me, then continue.`
              : repeated.length
                ? `I kept repeating: ${repeated[0]}${repeated.length > 1 ? ` (and ${repeated.length - 1} more)` : ""}, and the page came back the same each time, so I stopped. Fill what's left yourself, or type the answer for me, then continue.`
              : open.length
                ? `I'm stuck on: ${open[0]}${more}. Fill it on the page yourself, or type the answer for me, then continue.`
                : "I'm not getting any further on this page. Fill what's left yourself, or type the answer for me, then continue.";
            this.say(text);
            this.last = { ...this.last, question: { kind: "blocker", text } };
            this.status = "waiting";
            this.emit();
            const input = await this.waitForUser();
            if (input.kind === "stop") break;
            this.progressGuard.reset();
            this.status = "running";
            wantScreenshot = true;
            if (input.kind === "reply") extra = { user_reply: input.text };
            else if (input.kind !== "message") extra = { resumed: true };
            continue;
          }
          this.pause();
          this.say(`${stalled} Paused to avoid spending more tokens. Check the page, then resume when ready.`);
          this.emit({ message: this.log.at(-1) });
          continue;
        }
        const controlRevision = this.controlRevision;
        let res;
        try {
          res = await this.planningStep({
          guarded_commands: true, request_id: crypto.randomUUID(),
          ...(this.verifiedCommands ? { verified_commands: true } : {}),
          session_id: sessionId,
          application_id: this.appId,
          observation,
          results,
          in_user_tab: true,
          ...extra,
          });
        } catch (error: any) {
          const creditFallback = isInsufficientCreditsError(error);
          const providerFallback = transientStepError(error);
          if (!this.stopped && this.planner === "platform" && this.fallbackStep && (creditFallback || providerFallback)) {
            const nextStep = this.fallbackStep();
            this.fallbackStep = null;
            this.step = nextStep;
            this.planner = "rules";
            sessionId = null;
            results = [];
            extra = {};
            wantScreenshot = false;
            annotateScreenshot = false;
            this.progressGuard.reset();
            this.say(creditFallback ? CREDIT_FALLBACK_NOTICE : PROVIDER_FALLBACK_NOTICE);
            this.emit({ message: this.log.at(-1) });
            res = await this.planningStep({
              guarded_commands: true,
              request_id: crypto.randomUUID(),
              ...(this.verifiedCommands ? { verified_commands: true } : {}),
              session_id: null,
              application_id: this.appId,
              observation,
              results: [],
              in_user_tab: true,
            });
          } else {
            if (this.planner !== "platform" || error?.status !== 410 || ++recoveries > 1) throw error;
            // Lost planner state includes skips and answer consent. Never silently recreate it.
            // Keep local call/progress/command limits and trusted origins; drop all pending work.
            this.runner.reset();
            results = [];
            extra = {};
            sessionId = null;
            captchaClearedFor = "";
            this.pause();
            this.say("The planning session expired. Resume to start a fresh session from the current form. Previous skipped questions and answer permissions must be given again.");
            this.emit({ message: this.log.at(-1) });
            const input = await this.waitForUser();
            if (input.kind === "stop" || this.stopped) break;
            if (this.paused) continue;
            wantScreenshot = true;
            continue;
          }
        }
        if (!res) break;
        sessionId = res.session_id;
        if (res.guarded_commands !== true) throw new Error("Update ApplyShortly before starting the form agent; this server does not support guarded commands.");
        if (this.stopped) break;
        if (this.paused || controlRevision !== this.controlRevision) {
          // The user took control while the model was deciding. Never execute that plan.
          results = (res.actions ?? []).map((_, index) => ({
            index, ok: false, detail: "Not executed: user took control; fresh observation required.",
          }));
          extra = {};
          wantScreenshot = true;
          continue;
        }
        results = [];
        extra = {};
        focusQuery = res.focus_query || "";
        wantScreenshot = Boolean(res.want_screenshot);
        annotateScreenshot = Boolean(res.annotate_screenshot);
        this.last = { agent_engine: res.agent_engine, question: res.question, filled: res.filled, unresolved: res.unresolved, message: res.message, failure_code: res.failure_code, ...(res.debug ? { debug: res.debug } : {}) };
        // The agent's own words, once: the hand-off at "ready" is said by the panel, and a question's text is the question card itself.
        // Only what the agent itself wrote (its message with each step, or with a question), never a line made up by this code.
        if (Array.isArray(res.pre_messages)) {
          for (const line of res.pre_messages) {
            if (line && !echoes(line, res.question?.text)) this.say(String(line));
          }
        }
        if (res.message && res.status !== "ready_for_review" && !echoes(res.message, res.question?.text)) this.say(res.message);
        const plannedActions = res.actions ?? [];
        for (const [index, action] of plannedActions.entries()) {
          if (this.stopped || this.paused || controlRevision !== this.controlRevision) break;
          try {
            if (!action.command_id || action.observation_id !== observation.observation_id) throw new Error("Stale browser command; fresh observation required.");
            if (this.executedCommands.has(action.command_id)) throw new Error("Duplicate command refused; inspect current page.");
            this.executedCommands.add(action.command_id);

            let outcome = null;
            this.runner.observed = observed;
            if (action.type === "switch_tab") {
              const tab = observation.tabs?.find((t) => t.id === action.tab_id);
              if (tab) this.trustedOrigins.add(new URL(tab.url).origin);
            }
            if (["fill_form", "options", "review"].includes(action.type)) {
              outcome = await withDeadline(this.runner.compound(action.type, { fields: action.fields, ref: action.ref }, { observationId: action.observation_id, commandId: action.command_id }), STEP_DEADLINE_MS, `doing ${action.label || action.type}`);
            } else if (action.type === "wait") {
              await execute(this.driver, refs, frames, action, this.files);
            } else {
              // Same document, same control (not edited by the user, not replaced), not a password.
              await this.runner.guard(action);
              outcome = await withDeadline(executing(this.driver, frames, () => execute(this.driver, refs, frames, action, this.files, res.agent_engine === "ai_led", Boolean(res.local_rule_step))), STEP_DEADLINE_MS, `doing ${action.label || action.type}`);
              if (action.type === "switch_tab") this.log = [];
            }

            if (outcome && typeof outcome === "object" && outcome.via === "activateOption") this.recovered("activate_option", action.label);
            const shown = this.verifiedCommands && outcome && typeof outcome === "object"
              ? ["fill_form", "options", "review"].includes(action.type) ? outcome : CommandRunner.shape(action, outcome) : null;
            const pausePicker = Boolean(shown?.picker_open || shown?.search_pending);
            const failed = (!pausePicker && shown?.verified === false && !shown?.changed) || (action.type === "fill_form" && shown && shown.done < shown.requested_count);
            results.push({ index, ok: !failed, command_id: action.command_id,
              effect: shown?.picker_open ? "Typed into field and opened its suggestions list; pick an option on the next step."
                : shown?.search_pending ? "Typed into popup field without blurring; check the next observation for suggestions."
                : "Input dispatched; verify committed result in next observation.",
              ...(shown ? { result: boundedResult(shown) } : {}), ...(failed ? { detail: shown?.error || "The page did not show the requested value." } : {}) });
            if (failed || pausePicker) break; // later actions assume this one stuck, or would blur the open picker
          } catch (error: any) {
            results.push({ index, command_id: action.command_id, ok: false, detail: String(error?.message).slice(0, 290) });
            break; // later actions assume this one succeeded; re-observe before continuing
          }
          if (index < plannedActions.length - 1) await sleep(ACTION_PAUSE_MS);
        }
        const simpleWritesOnly = plannedActions.length > 0
          && plannedActions.every((a) => a.type === "type" || a.type === "check")
          && results.length === plannedActions.length
          && results.every((r) => r.ok && !r.result?.picker_open && !r.result?.search_pending);
        settleQuietMs = simpleWritesOnly ? 100 : 400;
        const looks = (res.actions ?? []).length
          ? res.actions.every((a) => ["review", "options", "observe", "read_page", "wait"].includes(a.type))
          : Boolean(res.want_screenshot);
        this.progressGuard.noteReading(looks && results.every((r) => r.ok));
        this.progressGuard.noteLocalRule(Boolean(res.local_rule_step));
        // The field's name, not the verb the action's label starts with ("Filled Phone" → "Phone").
        {
          const failed = results.filter((r) => !r.ok).map((r) => ({
            label: String(res.actions?.[r.index]?.label || res.actions?.[r.index]?.type || "a field").replace(/^(?:Filled|Filling|Chose|Typed|Selected)\s+/i, ""),
            tried: typeof res.actions?.[r.index]?.text === "string" ? res.actions[r.index].text.slice(0, 60) : "", error: String(r.detail ?? "").slice(0, 200) }));
          this.progressGuard.noteFailures(failed.map((f) => f.label), failed);
          this.progressGuard.noteDone(looks ? [] : results.filter((r) => r.ok).map((r) => {
            const act = res.actions?.[r.index];
            const explicit = String(act?.label ?? "").trim();
            const type = String(act?.type ?? "").trim();
            if (explicit && explicit !== type) return explicit;
            const targetName = act?.ref ? String(refs.get(act.ref)?.name ?? "").trim() : "";
            return targetName ? `${type} ${targetName.slice(0, 60)}` : (explicit || type);
          }).filter(Boolean));
        }
        if (res.status === "ready_for_review") {
          this.status = "ready";
          const captchaPending = observation.blockers.includes("captcha") && !captchaClearedFor;
          // The panel only sees the top document; tell it what this frame-aware observation found.
          this.emit({ captchaPending, readiness: readinessOf(observation, refs) });
          await this.report("filled", res, this.url);

          // Filling is done: release the debugger so Chrome's "started debugging this browser" bar goes away
          // while the user reviews. Submitting is the user's (or the panel's Auto apply), not the debugger's.
          await this.driver.detach();
          const input = await this.waitForUser();
          if (input.kind === "stop") break;
          // The user asked for more: take the tab again before reading it.
          await this.driver.attach();
          this.status = "running";
          wantScreenshot = true;
          continue;
        }
        if (res.status === "already_applied") {
          this.status = "submitted";
          this.emit();
          await this.report("submitted", res, this.url);
          break;
        }
        if (res.status === "failed") {
          this.status = "failed";
          this.emit();
          await this.report("failed", res, this.url);
          break;
        }
        if (res.status === "ask_user") {
          let askObs = observation;
          let askRefs = refs;
          let askFrames = frames;
          if (plannedActions.length > 0) {
            const actionsClean = results.length === plannedActions.length
              && results.every((r) => r.ok && !r.result?.picker_open && !r.result?.search_pending);
            let deferAsk = !actionsClean;
            if (!deferAsk && res.question?.kind === "question") {
              if (settleQuietMs > 0) await settle(this.driver, settleQuietMs);
              settleQuietMs = 0; // already settled; avoid double-settling after reply/skip
              try {
                const after = await withDeadline(observeTab(this.driver, {
                  screenshot: false, annotate: false, extended: true, query: focusQuery,
                }), STEP_DEADLINE_MS, "reading the page");
                const beforeFields = new Set(scanFields(observation).fields.map((f) => `${f.role}|${f.name}|${f.group ?? ""}`));
                const afterScan = scanFields(after.observation);
                const newFieldAppeared = afterScan.fields.some((f) => !f.answered && !beforeFields.has(`${f.role}|${f.name}|${f.group ?? ""}`));
                const sameDoc = (after.observation.document_id ?? after.observation.url) === (observation.document_id ?? observation.url);
                const qRef = String(res.question.ref ?? "").replace(/^g\d+:/, "");
                const beforeTarget = qRef ? observation.elements.find((e) => e.ref === qRef) : null;
                const afterTarget = qRef ? after.observation.elements.find((e) => e.ref === qRef) : null;
                const qStillValid = !qRef || Boolean(afterTarget && !afterTarget.disabled && (!beforeTarget || afterTarget.name === beforeTarget.name));
                if (!sameDoc || newFieldAppeared || !qStillValid) {
                  deferAsk = true;
                } else {
                  askObs = after.observation;
                  askRefs = after.refs;
                  askFrames = after.frames;
                  this.progress = {
                    field_total: afterScan.fields.length,
                    field_answered: afterScan.fields.filter((f) => f.answered).length,
                  };
                }
              } catch {
                deferAsk = true;
              }
            }
            if (deferAsk) {
              this.last = { ...this.last, question: null };
              extra = { ask_deferred: true };
              wantScreenshot = true;
              this.emit();
              continue;
            }
          }
          if (res.question?.kind === "question") {
            // A picker the page reports as a textbox is still a dropdown: its choices become the
            // card's buttons, not "type your answer / draft it".
            const view = comboView(askObs);
            const domChoices = await questionChoices(this.driver, askRefs, askFrames, view, res.question);
            const fallbackChoices = Array.isArray(res.question.choices) ? res.question.choices.map((c) => String(c).trim()).filter(Boolean).slice(0, 30) : [];
            const choices = domChoices.length ? domChoices : fallbackChoices;
            const target = view.elements.find((e) => e.ref === String(res.question.ref ?? "").replace(/^g\d+:/, ""));
            const label = target && (target.group || target.name);
            const contextualLabel = label && target.section && /^(?:name|title|date|description)$/i.test(label.trim()) ? `${target.section}: ${label}` : label;
            this.last.question = { ...res.question, choices, role: questionRole(view, res.question), ...(contextualLabel ? { label: contextualLabel } : {}) };
          }
          this.status = "waiting";
          this.emit();
          const input = await this.waitForUser();
          if (input.kind === "stop") break;
          this.status = "running";
          this.last = { ...this.last, question: null };
          if (input.kind === "reply") extra = { user_reply: input.text };
          else if (input.kind === "skip") extra = { skip_question: true };
          else extra = { resumed: true };
          const mayHaveEditedPage = input.kind !== "reply" && input.kind !== "skip";
          wantScreenshot = mayHaveEditedPage || res.question?.kind === "blocker";
          if (!wantScreenshot) annotateScreenshot = false;
          settleQuietMs = mayHaveEditedPage ? 400 : 0;
        }
        this.emit();
      }
    } catch (error) {
      const message = explain(error);
      const failureCode = (error as any)?.failure_code ?? "unknown";
      this.status = "failed";
      this.say(`The agent stopped: ${message}`);
      this.last = { ...this.last, failure_code: failureCode };
      this.emit({ message });
      // An older platform without the agent is not a failure of this application.
      if (!unsupported(error)) await this.report("failed", { failure_code: failureCode, message }, this.url).catch(() => {});
    } finally {
      await this.driver.detach();
    }
  }
}
