// Tests for src/page-control/page.js (the agent's in-frame half) in jsdom.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { test } from "node:test";
import { ashbyYesNo } from "./ashby-fixture.mjs";

const plain = (x) => JSON.parse(JSON.stringify(x));
const FILL_SRC = readFileSync(new URL("../src/page-control/phone.js", import.meta.url), "utf8") + readFileSync(new URL("../src/rule-based/profile-answer.js", import.meta.url), "utf8") + readFileSync(new URL("../src/page-control/dom.js", import.meta.url), "utf8");
const PAGE_SRC = readFileSync(new URL("../src/page-control/page.js", import.meta.url), "utf8");

function page(html, url = "https://careers.example.com/apply", prepare = (_win) => {}) {
  const dom = new JSDOM(`<!doctype html><title>Apply</title><body>${html}</body>`, { url, runScripts: "outside-only" });
  dom.window.CSS = { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
  // jsdom has no DataTransfer or DragEvent, and only takes a real FileList for input.files.
  dom.window.DataTransfer = class {
    constructor() { this.list = []; this.items = { add: (f) => this.list.push(f) }; }
    get files() { return this.list; }
  };
  dom.window.DragEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.dataTransfer = init?.dataTransfer; }
  };
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "files", {
    configurable: true,
    get() { return this.chosen ?? []; },
    set(value) { this.chosen = value; },
  });
  prepare(dom.window);
  dom.window.eval(FILL_SRC);
  dom.window.eval(PAGE_SRC);
  const A = dom.window.JobHuntAgentPage;
  const observe = (opts = {}) => plain(A.observe({ checkLayout: false, ...opts }));
  return { doc: dom.window.document, win: dom.window, A, observe };
}

const byName = (obs, name) => obs.elements.find((e) => e.name === name);

test("an attached resume with an empty replacement input is already answered", () => {
  const { observe, doc } = page(`<form>
    <div id="upload"><label for="resume">Resume Replace file</label>
      <div><span>Candidate_Resume.pdf</span><button type="button">Preview</button></div>
      <div><input id="resume" type="file" required><label for="resume">Replace file</label></div>
    </div>
    <div><label for="cover">Cover letter</label><input id="cover" type="file"></div>
    <input aria-label="Current salary">
  </form>`);
  let files = observe().elements.filter((el) => el.role === "file");
  assert.equal(files[0].value, "Candidate_Resume.pdf");
  assert.equal(files[0].required, true);
  assert.equal(files[1].value, "");
  doc.querySelector('#upload span').hidden = true;
  files = observe().elements.filter((el) => el.role === "file");
  assert.equal(files[0].value, "");
});

// Zoho Recruit (live, 2026-12-01): its upload widget keeps attachments in its own list and empties the input when
// one of two copies is removed. The remaining file's name sits in a span next to its remove icon.
test("an attachment listed beside its remove control answers an upload whose input was emptied", () => {
  const { observe } = page(`<form>
    <div><label>Resume <span>*</span></label>
      <div class="upload"><input id="resume" type="file" required aria-label="Resume">
        <div class="list"><span class="file">Alex_Resume.pdf<i role="button" aria-label="Remove attached file : Alex_Resume.pdf"></i></span></div>
      </div>
    </div>
    <input aria-label="Current salary">
  </form>`);
  assert.equal(observe().elements.find((el) => el.role === "file").value, "Alex_Resume.pdf");
});

test("a resume filename elsewhere in the form does not answer an empty upload", () => {
  const { observe } = page(`<form><p>Previous_Resume.pdf</p>
    <div><label for="resume">Replace file</label><input id="resume" type="file"></div>
  </form>`);
  assert.equal(observe().elements.find((el) => el.role === "file").value, "");
});

test("AX fallback preserves native input types for excluded search and password controls", () => {
  const { doc, A } = page('<input type="search" aria-label="Search"><input type="password" aria-label="Password">');
  for (const input of doc.querySelectorAll("input")) {
    input.getClientRects = () => [{ width: 100, height: 20 }];
    const result = A.describeAccessible(input, input.type === "search" ? "searchbox" : "textbox", input.getAttribute("aria-label"), []);
    assert.equal(result.role, "textbox");
    assert.equal(result.input_type, input.type);
  }
});

test("AX fallback shows a search-style combobox's pick and gives no checked state to a non-checkable control", () => {
  const { doc, A } = page('<div class="select"><label for="loc">Location</label><div class="select__control"><div class="select__single-value">Austin, Texas</div><input id="loc" role="combobox" aria-haspopup="listbox" value=""></div></div>');
  const input = doc.querySelector("#loc");
  input.getClientRects = () => [{ width: 100, height: 20 }];
  const result = A.describeAccessible(input, "combobox", "Location", []);
  assert.equal(result.value, "Austin, Texas");
  assert.equal("checked" in result, false);
});

test("observe: fields, radio options, buttons and the site's errors", () => {
  const { observe } = page(`
    <h1>Senior Engineer</h1>
    <form>
      <label for="fn">First name *</label><input id="fn" required>
      <label for="em">Email</label><input id="em" type="email" value="ada@example.com" aria-invalid="true" aria-describedby="em-err">
      <span id="em-err">Enter a valid email</span>
      <fieldset><legend>Willing to relocate?</legend>
        <label><input type="radio" name="rel" value="y"> Yes</label>
        <label><input type="radio" name="rel" value="n" checked> No</label>
      </fieldset>
      <label for="c">Country</label><select id="c"><option value="">Select</option><option>India</option><option>Japan</option></select>
      <label for="start">Start date</label><input id="start" type="date">
      <div contenteditable="true" aria-label="Cover note"></div>
      <label for="cv">Resume</label><input id="cv" type="file">
      <button type="button">Save &amp; Continue</button>
      <button type="submit">Submit application</button>
    </form>
    <a href="/jobs">All jobs</a>
    <a href="/privacy">Accept cookies</a>`);
  const obs = observe();
  assert.equal(obs.title, "Apply");
  assert.equal(obs.dialog, null);
  assert.deepEqual(obs.blockers, []);
  assert.match(obs.text, /Senior Engineer/);
  assert.deepEqual(
    // In page order, not grouped by kind: questions are asked in the order the form shows them.
    obs.elements.map((e) => [e.role, e.name]),
    [
      ["textbox", "First name"],
      ["textbox", "Email"],
      ["radio", "Yes"],
      ["radio", "No"],
      ["select", "Country"],
      ["textbox", "Start date"],
      ["textarea", "Cover note"],
      ["file", "Resume"],
      ["button", "Save & Continue"],
      ["button", "Submit application"],
      ["link", "Accept cookies"],
    ],
  );
  const email = byName(obs, "Email");
  assert.equal(email.invalid, true);
  assert.equal(email.error, "Enter a valid email");
  assert.equal(byName(obs, "First name").required, true);
  const no = byName(obs, "No");
  assert.equal(no.group, "Willing to relocate?");
  assert.equal(no.checked, true);
  assert.deepEqual(byName(obs, "Country").options, ["India", "Japan"]);
  assert.equal(byName(obs, "Start date").input_type, "date");
  assert.equal(byName(obs, "Cover note").input_type, "richtext");
  assert.equal(byName(obs, "Submit application").submit_like, true);
  assert.equal(byName(obs, "Save & Continue").submit_like, false);
  // Refs are stable across observations of the same page.
  assert.equal(observe().elements[0].ref, obs.elements[0].ref);
});

test("observe: an open modal limits the view to it (LinkedIn-style Easy Apply)", () => {
  const { observe } = page(`
    <input aria-label="Search jobs">
    <button>Easy Apply</button>
    <div role="dialog" aria-label="Apply to Acme">
      <label for="ph">Mobile phone number</label><input id="ph" type="tel">
      <button>Next</button>
    </div>`);
  const obs = observe();
  assert.equal(obs.dialog, "Apply to Acme");
  assert.deepEqual(obs.elements.map((e) => e.name), ["Mobile phone number", "Next"]);
});

test("observe: open shadow roots, CAPTCHAs and sign-in pages", () => {
  const { doc, win, observe } = page(`<div id="host"></div><div class="g-recaptcha"></div>`, "https://ats.example.com/login");
  const shadow = doc.getElementById("host").attachShadow({ mode: "open" });
  shadow.innerHTML = `<label for="city">City</label><input id="city"><button>Next</button>`;
  const closed = doc.createElement("jobhunt-autofill-panel");
  closed.attachShadow({ mode: "open" }).innerHTML = "<button>Panel button</button>";
  doc.body.append(closed);
  const obs = observe();
  assert.deepEqual(obs.elements.map((e) => e.name), ["City", "Next"]); // never the extension's own panel
  assert.deepEqual(obs.blockers, ["captcha", "login"]);
  assert.equal(observe({ isTop: false }).blockers.includes("login"), false); // URL check: top frame only
  assert.ok(win.document.querySelector("#host").shadowRoot.querySelector("[data-applyshortly-ref]"));
});

test("actions: clickable refuses the final submit; native selects, dates and uploads", async () => {
  const { A, doc, observe } = page(`
    <label for="a">Name</label><input id="a">
    <label for="b">Email</label><input id="b" type="email">
    <label for="c">Country</label><select id="c"><option value="">Select</option><option value="in">India</option><option value="jp">Japan</option></select>
    <label for="d">Start date</label><input id="d" type="date">
    <label for="f">Resume</label><input id="f" type="file">
    <div id="drop" aria-label="Drop your CV here"></div>
    <button type="submit">Submit application</button>
    <button type="button">Envoyer ma candidature</button>
    <button type="button">Bewerbung absenden</button>
    <button type="button">Next</button>
    <button type="button">Weiter</button>`);
  const obs = observe();
  const ref = (name) => byName(obs, name).ref;
  assert.equal(A.clickable(ref("Submit application"), false), "Submitting is left to you.");
  // Localized submit buttons are refused and reported as submit-like for the server's policy.
  for (const name of ["Envoyer ma candidature", "Bewerbung absenden"]) {
    assert.equal(A.clickable(ref(name), false), "Submitting is left to you.");
    assert.equal(byName(obs, name).submit_like, true);
  }
  assert.equal(A.clickable(ref("Next"), false), null);
  assert.equal(A.clickable(ref("Weiter"), false), null);
  assert.equal(A.clickable("999"), "That element is gone from the page.");

  assert.deepEqual(plain(A.selectNative(ref("Country"), "Japan")), { ok: true, native: true, value: "Japan" });
  assert.equal(doc.getElementById("c").value, "jp");
  assert.equal(A.selectNative(ref("Country"), "Mars").ok, false);
  assert.equal(A.selectNative(ref("Name"), "x").native, false);

  assert.equal(A.focusForTyping(ref("Start date")).mode, "direct");
  assert.equal(A.setDirect(ref("Start date"), "2026-01-05").ok, true);
  assert.equal(doc.getElementById("d").value, "2026-01-05");
  // A month alone is the first of the month for a date box (profiles store jobs as "2020-12").
  assert.equal(A.focusForTyping(ref("Name")).mode, "keys");

  const b64 = Buffer.from("%PDF-1.4").toString("base64");
  assert.deepEqual(plain(await A.attach(ref("Resume"), b64, "Ada_Resume.pdf", "application/pdf")), { ok: true, value: "Ada_Resume.pdf" });
  assert.deepEqual(plain(A.state(ref("Resume"))), { value: "Ada_Resume.pdf" });
  // A drop zone with no file input gets the file as a drop.
  const drop = doc.getElementById("drop");
  drop.setAttribute("data-applyshortly-ref", "drop");
  // A zone that ignores the drop shows nothing: reported, never claimed as attached.
  const ignored = await A.attach("drop", b64, "Ada_Resume.pdf", "application/pdf");
  assert.equal(ignored.ok, false);
  assert.match(ignored.detail, /didn't take the file/);
  let dropped = null;
  drop.addEventListener("drop", (e) => { dropped = e.dataTransfer.files[0].name; drop.append(` ${dropped}`); });
  assert.equal((await A.attach("drop", b64, "Ada_Resume.pdf", "application/pdf")).ok, true);
  assert.equal(dropped, "Ada_Resume.pdf");
});

test("actions: options of an open dropdown are matched to the answer", () => {
  const { A, observe } = page(`
    <label id="l">Location</label>
    <input role="combobox" aria-labelledby="l" aria-controls="lb">
    <ul id="lb" role="listbox"><li role="option">Bengaluru, Karnataka, India</li><li role="option">Bengkulu, Indonesia</li></ul>`);
  const obs = observe();
  const combo = obs.elements.find((e) => e.role === "textbox" || e.role === "combobox");
  const option = obs.elements.find((e) => e.role === "option" && e.name === "Bengaluru, Karnataka, India");
  assert.equal(option?.group, combo.name);
  assert.equal(A.matchOption(combo.ref, "Bengaluru", false).ok, false);
  const match = plain(A.matchOption(combo.ref, "Bengaluru, Karnataka, India", false));
  assert.equal(match.ok, true);
  assert.equal(match.text, "Bengaluru, Karnataka, India");
  const none = plain(A.matchOption(combo.ref, "Tokyo", false));
  assert.equal(none.ok, false);
  assert.deepEqual(none.options, ["Bengaluru, Karnataka, India", "Bengkulu, Indonesia"]);
});

test("activateOption clicks the option element itself, and refuses an option that is a link or a submit control", () => {
  const { A, observe, doc } = page(`
    <label id="l">How did you hear</label>
    <input role="combobox" aria-labelledby="l" aria-controls="lb">
    <ul id="lb" role="listbox"><li role="option" id="o1">Indeed</li><li role="option" id="o2">Other</li><li role="option" id="o3"><a href="/elsewhere">Careers page</a></li></ul>
    <button type="submit" role="option" id="o4">Submit application</button>`);
  const combo = observe().elements.find((e) => e.role === "textbox" || e.role === "combobox");
  const picked = [];
  for (const id of ["o1", "o2"]) doc.getElementById(id).addEventListener("click", () => picked.push(id));
  const option = plain(A.matchOption(combo.ref, "Other", false));
  assert.equal(option.ok, true);
  assert.equal(plain(A.activateOption(option.ref)).ok, true);
  assert.deepEqual(picked, ["o2"]); // only that option got the click, and in the order a pointer sends it
  const submit = observe().elements.find((e) => e.name === "Submit application");
  if (submit) assert.equal(plain(A.activateOption(submit.ref)).ok, false);
  assert.equal(plain(A.activateOption("nope")).ok, false);
});

test("matchOption finds an option past the first hundred of a long list (Greenhouse's country picker)", () => {
  // 244 react-select options in the owned listbox, India at 101, plus the intl-tel-input copy
  // of the list (also role=option) that the combobox does not own.
  const options = Array.from({ length: 244 }, (_, i) => (i === 31 ? "British Indian Ocean Territory +246" : i === 101 ? "India +91" : `Country ${i} +${i + 300}`));
  const { A, observe } = page(`
    <label id="l">Country</label>
    <input id="country" role="combobox" aria-labelledby="l" aria-controls="lb" aria-haspopup="true">
    <div id="lb" role="listbox">${options.map((t, i) => `<div role="option" id="o${i}">${t}</div>`).join("")}</div>
    <ul role="listbox">${options.map((t) => `<li role="option">${t.replace(" +", "+")}</li>`).join("")}</ul>`);
  const combo = observe().elements.find((e) => e.role === "textbox" || e.role === "combobox");
  for (const answer of ["India +91"]) {
    const match = plain(A.matchOption(combo.ref, answer, false));
    assert.equal(match.ok, true, answer);
    assert.equal(match.text, "India +91", answer);
  }
});

test("observe: a box reports the input mode and pattern it declares, so a value can be shaped to fit", () => {
  const { observe } = page(`
    <form>
      <label for="ph">WhatsApp number *</label><input id="ph" type="text" pattern="[0-9 ]*" inputmode="numeric" required>
      <label for="nm">Full name</label><input id="nm">
    </form>`);
  const phone = byName(observe(), "WhatsApp number");
  assert.equal(phone.input_mode, "numeric");
  assert.equal(phone.pattern, "[0-9 ]*");
  const name = byName(observe(), "Full name");
  assert.equal(name.input_mode, undefined);
  assert.equal(name.pattern, undefined);
});

test("observe: a bare Attach button takes its name from the group around it (Greenhouse's upload fields)", () => {
  const { observe } = page(`
    <div role="group" aria-labelledby="upload-label-resume"><div id="upload-label-resume">Resume/CV <span>*</span></div>
      <div><button type="button">Attach</button><label for="resume">Attach</label><input id="resume" type="file"></div></div>
    <div role="group" aria-labelledby="upload-label-cover_letter"><div id="upload-label-cover_letter">Cover Letter</div>
      <div><button type="button">Attach</button><label for="cover_letter">Attach</label><input id="cover_letter" type="file"></div></div>
    <label for="cv2">Upload your résumé</label><input id="cv2" type="file">`);
  const files = observe().elements.filter((e) => e.role === "file");
  assert.deepEqual(files.map((f) => f.name), ["Resume/CV", "Cover Letter", "Upload your résumé"]);
  assert.deepEqual(files.map((f) => f.required), [true, false, false]);
});

test("settle resolves once the DOM is quiet", async () => {
  const { A, doc, win } = page(`<div id="x"></div>`);
  let n = 0;
  const timer = win.setInterval(() => { if (n++ < 3) doc.getElementById("x").textContent = String(n); }, 50);
  const started = Date.now();
  assert.equal(await A.settle(120, 2000), "complete");
  win.clearInterval(timer);
  assert.ok(Date.now() - started >= 120);
});

test("matchOption finds a plain list that appeared after noteShown, when nothing has ARIA roles", () => {
  const { doc, A, observe } = page(`
    <label for="sal">Salutation *</label><input id="sal" role="combobox" placeholder="Select" required>
    <ul class="menu" hidden><li>Miss</li><li>Mr.</li><li>Mrs.</li></ul>`);
  const combo = byName(observe(), "Salutation");
  assert.ok(combo);
  assert.equal(A.noteShown(false), true);
  doc.querySelector(".menu").hidden = false; // what the click opens
  assert.equal(A.matchOption(combo.ref, "Mr", false).ok, false);
  const match = plain(A.matchOption(combo.ref, "Mr.", false));
  assert.equal(match.ok, true);
  assert.equal(match.text, "Mr.");
  assert.equal(doc.querySelector(`[data-applyshortly-ref="${match.ref}"]`).textContent, "Mr.");
});

test("observe lists disabled dependent fields as disabled, so the planner waits for them", () => {
  const { observe } = page(`
    <label for="co">Country</label><input id="co">
    <label for="st">State / Region</label><input id="st" disabled>
    <label for="ct">City / Town</label><input id="ct" aria-disabled="true">`);
  const obs = observe();
  const country = byName(obs, "Country");
  const state = byName(obs, "State / Region");
  const city = byName(obs, "City / Town");
  assert.equal(country.disabled, false);
  assert.equal(state.disabled, true);
  assert.equal(state.role, "textbox");
  assert.equal(city.disabled, true);
  // Disabled entries follow the fillable ones, and never duplicate them.
  assert.ok(obs.elements.indexOf(state) > obs.elements.indexOf(country));
  assert.equal(obs.elements.filter((e) => e.name === "Country").length, 1);
  // Once enabled, the field is a normal fillable element again.
  const { observe: observeEnabled } = page(`<label for="st">State / Region</label><input id="st">`);
  assert.equal(byName(observeEnabled(), "State / Region").disabled, false);
});

test("typedSuggestion commits a typeahead pick after typing; a plain answer stays", () => {
  const { doc, A, observe } = page(`
    <label for="co">Country</label><input id="co" role="combobox" aria-expanded="true" aria-controls="co-list">
    <ul id="co-list" role="listbox" hidden><li role="option">India</li><li role="option">Indonesia</li></ul>
    <label for="nm">Nickname</label><input id="nm">
    <ul class="suggestions" hidden><li>Indie</li><li>Indigo</li></ul>`);
  const obs = observe();
  const country = byName(obs, "Country");
  assert.equal(country.role, "textbox"); // an editable combobox reads as a text box
  doc.querySelector("#co-list").hidden = false; // what typing opened
  const pick = plain(A.typedSuggestion(country.ref, "India", false));
  assert.equal(pick.ok, true);
  assert.equal(doc.querySelector(`[data-applyshortly-ref="${pick.ref}"]`).textContent, "India");

  // A plain box with no ARIA: only a list that appeared after noteShown counts.
  const nickname = byName(obs, "Nickname");
  assert.equal(plain(A.typedSuggestion(nickname.ref, "Indie", false)).ok, false); // no noteShown yet
  A.noteShown(false);
  assert.equal(plain(A.typedSuggestion(nickname.ref, "Indie", false)).ok, false); // nothing appeared
  doc.querySelector(".suggestions").hidden = false; // the widget answered the typing
  const again = plain(A.typedSuggestion(nickname.ref, "Indie", false));
  assert.equal(again.ok, true);
  assert.equal(doc.querySelector(`[data-applyshortly-ref="${again.ref}"]`).textContent, "Indie");
});

test("typedSuggestion commits a list that typing narrowed to one match", () => {
  const { doc, A, observe } = page(`
    <label for="co">Country</label><input id="co" placeholder="Search...">
    <ul class="list" hidden><li>India</li></ul>`);
  const country = byName(observe(), "Country");
  A.noteShown(false);
  doc.querySelector(".list").hidden = false; // typing "India" filtered the list to one
  const pick = plain(A.typedSuggestion(country.ref, "India", false));
  assert.equal(pick.ok, true);
  assert.equal(doc.querySelector(`[data-applyshortly-ref="${pick.ref}"]`).textContent, "India");
});

test("observe: a closed combobox lists the options its listbox already holds, without -None-", () => {
  const { observe, A } = page(`
    <label id="g">Gender</label>
    <div role="combobox" aria-labelledby="g" aria-haspopup="listbox" aria-controls="gender-list">-None-</div>
    <div id="gender-list" role="listbox">
      <div role="option">-None-</div><div role="option">Male</div><div role="option">Female</div>
    </div>
    <label id="t">Title</label><div role="combobox" aria-labelledby="t" aria-haspopup="listbox" aria-controls="later"></div>`);
  const obs = observe();
  assert.deepEqual(byName(obs, "Gender").options, ["Male", "Female"]);
  assert.deepEqual(byName(obs, "Title").options, []);
  assert.deepEqual(plain(A.shownChoices(byName(obs, "Gender").ref, false)), ["Male", "Female"]);
});


test("Ashby yes/no observations retain the question, requirement and selected No", () => {
  const { doc, observe } = page(ashbyYesNo());
  let radios = observe().elements.filter((e) => e.role === "radio");
  assert.equal(radios.length, 2);
  assert.ok(radios.every((e) => e.required && e.group === "Have you used Python professionally?" && !e.checked));
  doc.querySelector('[data-option="no"]').setAttribute("aria-pressed", "true");
  radios = observe().elements.filter((e) => e.role === "radio");
  assert.equal(radios.find((e) => e.name === "No").checked, true);
});

test("a Yes/No pill group on an unknown site is seen as one question with pressed state", () => {
  const { doc, observe } = page(`<form><div class="q"><p class="question-title">Do you need visa sponsorship? *</p>
    <div class="pills"><button type="button" aria-pressed="false">Yes</button><button type="button" aria-pressed="false">No</button></div></div></form>`);
  let pills = observe().elements.filter((e) => e.role === "button" && ["Yes", "No"].includes(e.name));
  assert.equal(pills.length, 2);
  assert.ok(pills.every((e) => e.group === "Do you need visa sponsorship?" && e.required === true && e.pressed === false));
  doc.querySelectorAll("button")[1].setAttribute("aria-pressed", "true");
  pills = observe().elements.filter((e) => e.role === "button");
  assert.equal(pills.find((e) => e.name === "No").pressed, true);
  assert.equal(pills.find((e) => e.name === "Yes").pressed, false);
});

test("a lone toggle button is not turned into a question group", () => {
  const { observe } = page(`<div><p>Notifications</p><button type="button" aria-pressed="false">Mute</button></div>`);
  const mute = byName(observe(), "Mute");
  assert.equal(mute.pressed, false);
  assert.equal(mute.group, undefined);
});

test("switches, sliders and steppers are observed with their state", () => {
  const { observe } = page(`<div role="switch" aria-checked="true" aria-label="Open to relocation" tabindex="0"></div>
    <div role="slider" aria-label="Years of experience" aria-valuenow="4" tabindex="0"></div>
    <div role="spinbutton" aria-label="Notice weeks" aria-valuenow="2" tabindex="0"></div>`);
  const obs = observe();
  const relocation = byName(obs, "Open to relocation");
  assert.equal(relocation.role, "switch");
  assert.equal(relocation.checked, true);
  assert.equal(byName(obs, "Years of experience").value, "4");
  assert.equal(byName(obs, "Notice weeks").role, "spinbutton");
});

test("a toggle button's pressed state is what the state reader reports", () => {
  const { A, doc, observe } = page(`<div><p>Relocate?</p><button type="button" aria-pressed="false">Yes</button><button type="button" aria-pressed="false">No</button></div>`);
  const yes = byName(observe(), "Yes");
  assert.equal(plain(A.state(yes.ref)).checked, false);
  doc.querySelector("button").setAttribute("aria-pressed", "true");
  assert.equal(plain(A.state(yes.ref)).checked, true);
});

test("screenshot ref labels use merged refs, do not intercept input, and are removed", () => {
  const { doc, A, observe } = page('<label for="n">Full name</label><input id="n">');
  const ref = byName(observe(), "Full name").ref;
  doc.querySelector("#n").getBoundingClientRect = () => ({ left: 10, top: 30, bottom: 50, width: 100, height: 20 });
  A.screenshotRefs([{ local: ref, ref: `2.${ref}` }]);
  const layer = doc.querySelector("[data-applyshortly-screenshot-refs]");
  assert.deepEqual([...layer.querySelectorAll("span")].map((s) => s.textContent), [`2.${ref}`]);
  assert.equal(layer.style.pointerEvents, "none");
  // A manual popover, so the labels also show over a site modal in the browser's top layer.
  assert.equal(layer.getAttribute("popover"), "manual");
  A.clearScreenshotRefs();
  assert.equal(doc.querySelector("[data-applyshortly-screenshot-refs]"), null);
});

test("observation includes location instructions and excludes hidden/panel text", () => {
  const { observe } = page(`<p>Choose country before city.</p><label>City / Town</label><input placeholder="Search..."><p hidden>Secret instructions</p><jobhunt-autofill-panel><p>Assistant conversation</p></jobhunt-autofill-panel>`);
  const obs = observe();
  assert.match(obs.text, /City \/ Town/);
  assert.match(obs.text, /Choose country before city/);
  assert.doesNotMatch(obs.text, /Secret instructions|Assistant conversation/);
});

test("snapshot hiding restores the panel's original visibility", () => {
  const { doc, A } = page('<jobhunt-autofill-panel style="visibility:visible!important"></jobhunt-autofill-panel>');
  const panel = doc.querySelector("jobhunt-autofill-panel");
  A.snapshotState(true);
  assert.equal(panel.style.visibility, "hidden");
  A.snapshotState(false);
  assert.equal(panel.style.visibility, "visible");
  assert.equal(panel.style.getPropertyPriority("visibility"), "important");
});

test("focused discovery can inspect a city control beyond the normal observation limit", () => {
  const { observe } = page(Array.from({ length: 310 }, (_, i) => `<label>Name ${i}<input></label>`).join("") + '<label>City / Town<input></label>');
  const normal = observe();
  assert.equal(byName(normal, "City / Town"), undefined);
  const focused = observe({ extended: true, query: "City" });
  assert.ok(byName(focused, "City / Town"));
  assert.ok(focused.coverage.some((t) => /Focused view/.test(t)));
});

test("Escape is pressed only into an open list, never into the application dialog", () => {
  const { A, doc, observe } = page(`
    <div role="dialog" aria-label="Apply to Acme">
      <label for="c">Country</label><input id="c" role="combobox" aria-expanded="false" aria-controls="list">
      <ul id="list" role="listbox" hidden><li role="option">India</li></ul>
      <label for="n">Name</label><input id="n">
    </div>`);
  const obs = observe();
  const country = byName(obs, "Country").ref;
  assert.equal(A.pickerOpen(country, false), false);
  assert.equal(A.prepareKey(country, "Escape"), false);
  doc.getElementById("c").setAttribute("aria-expanded", "true");
  assert.equal(A.pickerOpen(country, false), true);
  assert.equal(A.prepareKey(country, "Escape"), true);
});

test("Enter goes only into an open list: on a closed picker it would submit the form (Greenhouse)", () => {
  const { A, doc, observe } = page(`<form>
      <label for="c">Country</label><input id="c" role="combobox" aria-expanded="false" aria-controls="list">
      <div id="list" role="listbox" hidden><div role="option">India +91</div></div>
      <label for="s">State</label><select id="s"><option>TN</option></select>
    </form>`);
  const obs = observe();
  const country = byName(obs, "Country").ref;
  assert.equal(A.prepareKey(country, "Enter"), false);
  assert.equal(A.prepareKey(country, "ArrowDown"), true); // opening it is fine
  doc.getElementById("c").setAttribute("aria-expanded", "true");
  assert.equal(A.prepareKey(country, "Enter"), true);
  assert.equal(A.prepareKey(byName(obs, "State").ref, "Enter"), true); // a native select doesn't submit
});

test("Enter and keyCommitStart refuse when react-select is expanded with 'No options' (prevents Greenhouse form submit/red required warnings)", () => {
  const { A, doc, observe } = page(`<form>
      <label for="loc">Location (City)</label>
      <input id="loc" role="combobox" aria-expanded="true" aria-controls="loc-list" value="Bengaluru, India">
      <div id="loc-list" role="listbox"><div class="select__menu-notice">No options</div></div>
    </form>`);
  const obs = observe();
  const loc = byName(obs, "Location (City)").ref;
  assert.equal(A.prepareKey(loc, "Enter"), false);
  assert.equal(A.keyCommitStart(loc, "Bengaluru, India").ok, false);
  doc.getElementById("loc-list").innerHTML = `<div role="option">Bengaluru, Karnataka, India</div>`;
  assert.equal(A.prepareKey(loc, "Enter"), true);
  assert.equal(A.keyCommitStart(loc, "Bengaluru, India").ok, true);
});

test("hasText finds visible text for wait_for, never the panel's own text", () => {
  const { A, doc } = page(`<p>Uploading…</p><jobhunt-autofill-panel>Upload complete</jobhunt-autofill-panel>`);
  assert.equal(A.hasText("upload complete", false), false);
  doc.querySelector("p").textContent = "Upload complete";
  assert.equal(A.hasText("Upload complete", false), true);
});

test("rebind: a re-rendered control gets its old ref back; ambiguous names do not", () => {
  const { doc, A, observe } = page(`<label for="e">Email</label><input id="e" type="email"><label for="n">Name</label><input id="n"><label for="m">Name</label><input id="m">`);
  const email = byName(observe(), "Email");
  assert.equal(A.freshState(email.ref).present, true);
  // The site replaces the node (React key change): the ref attribute is gone with it.
  doc.getElementById("e").replaceWith(Object.assign(doc.createElement("input"), { id: "e", type: "email" }));
  assert.equal(A.freshState(email.ref).present, false);
  assert.equal(A.rebind(email.ref, "Email", "textbox"), true);
  assert.equal(A.freshState(email.ref).present, true);
  assert.equal(A.rebind("999", "Name", "textbox"), false); // two controls share the name
});

test("committedValue: reads a plain input and a native select", () => {
  const { doc, A, observe } = page(`<label for="t">City</label><input id="t" value="Trichy"><label for="s">Country</label><select id="s"><option value="">Choose</option><option selected>India</option></select>`);
  const obs = observe();
  assert.equal(A.committedValue(byName(obs, "City").ref), "Trichy");
  assert.equal(A.committedValue(byName(obs, "Country").ref), "India");
  assert.equal(doc.getElementById("t").value, "Trichy");
});

test("committedValue: a rich-text box (contenteditable) reads back its text, not an empty value", () => {
  const { doc, A, observe } = page(`<div id="q" role="textbox" contenteditable="true" aria-label="Describe an integration you built"></div>`);
  const obs = observe();
  const box = byName(obs, "Describe an integration you built");
  assert.equal(A.committedValue(box.ref), "", "empty before anything is typed");
  doc.getElementById("q").textContent = "Built a RAG pipeline  with Redis caching";
  assert.equal(A.committedValue(box.ref), "Built a RAG pipeline with Redis caching");
});

test("an Airtable-style plaintext-only box is observed with the text it holds", () => {
  const { doc, observe } = page(`<div id="q" role="textbox" contenteditable="plaintext-only" aria-label="Describe an integration you built"></div>`);
  assert.equal(byName(observe(), "Describe an integration you built").value, "");
  doc.getElementById("q").textContent = "Built a RAG pipeline with Redis caching";
  const box = byName(observe(), "Describe an integration you built");
  assert.equal(box.value, "Built a RAG pipeline with Redis caching", "the next observation shows the filled text, not an empty box");
  assert.equal(box.input_type, "richtext");
});

test("a search-style react-select reports its pick as the value and reads it back", () => {
  const { A, observe } = page(`
    <label for="city">Location (City)</label>
    <div class="select__control"><div class="select__value-container select__value-container--has-value">
      <div class="select__single-value">Trichy, Tamil Nadu, India</div>
      <div class="select__input-container"><input id="city" class="select__input" type="text" role="combobox" aria-haspopup="true" aria-autocomplete="list"></div>
    </div></div>
    <label for="q">Reference calls</label>
    <div class="select__control"><div class="select__value-container">
      <div class="select__input-container"><input id="q" class="select__input" type="text" role="combobox" aria-haspopup="true" aria-autocomplete="list" value="Yes"></div>
    </div></div>`);
  const obs = observe();
  const city = byName(obs, "Location (City)");
  assert.equal(city.value, "Trichy, Tamil Nadu, India");
  assert.equal(city.popup, true);
  assert.equal(A.committedValue(city.ref, true), "Trichy, Tamil Nadu, India");
  const typed = byName(obs, "Reference calls");
  assert.equal(A.committedValue(typed.ref), "Yes", "search text is the plain value");
  assert.equal(A.committedValue(typed.ref, true), "", "but nothing was picked");
});

test("an Airtable-style dropdown (a div named by itself) reads back the choice it shows", () => {
  const { A, observe, doc } = page(`
    <div id="lab">Authorized to Call</div>
    <div role="combobox" aria-labelledby="lab self" aria-required="true" aria-expanded="false" tabindex="0" data-testid="autocomplete-button"><div><span><span><span><div><div id="self"></div></div></span></span></span></div></div>`);
  const before = byName(observe(), "Authorized to Call");
  assert.ok(before, "found by its question: " + JSON.stringify(observe().elements.map((e) => [e.role, e.name])));
  doc.getElementById("self").textContent = "Yes";
  const after = observe().elements.find((e) => e.role === "combobox");
  assert.equal(after.value, "Yes");
  assert.equal(A.committedValue(after.ref), "Yes");
});

test("a drop that opens the site's own upload dialog counts once the dialog lists the file", async () => {
  const { A, doc } = page(`<div id="zone"><span>Drop files here or click to browse</span></div><div id="portal"></div>`);
  const zone = doc.getElementById("zone");
  zone.setAttribute("data-applyshortly-ref", "zone");
  const b64 = Buffer.from("%PDF-1.4").toString("base64");
  // Airtable shows the dropped file in a dialog elsewhere on the page, never inside the zone.
  zone.addEventListener("drop", () => {
    doc.getElementById("portal").innerHTML = `<div role="dialog"><button aria-label="View attachment ”Ada_Resume.pdf”"></button><button>Attach file</button></div>`;
  });
  assert.equal((await A.attach("zone", b64, "Ada_Resume.pdf", "application/pdf")).ok, true);
});

test("a div-style dropdown the form mapper skips still reads back the choice it shows", () => {
  const { A, doc } = page(`<div id="d" role="combobox" aria-disabled="true"><div><span>Yes</span></div></div>
    <div id="e" role="combobox" aria-disabled="true"><div><span>Select…</span></div></div>`);
  doc.getElementById("d").setAttribute("data-applyshortly-ref", "d");
  doc.getElementById("e").setAttribute("data-applyshortly-ref", "e");
  assert.equal(A.committedValue("d"), "Yes");
  assert.equal(A.committedValue("d", true), "Yes");
  assert.equal(A.committedValue("e") ?? "", "", "a prompt is no choice");
});

test("a dropdown whose chosen text sits in an aria-hidden wrapper reads back the choice (Airtable)", () => {
  const { A, observe } = page(`
    <div id="lab">Authorized to Call</div>
    <div role="combobox" aria-labelledby="lab id_x" aria-required="true" aria-expanded="false" tabindex="0" data-testid="autocomplete-button"><div><span aria-hidden="true"><span><div><div id="id_x" title="Yes">Yes</div></div></span></span></div></div>
    <div id="lab2">Source</div>
    <div role="combobox" aria-labelledby="lab2" aria-required="false" aria-expanded="false" tabindex="0"><div><span aria-hidden="true"></span></div></div>`);
  const combos = observe().elements.filter((e) => e.role === "combobox");
  const yes = combos.find((e) => /Authorized/.test(e.name));
  assert.equal(yes.value, "Yes");
  assert.equal(A.committedValue(yes.ref), "Yes");
  assert.equal(A.committedValue(yes.ref, true), "Yes");
  const source = combos.find((e) => /Source/.test(e.name));
  assert.equal(source.value, "", "nothing chosen yet");
});

test("a drop counts when the site's upload dialog from an earlier drop already lists the file", async () => {
  const { A, doc } = page(`<div id="zone"><span>Drop files here or click to browse</span></div>
    <div role="dialog"><button aria-label="View attachment ”Ada_Resume.pdf”"></button><button>Attach file</button></div>`);
  doc.getElementById("zone").setAttribute("data-applyshortly-ref", "zone");
  const b64 = Buffer.from("%PDF-1.4").toString("base64");
  assert.equal((await A.attach("zone", b64, "Ada_Resume.pdf", "application/pdf")).ok, true);
  // Without a dialog, a name elsewhere on the page proves nothing.
  const other = page(`<div id="zone"><span>Drop files here</span></div><p>Ada_Resume.pdf was uploaded last year</p>`);
  other.doc.getElementById("zone").setAttribute("data-applyshortly-ref", "zone");
  assert.equal((await other.A.attach("zone", b64, "Ada_Resume.pdf", "application/pdf")).ok, false);
});


test("observe: invisible CAPTCHA containers are not visible challenges", () => {
  const { observe } = page(`<label>Email<input type="email"></label>
    <div class="g-recaptcha" data-size="invisible"></div>
    <div class="h-captcha" data-size="invisible"></div>`);
  assert.deepEqual(observe().blockers, []);
});

test("observe: an hCaptcha container with only hidden frames (Lever, run until submit) is not a challenge; a widget with a box is", () => {
  const frame = (n) => `<iframe title="Widget containing checkbox for hCaptcha security challenge" src="https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha-enclave.html#frame=enclave&n=${n}" style="position: fixed; top: 0; left: 0; width: 100%; height: 100%; visibility: hidden;"></iframe>`;
  const { doc, observe, win } = page(`<label>Email<input type="email"></label><div id="h-captcha" class="h-captcha" data-sitekey="k">${frame(1)}${frame(2)}</div>`);
  const box = doc.querySelector(".h-captcha");
  box.getClientRects = () => [{ width: 640, height: 0 }];
  assert.deepEqual(observe({ checkLayout: true }).blockers, []);
  box.getClientRects = () => [{ width: 304, height: 78 }];
  assert.deepEqual(observe({ checkLayout: true }).blockers, ["captcha"]);
  win.close();
});

test("observe: checkboxes sharing a name under a caption div are one question named by the caption (Lever multiple-select)", () => {
  const box = (v) => `<li><label><input type="checkbox" name="cards[x][field0]" value="${v}" required><span>${v}</span></label></li>`;
  const { observe, win } = page(`<ul><li class="application-question"><div><div class="application-label multiple-select"><div class="text">Have you ever been previously employed by Example Co?<span>✱</span></div></div>
    <div class="application-field required-field"><ul data-qa="checkboxes">${box("No")}${box("Yes - Intern")}${box("Yes - Full Time Employment")}</ul></div></div></li></ul>`);
  const boxes = observe().elements.filter((e) => e.role === "checkbox");
  assert.deepEqual(boxes.map((e) => e.name), ["No", "Yes - Intern", "Yes - Full Time Employment"]);
  assert.ok(boxes.every((e) => /^Have you ever been previously employed by Example Co\?/.test(e.group) && e.required), JSON.stringify(boxes));
  win.close();
});

test("observe: radios sharing a name under a caption div are named by the caption, not their first option (Lever multiple-choice)", () => {
  const r = (v) => `<li><label><input type="radio" name="s[field0]" value="${v}"><span>${v}</span></label></li>`;
  const { observe, win } = page(`<ul><li class="application-question"><div class="application-label multiple-choice"><div class="text">What best describes your gender?</div></div>
    <div class="application-field"><ul data-qa="multiple-choice">${r("Woman")}${r("Man")}${r("Prefer not to disclose")}</ul></div></li></ul>`);
  const radios = observe().elements.filter((e) => e.role === "radio");
  assert.deepEqual(radios.map((e) => e.group), Array(3).fill("What best describes your gender?"));
  win.close();
});

test("holdsTyped reads through masks, separators and case", () => {
  const { A } = page("<input>");
  assert.equal(A.holdsTyped("+91 63818-68258", "+91 6381868258"), true);
  assert.equal(A.holdsTyped("₹19,00,000", "1900000"), true);
  assert.equal(A.holdsTyped("+91 ", "+91 6381868258"), false);
  assert.equal(A.holdsTyped("+90 000 000 03", "+91 9000000003"), false);
  assert.equal(A.holdsTyped("Bengaluru ", "bengaluru"), true);
  assert.equal(A.holdsTyped("", "Ada"), false);
});

test("showsChoice matches the option or the answer, ignoring case and punctuation", () => {
  const { A } = page("<input>");
  assert.equal(A.showsChoice("Bengaluru, India", "bengaluru"), true);
  assert.equal(A.showsChoice("", "Yes"), false);
  assert.equal(A.showsChoice("No", "Yes"), false);
});

test("clickable refuses a final control next to a single field or inside a form, but not a lone link", () => {
  const { A, observe } = page(`
    <form><label for="e">Email</label><input id="e" type="email"><button type="button">Send application</button></form>`);
  const obs = observe();
  assert.equal(A.clickable(byName(obs, "Send application").ref, false), "Submitting is left to you.");
  const lone = page(`<main><h1>Job</h1><button type="button">Next</button></main>`);
  const o2 = lone.observe();
  assert.equal(lone.A.clickable(byName(o2, "Next").ref, false), null);
});

test('a multi-value combobox reports selected chips, not its empty search input', () => {
  const { A, observe } = page(`<form><label for="source">Source</label>
    <div class="select-container"><div class="select__value-container">
      <div class="select__multi-value"><div class="select__multi-value__label">Professional network</div><button type="button" aria-label="Remove Professional network">×</button></div>
      <div><input id="source" role="combobox" aria-haspopup="listbox" aria-expanded="false" value=""></div>
    </div><input type="hidden" name="source" value="network"></div></form>`);
  const source = byName(observe({ extended: true }), 'Source');
  assert.equal(source.value, 'Professional network');
  assert.equal(A.committedValue(source.ref, true), 'Professional network');
});


test("a tag picker reports its retained selections from removable list entries", () => {
  const { A, observe } = page(`<form><label for="skill">Skill Set</label><ul>
    <li><button type="button" aria-label="Remove skill : Python">×</button></li>
    <li><span role="button" aria-label="Remove skill : Docker">×</span></li>
    <li hidden><button type="button" aria-label="Remove skill : Java">×</button></li>
    <li><input id="skill" required></li>
  </ul></form>`);
  const skill = byName(observe({ extended: true }), "Skill Set");
  assert.equal(skill.value, "Python, Docker");
  assert.equal(A.committedValue(skill.ref, true), "Python, Docker");
});

test("agent execution lets clicks through its panel and restores its original pointer events", () => {
  const { A, doc, win } = page('<jobhunt-autofill-panel style="display:block!important"></jobhunt-autofill-panel>');
  const panel = doc.querySelector("jobhunt-autofill-panel");
  panel.attachShadow({ mode: "open" }).innerHTML = '<button style="pointer-events:auto">Chat</button>';
  A.executionState(true);
  assert.equal(panel.style.getPropertyValue("pointer-events"), "none");
  assert.equal(panel.style.getPropertyValue("display"), "block");
  assert.equal(panel.hasAttribute("data-applyshortly-executing"), true);
  A.executionState(true);
  A.executionState(false);
  assert.equal(panel.style.getPropertyValue("pointer-events"), "");
  assert.equal(panel.style.getPropertyValue("display"), "block");
  assert.equal(panel.hasAttribute("data-applyshortly-executing"), false);
  win.close();
});


test("loading the page script again mid-action keeps who edited what and the panel's pointer events", () => {
  // Any frame that navigates (a CAPTCHA widget, say) makes the driver load this script into the form's document again.
  const listeners = [];
  const { A, doc, win } = page('<jobhunt-autofill-panel></jobhunt-autofill-panel><label for="loc">Location</label><input id="loc"><label for="nick">Nickname</label><input id="nick">', undefined, (w) => {
    w.document.addEventListener = (type, handler) => { if (type === "input") listeners.push(handler); };
  });
  const type = (id) => listeners.forEach((handler) => handler({ isTrusted: true, target: doc.getElementById(id) }));
  const edited = (id) => {
    const el = win.JobHuntAgentPage.observe({ checkLayout: false }).elements.find((e) => e.name === (id === "loc" ? "Location" : "Nickname"));
    return win.JobHuntAgentPage.freshState(el.ref).user_edited;
  };
  const panel = doc.querySelector("jobhunt-autofill-panel");
  A.executionState(true);
  win.eval(PAGE_SRC);
  type("loc");
  assert.equal(edited("loc"), false, "the agent's own typing is not the user's edit");
  win.JobHuntAgentPage.executionState(false);
  assert.equal(panel.style.getPropertyValue("pointer-events"), "");
  type("nick");
  assert.equal(edited("nick"), true);
  win.eval(PAGE_SRC);
  assert.equal(edited("nick"), true, "the user's edit stays protected");
  win.close();
});

test("a late change event for text the agent typed is not the user's edit; typing and other controls still count", () => {
  // The browser fires a trusted change when the page moves focus off a box, long after the agent's own typing ended.
  const handlers = { input: [], change: [] };
  const { win, doc } = page('<label for="skill">Skill</label><input id="skill"><label for="note">Note</label><textarea id="note"></textarea><label for="lang">Language</label><select id="lang"><option>English</option><option>Tamil</option></select>', undefined, (w) => {
    w.document.addEventListener = (type, handler) => handlers[type]?.push(handler);
  });
  const fire = (type, id) => handlers[type].forEach((handler) => handler({ type, isTrusted: true, target: doc.getElementById(id) }));
  const edited = (name) => win.JobHuntAgentPage.freshState(byName(win.JobHuntAgentPage.observe({ checkLayout: false }), name).ref).user_edited;
  fire("change", "skill"); fire("change", "note");
  assert.equal(edited("Skill"), false);
  assert.equal(edited("Note"), false);
  fire("input", "skill");
  assert.equal(edited("Skill"), true);
  fire("change", "lang");
  assert.equal(edited("Language"), true);
  win.close();
});

test("a required custom radio group inherits the requirement of its options without AX duplicates", () => {
  const { A, doc, observe, win } = page('<span id="question">Have you built an API?</span><fieldset role="radiogroup" aria-labelledby="question"><div role="radio" aria-checked="false" aria-required="true"><label><input type="radio" name="q" required>Yes</label></div><div role="radio" aria-checked="false" aria-required="true"><label><input type="radio" name="q" required>No</label></div></fieldset>');
  const radios = observe().elements.filter((e) => e.role === "radio");
  assert.ok(radios.length >= 2);
  assert.ok(radios.every((e) => e.required));
  const wrapper = doc.querySelector('[role="radio"]');
  wrapper.getClientRects = () => [{ width: 100, height: 20 }];
  assert.equal(A.describeAccessible(wrapper, "radio", "Yes", radios.map((r) => r.ref)), null);
  win.close();
});


test("matchOption deduplicates options when aria-controls and aria-owns reference the same listbox", () => {
  const { A, observe, win } = page(`
    <label for="notice">Notice period</label>
    <input id="notice" role="combobox" aria-controls="notice_list" aria-owns="notice_list" aria-expanded="true" />
    <ul id="notice_list" role="listbox">
      <li role="option">Available immediately</li>
      <li role="option">1 month</li>
      <li role="option">2 months</li>
    </ul>
  `);
  const combo = observe().elements.find((e) => e.name === "Notice period");
  assert.ok(combo);
  const matched = A.matchOption(combo.ref, "1 month", false, false);
  assert.equal(matched.ok, true);
  assert.equal(matched.text, "1 month");
  win.close();
});

test("Google Places pac-target-input reports popup/expanded/required and formats .pac-item options with comma separation", () => {
  const { A, observe, win } = page(`
    <label for="currentLocation">Current Location</label>
    <input id="currentLocation" class="form-control required pac-target-input" value="Trichy" />
    <div class="pac-container">
      <div class="pac-item"><span class="pac-icon"></span><span class="pac-item-query"><span class="pac-matched">Trichy</span></span><span>Tamil Nadu, India</span></div>
      <div class="pac-item"><span class="pac-icon"></span><span class="pac-item-query"><span class="pac-matched">Teppakulam</span></span><span>Tamil Nadu, India</span></div>
    </div>
  `);
  const obs = observe();
  const loc = obs.elements.find((e) => e.name === "Current Location");
  assert.ok(loc);
  assert.equal(loc.required, true);
  assert.equal(loc.popup, true);
  assert.equal(loc.expanded, true);
  const opt = obs.elements.find((e) => e.role === "option" && e.group === "Current Location");
  assert.equal(opt?.name, "Trichy, Tamil Nadu, India");
  const matched = A.matchOption(loc.ref, "Trichy, Tamil Nadu, India", false, false);
  assert.equal(matched.ok, true);
  assert.equal(matched.text, "Trichy, Tamil Nadu, India");
  // Lazy Google Places: .pac-container created hidden after first focus; re-notifying focus reveals it.
  const pac = win.document.querySelector(".pac-container");
  const inp = win.document.querySelector("#currentLocation");
  pac.style.display = "none";
  inp.focus();
  inp.addEventListener("focus", () => { pac.style.display = "block"; });
  assert.equal(A.pickerOpen(loc.ref, false, true), true);
  assert.equal(pac.style.display, "block");
  win.close();
});

test("when multiple Google Places inputs exist, only the focused input claims expanded and .pac-item options", () => {
  const { observe, win } = page(`
    <label for="cur">Current Location</label>
    <input id="cur" class="pac-target-input" value="Trichy" />
    <label for="pref">Preferred Location</label>
    <input id="pref" class="pac-target-input" value="" />
    <div class="pac-container">
      <div class="pac-item"><span class="pac-icon"></span><span class="pac-item-query">Trichy</span><span>Tamil Nadu, India</span></div>
    </div>
  `);
  win.document.querySelector("#cur").focus();
  const obs = observe();
  const cur = obs.elements.find((e) => e.name === "Current Location");
  const pref = obs.elements.find((e) => e.name === "Preferred Location");
  assert.equal(cur?.expanded, true);
  assert.notEqual(pref?.expanded, true);
  const options = obs.elements.filter((e) => e.role === "option");
  assert.equal(options.length, 1);
  assert.equal(options[0].group, "Current Location");
  win.close();
});

test("shadow DOM form resolves label[for], skips hidden backing controls, reads menu dropdowns and finds submit", () => {
  const { observe, doc, win, A } = page(`<div id="app-host"></div><div role="menu"><div role="menuitem">Indian</div><div role="menuitem">Canadian</div></div>`);
  const sr = doc.getElementById("app-host").attachShadow({ mode: "open" });
  sr.innerHTML = `
    <form>
      <div><div><label for="em-1"><p>What is your email address?<span>*</span></p></label></div>
        <div><input id="em-1" type="text" placeholder="olivia@example.com"></div></div>
      <div><div><label for="nat-1"><p>Nationalities<span>*</span></p></label></div>
        <button id="nat-1" type="button" aria-haspopup="menu" aria-expanded="false"><span></span></button></div>
      <div><div><label for="exp-1"><p>How many years of experience do you have?<span>*</span></p></label></div>
        <button id="exp-1" type="button" role="combobox" aria-expanded="false"><span>-</span></button>
        <select aria-hidden="true" tabindex="-1"><option value="No experience">No experience</option><option value="5+ year">5+ year</option></select></div>
      <div><button type="button" role="checkbox" aria-checked="false" value="on"></button>
        <input aria-hidden="true" tabindex="-1" type="checkbox" value="on">
        <span>I agree to the terms and conditions</span></div>
      <button type="submit">Apply now</button>
    </form>`;
  const obs = observe();
  const email = byName(obs, "What is your email address?");
  assert.equal(email?.role, "textbox");
  assert.equal(email?.required, true);
  assert.equal(byName(obs, "olivia@example.com"), undefined);

  const nat = byName(obs, "Nationalities");
  assert.equal(nat?.role, "combobox");
  assert.equal(nat?.required, true);
  const natOpts = plain(A.visibleOptions(nat.ref, false).map((o) => o.text));
  assert.deepEqual(natOpts, ["Indian", "Canadian"]);

  const exp = byName(obs, "How many years of experience do you have?");
  assert.equal(exp?.role, "combobox");
  assert.equal(exp?.required, true);
  assert.deepEqual(exp?.options, ["No experience", "5+ year"]);
  assert.equal(byName(obs, "-"), undefined);
  assert.equal(obs.elements.filter((e) => e.role === "select").length, 0);

  const checkboxes = obs.elements.filter((e) => e.role === "checkbox");
  assert.equal(checkboxes.length, 1);
  assert.equal(checkboxes[0].name, "I agree to the terms and conditions");

  // content.ts calls collectFields(document) and findSubmitButton(document, fields) directly.
  const collected = win.JobHuntFill.collectFields(doc, { checkLayout: false });
  assert.equal(collected.length, 4);
  const submit = win.JobHuntFill.findSubmitButton(doc, collected, { checkLayout: false });
  assert.equal(submit?.textContent?.trim(), "Apply now");
  win.close();
});

test("a click on a hidden radio's label counts as landing on the radio", () => {
  // LinkedIn Easy Apply: the radio is opacity 0 and has no size; the drawn circle is its empty label[for].
  const { A, doc, win, observe } = page(`<fieldset><legend>Notice period</legend><input type="radio" id="r1" name="n" style="opacity:0"><label for="r1"></label><span>1 month</span></fieldset><p id="other">Elsewhere</p>`);
  const radio = doc.querySelector("#r1"), label = doc.querySelector("label"), other = doc.querySelector("#other");
  radio.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
  label.getBoundingClientRect = () => ({ left: 10, top: 100, right: 30, bottom: 120, width: 20, height: 20 });
  const ref = observe().elements.find((e) => e.role === "radio").ref;
  const b = plain(A.box(ref));
  assert.deepEqual([b.x, b.y], [20, 110]);
  doc.elementFromPoint = () => label;
  assert.equal(A.hitTest(b.x, b.y, ref), true);
  doc.elementFromPoint = () => other;
  assert.equal(A.hitTest(b.x, b.y, ref), false);
  assert.ok(win);
});

test("a control inside the window but below a scrolling modal body is scrolled into view", () => {
  const { A, doc, win, observe } = page(`<div id="body" style="overflow-y:auto"><label for="e">Email</label><select id="e"><option>a@example.com</option></select></div>`);
  win.innerHeight = 686; win.innerWidth = 1470;
  const body = doc.querySelector("#body"), select = doc.querySelector("#e");
  Object.defineProperty(body, "scrollHeight", { value: 900 });
  Object.defineProperty(body, "clientHeight", { value: 476 });
  body.getBoundingClientRect = () => ({ left: 335, top: 82, right: 1135, bottom: 558, width: 800, height: 476 });
  // Inside the window (686 high) but under the modal body's visible edge (558).
  select.getBoundingClientRect = () => ({ left: 360, top: 584, right: 1110, bottom: 616, width: 750, height: 32 });
  let scrolled = 0;
  select.scrollIntoView = () => { scrolled++; };
  const ref = observe().elements.find((e) => e.role === "combobox" || e.name === "Email").ref;
  A.box(ref);
  assert.equal(scrolled, 1);
  // Once it is inside the modal body's visible area it stays put.
  select.getBoundingClientRect = () => ({ left: 360, top: 300, right: 1110, bottom: 332, width: 750, height: 32 });
  A.box(ref);
  assert.equal(scrolled, 1);
});

// LinkedIn Easy Apply (captured 2026-12-03): each radio's aria-label repeats the question, and its own text sits in a
// label beside it; a date row's Month and Year dropdowns have no label at all.
test("observe: radios are named by their own row, and an unlabeled dropdown by its prompt option", () => {
  const { observe } = page(`<form>
    <fieldset><legend>Are you comfortable commuting?</legend>
      <div><input type="radio" name="c" id="cy" aria-label="Are you comfortable commuting?"><label for="cy">Yes</label></div>
      <div><input type="radio" name="c" id="cn" aria-label="Are you comfortable commuting?"><span>No</span></div>
    </fieldset>
    <div><span>From</span>
      <div><select><option value="">Month</option><option>January</option></select></div>
      <div><select><option value="">Year</option><option>2020</option></select></div>
    </div>
  </form>`);
  const els = observe().elements;
  assert.deepEqual(els.filter((e) => e.role === "radio").map((e) => e.name), ["Yes", "No"]);
  const selects = els.filter((e) => e.role === "select");
  assert.equal(selects.length, 2);
  for (const s of selects) assert.ok(s.name, "every dropdown has a name");
});

test("aria-autocomplete=list input without role=combobox reports popup, focuses as popup, and resolves suggestions", () => {
  const { A, observe, win } = page(`<form>
    <div>
      <p>Location (city)*</p>
      <input id="loc" data-testid="typeahead-input" autocomplete="off" placeholder="Enter city or location" aria-autocomplete="list" value="Tiruchirappalli" />
      <ul role="listbox">
        <li role="option">Tiruchirappalli, Tamil Nadu, India</li>
        <li role="option">Bengaluru, Karnataka, India</li>
      </ul>
    </div>
  </form>`);
  const loc = observe().elements.find((e) => e.name === "Location (city)");
  assert.ok(loc);
  assert.equal(loc.popup, true);
  const focus = plain(A.focusForTyping(loc.ref));
  assert.equal(focus.ok, true);
  assert.equal(focus.popup, true);
  assert.equal(plain(A.typedSuggestion(loc.ref, "Tiruchirappalli, Tamil Nadu, India", false, false)).ok, true);
  assert.equal(plain(A.typedSuggestion(loc.ref, "Tiruchirappalli", false, true)).text, "Tiruchirappalli, Tamil Nadu, India");
  win.close();
});

test("observation reports visible custom validation on a populated phone field", () => {
  const { doc, observe } = page(`<form>
    <div><div><input type="tel" aria-label="Mobile" value="555 010 0199"></div>
      <span class="field-error">Please enter a valid Mobile.</span></div>
    <div><input aria-label="Name" value="Alex"><span class="field-error" hidden>Enter a name.</span></div>
  </form>`);
  const mobile = byName(observe(), "Mobile");
  assert.equal(mobile.invalid, true);
  assert.equal(mobile.error, "Please enter a valid Mobile.");
  assert.equal(byName(observe(), "Name").invalid, false);
  doc.querySelector(".field-error").hidden = true;
  assert.equal(byName(observe(), "Mobile").invalid, false);
});

test("attach and state succeed when onChange clears input.files and renders a file chip", async () => {
  const { doc, A, observe } = page(`<form>
    <div id="wrap">
      <label for="r">Candidate Resume *</label>
      <div id="slot" role="button">Drop your file here</div>
      <input id="r" type="file" style="display:none">
    </div>
  </form>`);
  const input = doc.getElementById("r");
  input.addEventListener("change", () => {
    const file = input.files[0];
    if (!file) return;
    doc.getElementById("slot").innerHTML = `<span>${file.name}</span><button type="button" aria-label="Remove file"><svg></svg></button>`;
    input.chosen = [];
  });
  const ref = byName(observe(), "Candidate Resume").ref;
  const b64 = Buffer.from("%PDF-1.4").toString("base64");
  assert.deepEqual(plain(await A.attach(ref, b64, "Ada_Resume.pdf", "application/pdf")), { ok: true, value: "Ada_Resume.pdf" });
  assert.deepEqual(plain(A.state(ref)), { value: "Ada_Resume.pdf" });
  assert.equal(byName(observe(), "Candidate Resume").value, "Ada_Resume.pdf");
});


/** A tag picker whose suggestions are role-less to the picker and named "Add skill : X" for screen readers, showing only "X". */
const skillPicker = `<form><label for="skill">Skill Set</label><input id="skill" required><ul id="list"></ul></form>`;
const suggest = (doc, ...names) => { doc.querySelector("#list").innerHTML = names.map((n) => `<li role="button" tabindex="0" aria-label="Add skill : ${n}">${n}</li>`).join(""); };

test("matchOption takes a suggestion by the text the user sees when its accessible name says more", () => {
  const { A, doc, observe } = page(skillPicker);
  const skill = byName(observe(), "Skill Set");
  A.noteShown(false);
  suggest(doc, "Python", "python", "python programming");
  const seen = plain(A.matchOption(skill.ref, "Python", false));
  assert.equal(seen.ok, true);
  assert.equal(seen.text, "Python");
  assert.equal(A.matchOption(skill.ref, "Add skill : python", false).ok, true);
  assert.equal(A.matchOption(skill.ref, "Pytho", false).ok, false);
});

test("suggestions left open by typing are still the field's options when the pick comes next", () => {
  const { A, doc, observe } = page(skillPicker + '<form><label for="city">City</label><input id="city"></form>');
  const skill = byName(observe(), "Skill Set");
  A.noteShown(false, skill.ref); // typed
  suggest(doc, "Python", "python");
  A.noteShown(false, skill.ref); // the pick starts with the list already open
  assert.equal(A.matchOption(skill.ref, "Python", false).ok, true);
  // A finished pick or another field starts from what the page shows now.
  A.noteShown(false, skill.ref);
  assert.equal(A.matchOption(skill.ref, "Python", false).ok, false);
  suggest(doc, "Docker", "docker");
  A.noteShown(false, byName(observe(), "City").ref);
  assert.equal(A.matchOption(byName(observe(), "City").ref, "Docker", false).ok, false);
});

test("a single role-less suggestion is picked on its own text, not on the wide box around it", () => {
  const { A, doc, observe } = page(skillPicker);
  const skill = byName(observe(), "Skill Set");
  A.noteShown(false, skill.ref);
  suggest(doc, "FastAPI");
  const only = plain(A.typedSuggestion(skill.ref, "FastAPI", false, false));
  assert.equal(only.ok, true);
  assert.equal(doc.querySelector(`[data-applyshortly-ref="${only.ref}"]`)?.tagName, "LI");
  assert.equal(A.typedSuggestion(skill.ref, "Fast", false, false).ok, false);
});
