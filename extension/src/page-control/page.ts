// The in-frame half of the form agent. The background service worker injects fill.js and this
// file into an isolated world of every frame through the debugger, then calls these functions:
// observe() describes the frame's form, the rest locate elements for trusted clicks and typing.
// Pure DOM logic with no chrome.* calls, so test/agent-page.test.mjs runs it in jsdom.
//
// It never submits: clicks come from the background only after the platform's policy has
// vetted them, and it refuses a click on the final submit button itself (clickable()).

(() => {
  const F = globalThis.JobHuntFill;
  const exactOption = (options, answer) => {
    const matches = options.filter((option) => String(option.text) === String(answer));
    return matches.length === 1 ? matches[0] : null;
  };

  // Kept on the document, not in this copy of the script: the driver loads the script again whenever any frame navigates
  // (a CAPTCHA widget, say). A copy with its own state took the agent's typing for the user's edit, and forgot real edits.
  const tracking = (globalThis.__applyshortlyTracking ??= (() => {
    const state = { userEdited: new WeakSet(), executing: false, passedPanels: new Map() };
    // A person's typing always sends "input". A text box's "change" can come much later, when the page moves focus off
    // what the agent typed, so on its own it says nothing about who wrote the text.
    const lateChange = (event) => event.type === "change" && Boolean(event.target?.matches?.(
      'textarea, input:not([type=checkbox], [type=radio], [type=file], [type=range], [type=color])'));
    const trackEdit = (event) => {
      if (!state.executing && !lateChange(event) && event.isTrusted && event.target?.nodeType === 1) state.userEdited.add(event.target);
    };
    document.addEventListener("input", trackEdit, true);
    document.addEventListener("change", trackEdit, true);
    return state;
  })());
  const { userEdited, passedPanels } = tracking;
  const REF = "data-applyshortly-ref";
  const PANEL_TAG = "JOBHUNT-AUTOFILL-PANEL";
  // Visible challenges only (same list as the platform's services/apply/blockers.py).
  const CAPTCHA = [
    "iframe[src*='recaptcha/api2/bframe']",
    "iframe[src*='recaptcha'][title*='challenge' i]",
    "iframe[src*='hcaptcha.com'][title*='challenge' i]",
    ".g-recaptcha:not([data-size='invisible'])",
    ".h-captcha:not([data-size='invisible'])",
    "iframe[src*='challenges.cloudflare.com']",
    "input:not([type='hidden'])[name='captcha' i]",
    "input:not([type='hidden'])[id='captcha' i]",
  ];
  const LOGIN_URL = /\/(login|signin|sign_in|sign-in)\b|\/auth\//i;
  const BUTTONS = 'button, input[type=submit], input[type=button], [role="button"], [role="tab"], [role="link"]';
  // Links worth showing: the rest of a careers site's navigation is noise for the planner.
  const ACTION_LINK = /apply|next|continue|review|upload|attach|add |add$|accept|agree|close|dismiss|got it|start|resume|\bcv\b|cookie|skip/i;
  // English, then French, Spanish/Portuguese, German, Italian and Dutch words that only send a
  // form. "Apply" words (postuler, bewerben) stay out: on a job page they open the form.
  const FINAL = /\b(submit|send)\b|\bsend (my )?application\b|\bfinish\b|\bcomplete (my )?application\b|\b(envoyer|soumettre|valider|enviar|submeter|absenden|abschicken|einreichen|invia|inviare|verzenden|versturen|indienen)\b/i;
  const EXTRA_TEXT = 'input[type=date], input[type=month], input[type=time], input[type=datetime-local], input[type=week], [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]';
  const MAX_ELEMENTS = 300;
  const MAX_TEXT = 6000;

  const clean = (s) => F.cleanLabel(s ?? "");
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

  const rootOf = (el) => {
    const r = el?.getRootNode?.();
    return r && typeof r.querySelector === "function" ? r : el?.ownerDocument ?? document;
  };
  const byId = (el, id) => {
    if (!el || !id) return null;
    const r = rootOf(el);
    return r.getElementById?.(id) ?? r.querySelector?.(`[id="${CSS.escape(id)}"]`) ?? el.ownerDocument?.getElementById?.(id) ?? null;
  };

  /** The document plus every open shadow root in it, so web-component forms are seen too. */
  function roots(doc) {
    const out = [doc];
    for (let i = 0; i < out.length; i++) {
      for (const el of out[i].querySelectorAll("*")) {
        if (el.shadowRoot && el.tagName !== PANEL_TAG) out.push(el.shadowRoot);
      }
    }
    return out;
  }

  function isVisible(el, checkLayout) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement ?? n.getRootNode?.().host) {
      if (n.hidden || n.tagName === PANEL_TAG) return false;
      const style = n.ownerDocument.defaultView?.getComputedStyle(n);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    }
    return !checkLayout || el.getClientRects().length > 0;
  }

  function nextRef() {
    globalThis.__applyshortlyRefSeq = (globalThis.__applyshortlyRefSeq ?? 0) + 1;
    return String(globalThis.__applyshortlyRefSeq);
  }

  function refOf(el) {
    let ref = el.getAttribute(REF);
    if (!ref) {
      ref = nextRef();
      el.setAttribute(REF, ref);
    }
    return ref;
  }

  function find(ref) {
    for (const root of roots(document)) {
      const el = root.querySelector(`[${REF}="${String(ref).replace(/["\\]/g, "")}"]`);
      if (el) return el;
    }
    return null;
  }

  function contains(scope, el) {
    for (let n = el; n; n = n.parentNode ?? n.host) {
      if (n === scope) return true;
    }
    return false;
  }

  /** The open modal (LinkedIn Easy Apply, "Apply" pop-ups): the agent then works inside it only. */
  function activeDialog(doc, checkLayout) {
    const dialogs = roots(doc)
      .flatMap((r) => [...r.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]')])
      .filter((d) => isVisible(d, checkLayout) && d.querySelector("input, select, textarea, button, [role=button]"));
    return dialogs.at(-1) ?? null;
  }

  /**
   * The part of the window an element can show in: the viewport cut down by every ancestor that scrolls its content
   * (a modal's scrolling body, a sidebar list). A control can sit inside the window yet below such a box's visible edge,
   * where a click at its centre lands on the box's frame or footer instead.
   */
  function visibleArea(el) {
    const win = el.ownerDocument.defaultView;
    const area = { top: 0, left: 0, bottom: win.innerHeight, right: win.innerWidth };
    const up = (node) => node.parentElement ?? (node.parentNode?.host || null);
    for (let p = up(el); p && p !== el.ownerDocument.body && p !== el.ownerDocument.documentElement; p = up(p)) {
      const cs = win.getComputedStyle?.(p);
      if (!cs) break;
      const r = p.getBoundingClientRect();
      if (/auto|scroll|overlay/.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 2) {
        area.top = Math.max(area.top, r.top);
        area.bottom = Math.min(area.bottom, r.bottom);
      }
      if (/auto|scroll|overlay/.test(cs.overflowX) && p.scrollWidth > p.clientWidth + 2) {
        area.left = Math.max(area.left, r.left);
        area.right = Math.min(area.right, r.right);
      }
      if (cs.position === "fixed") break; // nothing above a fixed box scrolls it
    }
    return area;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect?.();
    if (!r || (!r.width && !r.height)) return true; // no layout (tests) or hidden file inputs
    const a = visibleArea(el);
    return r.bottom > a.top && r.right > a.left && r.top < a.bottom && r.left < a.right;
  }

  function buttonText(el) {
    return clean(el.getAttribute("aria-label") || (el.tagName === "INPUT" ? el.value : el.textContent) || el.getAttribute("title"));
  }

  /** The ARIA state a control declares: pressed, selected, expanded. A missing attribute is not "false". */
  function ariaState(el) {
    const out = {};
    for (const [key, attr] of [["pressed", "aria-pressed"], ["selected", "aria-selected"], ["expanded", "aria-expanded"]]) {
      const value = el.getAttribute?.(attr);
      if (value === "true" || value === "false") out[key] = value === "true";
    }
    return out;
  }

  /** Selected chips belong to this one combobox, not its empty or transient search input. */
  function selectedChips(el) {
    if (!el.matches?.('input[role="combobox"]')) return '';
    for (let box = el.parentElement, depth = 0; box && depth < 6 && !box.matches('form, body, html'); box = box.parentElement, depth++) {
      if (box.querySelectorAll('input[role="combobox"], select').length > 1) break;
      const labels = [...box.querySelectorAll('[class*="multi-value__label" i], [class*="multiValueLabel" i]')]
        .map((label) => clean(label.textContent)).filter(Boolean);
      if (labels.length) return [...new Set(labels)].join(', ');
    }
    return '';
  }

  function base(el, extra) {
    const picked = selectedChips(el);
    return {
      ref: refOf(el),
      in_viewport: inViewport(el),
      disabled: Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true",
      ...ariaState(el),
      ...extra,
      ...(picked ? { value: clip(picked, 2000) } : {}),
    };
  }

  function invalidInfo(field) {
    const invalid = F.isInvalid(field);
    return invalid ? { invalid, error: clip(F.invalidReason(field) || "", 300) || null } : { invalid: false };
  }

  const GENERIC_UPLOAD = /^(?:attach|upload|choose|browse|select|add)(?: a| your)?(?: file| document| resume| cv)?s?\W*$/i;

  /**
   * A file input whose own label is only its button ("Attach") is named by the group around it
   * ("Resume/CV *", "Cover Letter"): Greenhouse puts one such button per document, so the button
   * text alone cannot tell the résumé from the cover letter.
   */
  function uploadGroupLabel(el, label) {
    if (label && !GENERIC_UPLOAD.test(label.trim())) return { name: label, required: false };
    const group = el.closest('[role="group"][aria-labelledby], fieldset');
    const ids = group?.getAttribute?.("aria-labelledby");
    const text = ids
      ? ids.split(/\s+/).map((id) => byId(el, id)?.textContent ?? "").join(" ")
      : group?.querySelector?.("legend")?.textContent ?? "";
    const name = clip(clean(text), 500);
    return name ? { name, required: /\*\s*$/.test(text.trim()) } : { name: label, required: false };
  }

  const ATTACHED_FILE = /^[^\\/\n]{1,200}\.(?:pdf|docx?|rtf|txt|odt|pages)$/i;
  const REMOVE_FILE = /^(?:remove|delete|clear)\b/i;

  // Some ATSs keep an empty replacement input after an upload; delegate to dom.ts so agent and panel agree.
  const uploadedFileName = (input) => F.uploadedFileName(input);

  /**
   * An upload whose input the site took away once the file was attached: Greenhouse replaces
   * "Attach" and its <input type=file> with the file's name and a "Remove file" button. The group
   * is still that upload, now holding the file, so it is reported under the same name.
   */
  function attachedUploadElements(root, scope, checkLayout) {
    const out = [];
    for (const group of root.querySelectorAll('[role="group"][aria-labelledby], fieldset')) {
      if ((scope && !contains(scope, group)) || !isVisible(group, checkLayout) || group.querySelector("input[type=file]")) continue;
      const removers = [...group.querySelectorAll('button, [role="button"]')].filter((b) => REMOVE_FILE.test(buttonText(b)));
      if (removers.length !== 1) continue;
      const shown = [...group.querySelectorAll("p, span, a, div")]
        .map((n) => (n.children.length ? "" : clean(n.textContent)))
        .filter((t) => ATTACHED_FILE.test(t));
      const named = uploadGroupLabel(group, "");
      if (shown.length !== 1 || !named.name) continue;
      out.push(base(group, { role: "file", name: named.name, value: clip(shown[0], 300), required: named.required || group.getAttribute("aria-required") === "true", in_viewport: true }));
    }
    return out;
  }

  /** Field → observation elements: one per input, or one per option for radio groups. */
  function fieldElements(field) {
    const { el } = field;
    const label = clip(clean(field.label), 500);
    const required = Boolean(field.required || field.options?.some((o) => o.el.required || o.el.getAttribute("aria-required") === "true" || o.el.querySelector?.('input[required], input[aria-required="true"]')));
    // A phone number box and its country selector share the number's label as their group, so the
    // platform can treat them as one phone answer while each keeps its own element.
    const phone = field.phoneCountry ? field.label : field.phoneFor?.label;
    const group = phone ? { group: clip(clean(phone), 500) } : {};
    if (field.kind === "text") {
      const rich = el.hasAttribute("contenteditable");
      const role = el.tagName === "TEXTAREA" || rich ? "textarea" : "textbox";
      // A search-style combobox (react-select) keeps its input empty and shows the pick beside it.
      const picked = el.value ? "" : F.widgetPick(el);
      const cap = Number.isInteger(el.maxLength) && el.maxLength > 0 && el.maxLength < 1_000_000 ? { text_limit: el.maxLength } : {};
      // What the box accepts: its input mode and pattern say "digits only" for a phone beside a
      // country selector, which a "+91 …" value would be refused by.
      const mode = el.inputMode ? { input_mode: clip(el.inputMode, 20) } : {};
      const pat = el.getAttribute?.("pattern") ? { pattern: clip(el.getAttribute("pattern"), 200) } : {};
      return [base(el, { role, name: label, input_type: rich ? "richtext" : el.type || "text", value: clip(rich ? clean(F.textValue(el)) : el.value || picked || "", 2000), required,
        ...(el.matches('[role="combobox"], .pac-target-input, [aria-autocomplete="list"], [aria-autocomplete="both"]') ? { popup: true } : {}), ...group, ...cap, ...mode, ...pat, ...invalidInfo(field) })];
    }
    if (field.kind === "select") {
      const chosen = el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      const value = field.phoneFor ? F.countryText(field) : F.isEmpty(field) ? "" : clean(chosen?.text);
      // Up to 300 options: a country or phone-code list has ~240 and India / United States sit past 100 (the model sees 15 and searches the rest).
      return [base(el, { role: "select", name: label, value, required, ...group, options: field.options.filter((o) => !F.isPlaceholderOption(o.text)).slice(0, 300).map((o) => clip(o.text, 500)), ...invalidInfo(field) })];
    }
    if (field.kind === "radio") {
      return field.options.map((o) => base(o.el, {
        role: "radio",
        name: clip(o.text, 500),
        group: label,
        checked: field.aria ? o.el.getAttribute(field.pressed ? "aria-pressed" : "aria-checked") === "true" : Boolean(o.el.checked),
        required,
        ...invalidInfo(field),
      }));
    }
    if (field.kind === "checkbox") {
      if (field.options) {
        return field.options.map((o) => base(o.el, {
          role: "checkbox",
          name: clip(o.text, 500),
          group: label,
          checked: o.el.getAttribute("role") === "checkbox" ? o.el.getAttribute("aria-checked") === "true" : Boolean(o.el.checked),
          required,
        }));
      }
      const checked = el.getAttribute("role") === "checkbox" ? el.getAttribute("aria-checked") === "true" : Boolean(el.checked);
      return [base(el, { role: "checkbox", name: label, checked, required })];
    }
    if (field.kind === "file") {
      const named = uploadGroupLabel(el, label);
      return [base(el, { role: "file", name: named.name, value: uploadedFileName(el), required: required || named.required, in_viewport: true })];
    }
    if (field.kind === "dropdown") {
      const options = listedOptions(el).slice(0, 100).map((t) => clip(t, 500));
      return [base(el, { role: "combobox", name: label, value: clip(field.phoneFor ? F.countryText(field) : F.dropdownValue(field), 2000), required, options, ...group, ...invalidInfo(field) })];
    }
    return [];
  }

  /** The listbox(es) a dropdown names in aria-controls / aria-owns. */
  function ownedLists(el) {
    const doc = el.ownerDocument;
    const active = doc.activeElement === el || el.getRootNode?.()?.activeElement === el;
    const pac = el.classList?.contains("pac-target-input") && (active || doc.querySelectorAll(".pac-target-input").length === 1)
      ? [...doc.querySelectorAll(".pac-container")] : [];
    return [...new Set([
      ...["aria-controls", "aria-owns"]
        .map((a) => el.getAttribute(a))
        .filter(Boolean)
        .flatMap((ids) => ids.split(/\s+/))
        .map((id) => byId(el, id))
        .filter(Boolean),
      ...pac,
    ])];
  }

  /** Google Places lazily creates .pac-container after the first focus; if predictions arrived while hidden and the input is focused, re-notify focus so Google Places reveals the list. */
  function revealPacLists(el, lists) {
    if (!el.classList?.contains("pac-target-input")) return;
    if (el.ownerDocument?.activeElement !== el) return;
    if (lists.some((list) => list.classList?.contains("pac-container") && list.style?.display === "none" && list.querySelector(".pac-item"))) {
      const FocusEvt = el.ownerDocument.defaultView?.FocusEvent ?? Event;
      el.dispatchEvent(new FocusEvt("focus"));
    }
  }

  /** Answers without "-None-"/"Select…" entries or repeats. */
  function answerTexts(texts) {
    return [...new Set(texts.map(clean))].filter((t) => !F.isPlaceholderOption(t));
  }

  /**
   * A closed dropdown's options when the page keeps them in its listbox (Zoho Recruit's month and
   * year lists, or any list after its first opening). Empty when they only exist while open.
   */
  function listedOptions(el) {
    const options = ownedLists(el).flatMap((list) => [...list.querySelectorAll('[role="option"]')]);
    if (options.length) {
      return answerTexts(options.filter((o) => o.getAttribute("aria-disabled") !== "true").map((o) => o.getAttribute("aria-label") || o.textContent));
    }
    const backing = el.matches?.('[role="combobox"]')
      ? el.parentElement?.querySelector?.(':scope > select[aria-hidden="true"][tabindex="-1"]')
      : null;
    if (backing) {
      return answerTexts([...backing.options].filter((o) => o.value !== "" && !o.disabled).map((o) => o.textContent));
    }
    return [];
  }

  /** Date/time inputs and rich-text editors, which fill.js leaves to the user. */
  function extraTextElements(root, scope, checkLayout) {
    return [...root.querySelectorAll(EXTRA_TEXT)]
      .filter((el) => (!scope || contains(scope, el)) && isVisible(el, checkLayout) && !el.disabled && !el.readOnly)
      .map((el) => {
        const rich = el.isContentEditable || el.hasAttribute("contenteditable");
        return base(el, {
          role: rich ? "textarea" : "textbox",
          name: clip(F.labelOf(el), 500),
          input_type: rich ? "richtext" : el.type,
          value: clip(rich ? clean(el.textContent) : el.value ?? "", 2000),
          required: el.required || el.getAttribute("aria-required") === "true",
        });
      });
  }

  function buttonElements(root, scope, checkLayout) {
    const out = [];
    for (const el of root.querySelectorAll(BUTTONS)) {
      if ((scope && !contains(scope, el)) || !isVisible(el, checkLayout) || el.closest?.("label")) continue;
      const name = clip(buttonText(el), 200);
      if (!name || el.type === "reset") continue;
      const submitType = el.matches("button[type=submit], input[type=submit]") || (el.tagName === "BUTTON" && !el.getAttribute("type") && el.form);
      out.push(base(el, { role: "button", name, submit_like: Boolean(submitType) || FINAL.test(name), ...choiceInfo(el) }));
    }
    for (const el of root.querySelectorAll("a[href]")) {
      if ((scope && !contains(scope, el)) || !isVisible(el, checkLayout) || el.matches(BUTTONS)) continue;
      const name = clip(buttonText(el), 200);
      if (!name || name.length > 60 || !(scope || ACTION_LINK.test(name))) continue;
      out.push(base(el, { role: "link", name }));
    }
    return out;
  }

  const CHOICE_STATE = ["aria-pressed", "aria-checked", "aria-selected"];

  /**
   * A button that is one choice among a few siblings (a Yes/No pair, a pill group): the question
   * it answers and whether that is required. Site-independent: 2 to 6 siblings that declare the same
   * ARIA state, under one label. Nothing is returned for a lone toggle or an ordinary button.
   */
  function choiceInfo(el) {
    const attr = CHOICE_STATE.find((a) => el.hasAttribute?.(a));
    const parent = el.parentElement;
    if (!attr || !parent) return {};
    const members = [...parent.children].filter((n) => n.hasAttribute?.(attr));
    if (members.length < 2 || members.length > 6) return {};
    let label = "";
    let required = false;
    for (let node = parent, depth = 0; node && node !== document.body && depth < 4 && !label; node = node.parentElement, depth++) {
      const ids = node.getAttribute?.("aria-labelledby");
      const named = ids ? ids.split(/\s+/).map((id) => byId(node, id)?.textContent ?? "").join(" ") : node.getAttribute?.("aria-label") || "";
      const prior = [...(node.parentElement?.children ?? [])].slice(0, [...(node.parentElement?.children ?? [])].indexOf(node)).reverse();
      const heading = node.matches?.("fieldset") ? node.querySelector("legend") : prior.find((n) => n.matches?.("label, legend, h1, h2, h3, h4, h5, h6, p, [class*=title i], [class*=label i], [class*=question i]") && !n.querySelector?.("button, input, select, textarea"));
      const raw = String(named || heading?.textContent || "");
      label = clean(raw);
      if (label) {
        // cleanLabel drops the trailing asterisk, so the requirement is read from the raw text.
        required = node.getAttribute?.("aria-required") === "true" || /\*\s*$/.test(raw.trim()) || /required/i.test(`${heading?.className ?? ""} ${node.className ?? ""}`) || Boolean(heading?.querySelector?.('[class*=required i], [aria-label*=required i]'));
      }
    }
    return label && label.length <= 500 ? { group: label, required } : {};
  }

  /**
   * Interactive controls the field mapper and the button pass do not cover, taken by ARIA role the way
   * Playwright's snapshot does: switches, sliders, steppers, menu items and any other pressed toggle.
   * Added as extra elements; nothing the mapper already found is replaced.
   */
  function genericElements(root, scope, checkLayout) {
    const selector = '[role="switch"], [role="slider"], [role="spinbutton"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="treeitem"], [aria-pressed]:not(button):not([role="button"]):not([role="radio"])';
    const out = [];
    for (const el of root.querySelectorAll(selector)) {
      if ((scope && !contains(scope, el)) || !isVisible(el, checkLayout) || el.closest?.("label") || (el.matches("input") && el.type === "hidden")) continue;
      const role = el.getAttribute("role") || "button";
      const name = clip(buttonText(el) || clean(F.labelOf(el)), 300);
      if (!name) continue;
      const checked = el.hasAttribute("aria-checked") ? { checked: el.getAttribute("aria-checked") === "true" } : {};
      const value = ["slider", "spinbutton"].includes(role) ? { value: clip(String(el.value ?? el.getAttribute("aria-valuenow") ?? el.getAttribute("aria-valuetext") ?? ""), 100) } : {};
      out.push(base(el, { role, name, ...checked, ...value, required: el.getAttribute("aria-required") === "true", ...choiceInfo(el) }));
    }
    return out;
  }

  function blockers(doc, checkLayout, isTop) {
    const found = [];
    // A challenge counts only when it takes up space on screen: an invisible widget's container (Lever's .h-captcha holds only
    // hidden, fixed-position frames until submit) has a layout box of zero height. Same rule as Playwright's isVisible (server precheck).
    const shown = (el) => isVisible(el, checkLayout) && (!checkLayout || [...el.getClientRects()].some((r) => r.width > 0 && r.height > 0));
    if (CAPTCHA.some((sel) => [...doc.querySelectorAll(sel)].some(shown))) found.push("captcha");
    const password = roots(doc).some((r) => [...r.querySelectorAll("input[type=password]")].some((el) => isVisible(el, checkLayout)));
    if (password || (isTop && LOGIN_URL.test(new URL(doc.location?.href ?? "about:blank").pathname))) found.push("login");
    return found;
  }

  function pageText(scope, checkLayout) {
    const nodes = [...scope.querySelectorAll('h1, h2, h3, legend, label, p, [role="heading"], [role="alert"], [aria-live], .error, [class*="error-message" i]')];
    const parts = [];
    for (const n of nodes) {
      if (!isVisible(n, checkLayout)) continue;
      const t = clean(n.textContent);
      if (t && t.length <= 500 && !parts.includes(t)) parts.push(t);
    }
    return clip(parts.join(" | "), MAX_TEXT);
  }

  function errors(scope, checkLayout) {
    return [...scope.querySelectorAll('[role="alert"], .error-message, .invalid-feedback')]
      .filter((n) => isVisible(n, checkLayout))
      .map((n) => clip(clean(n.textContent), 300))
      .filter(Boolean)
      .slice(0, 10);
  }

  /**
   * This frame's view for the planner. isTop: the tab's main frame (URL-based sign-in detection,
   * scroll position). Elements of an open modal only, when one is open.
   */
  /**
   * Visible but disabled controls (State unlocks only after Country is chosen). collectFields
   * skips them, so list them here with disabled: true: the planner should expect them to
   * enable after another answer, not conclude they are missing.
   */
  function disabledElements(root, scope, checkLayout) {
    const out = [];
    const SELECTOR = 'input:not([type=hidden]):not([type=radio]):not([type=checkbox]):not([type=file]), textarea, select, [role="combobox"], [aria-haspopup="listbox"]';
    for (const el of root.querySelectorAll(SELECTOR)) {
      if ((scope && !contains(scope, el)) || !isVisible(el, checkLayout)) continue;
      if (!el.disabled && el.getAttribute("aria-disabled") !== "true") continue;
      const label = clip(clean(F.labelOf(el)), 500);
      if (!label) continue;
      out.push(base(el, {
        role: el.tagName === "SELECT" ? "select" : el.matches('[role="combobox"], [aria-haspopup="listbox"]') ? "combobox" : "textbox",
        name: label,
        value: "",
        required: F.isRequired(el),
      }));
    }
    return out;
  }

  const hiddenPanels = new Map();
  function snapshotState(hidden) {
    if (hidden) {
      for (const panel of document.querySelectorAll("jobhunt-autofill-panel")) {
        if (!(panel instanceof HTMLElement)) continue;
        if (!hiddenPanels.has(panel)) hiddenPanels.set(panel, [panel.style.getPropertyValue("visibility"), panel.style.getPropertyPriority("visibility")]);
        panel.style.setProperty("visibility", "hidden", "important");
      }
    } else {
      for (const [panel, [value, priority]] of hiddenPanels) {
        if (value) panel.style.setProperty("visibility", value, priority);
        else panel.style.removeProperty("visibility");
      }
      hiddenPanels.clear();
    }
  }

  // While an action runs the panel stays visible but lets the pointer through, so a click on a
  // control under it lands on the page and the panel does not flash on every action.
  function passThrough(on) {
    if (on) {
      for (const panel of document.querySelectorAll("jobhunt-autofill-panel")) {
        if (!(panel instanceof HTMLElement) || passedPanels.has(panel)) continue;
        passedPanels.set(panel, [panel.style.getPropertyValue("pointer-events"), panel.style.getPropertyPriority("pointer-events")]);
        panel.setAttribute("data-applyshortly-executing", "");
        panel.style.setProperty("pointer-events", "none", "important");
      }
    } else {
      for (const [panel, [value, priority]] of passedPanels) {
        if (value) panel.style.setProperty("pointer-events", value, priority);
        else panel.style.removeProperty("pointer-events");
        panel.removeAttribute("data-applyshortly-executing");
      }
      passedPanels.clear();
    }
  }

  function contextOf(el) {
    if (!el) return {};
    const section = el.closest('fieldset, section, [role="group"], [role="tabpanel"]');
    const heading = section?.querySelector('legend, h1, h2, h3, [role="heading"]');
    const r = el.getBoundingClientRect();
    const parts = [];
    let node = el.type === "radio" ? el.closest('fieldset, [role="radiogroup"]') || el : el;
    while (node && node !== document.body && parts.length < 8) {
      const siblings = node.parentElement ? [...node.parentElement.children].filter((n) => n.tagName === node.tagName) : [node];
      parts.unshift(`${node.tagName}:${siblings.indexOf(node)}`);
      node = node.parentElement;
    }
    return { href: el.tagName === "A" ? clip(el.href || "", 2000) : null, identity: clip(parts.join("/"), 300), user_edited: userEdited.has(el), section: clip(clean(section?.getAttribute("aria-label") || heading?.textContent), 300), bounds: [r.x, r.y, r.width, r.height] };
  }

  /**
   * What a div-style dropdown (role=combobox on a non-input) shows as its choice: the text inside it,
   * never a "Select…" prompt. Such a control has no `value`, so without this it reads as empty
   * however often the pick took (Airtable's dropdowns).
   */
  function shownChoice(el) {
    if (el.getAttribute("role") !== "combobox" || el.matches("input, textarea, select")) return "";
    const text = clean(el.textContent);
    return /^[\s-]*(select|choose|please select|pick|find an option)\b/i.test(text) ? "" : text;
  }

  // AX finds accessible controls that the form mapper does not yet recognize.
  function describeAccessible(el, role, name, observed) {
    if (!el || !F.applicationControl(el) || !isVisible(el, true) || observed.includes(el.getAttribute(REF))) return null;
    const dialog = activeDialog(document, true);
    if (dialog && !contains(dialog, el)) return null;
    const roles = { textField: "textbox", searchbox: "textbox", textfield: "textbox", popUpButton: "combobox" };
    role = roles[role] || role;
    // AX may expose the wrapper of a native radio already mapped as this same control.
    if (["radio", "checkbox"].includes(role) && [...el.querySelectorAll(`[${REF}]`)].some((n) => observed.includes(n.getAttribute(REF)))) return null;
    if (!["textbox", "textarea", "combobox", "listbox", "option", "button", "link", "radio", "checkbox"].includes(role)) return null;
    return base(el, {
      ...contextOf(el), role, name: clip(clean(name || F.labelOf(el)), 500),
      // AX-only controls still need their native type: otherwise a search or password input
      // becomes an ordinary textbox when the platform extracts application questions.
      ...(el.tagName === "INPUT" ? { input_type: el.type } : {}),
      // A rich-text box (a div with contenteditable) has no `value`: it holds its text.
      // A search-style combobox (react-select) keeps its input empty and shows the pick beside it, so an empty value falls through to what the widget shows, as the main scan does.
      value: clip(el.isContentEditable ? clean(el.textContent) : String(el.value || F.widgetPick(el) || el.getAttribute("aria-valuetext") || shownChoice(el) || ""), 2000),
      // Only a checkable control has a checked state; a combobox or button reporting checked:false reads as an unanswered choice.
      ...(["radio", "checkbox"].includes(role) ? { checked: el.checked ?? (el.getAttribute("aria-checked") === "true") } : {}),
      required: Boolean(el.required) || el.getAttribute("aria-required") === "true",
      ...invalidInfo({ el, kind: el.matches('input:not([type="radio"], [type="checkbox"]), textarea') ? "text" : undefined }),
      submit_like: el.type === "submit" || FINAL.test(name || ""),
    });
  }

  function prepareKey(ref, key) {
    const el = find(ref);
    if (!el) return false;
    // Escape with no list open reaches the page: most dialogs close on it, the application too.
    if (key === "Escape" && !pickerOpen(ref)) return false;
    const role = el.getAttribute("role");
    if (key === "Enter" && !["combobox", "listbox", "option"].includes(role) && el.tagName !== "SELECT") return false;
    // Enter in an input whose list is closed or has no selectable options reaches the form:
    // react-select lets it through, and the browser submits (on Greenhouse every empty required
    // field turns red). Only allow Enter into an open list with at least one selectable option.
    if (key === "Enter" && el.tagName === "INPUT" && (!listShown(el) || !hasSelectableOption(ref, el))) return false;
    if (clickable(ref)) return false;
    el.focus?.();
    return document.activeElement === el || el.getRootNode()?.activeElement === el;
  }

  function scrollControl(ref, direction) {
    const el = find(ref);
    if (!el) return false;
    let container = el;
    while (container && container !== document.body) {
      if (container.scrollHeight > container.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(container).overflowY)) {
        container.scrollBy({ top: (direction === "up" ? -1 : 1) * Math.max(100, container.clientHeight * .8), behavior: "instant" });
        return true;
      }
      container = container.parentElement;
    }
    return scrollPage(direction);
  }

  function hitTest(x, y, ref) {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot?.elementFromPoint) {
      const nested = el.shadowRoot.elementFromPoint(x, y);
      if (!nested || nested === el) break;
      el = nested;
    }
    const target = find(ref);
    if (!target || !el) return false;
    // `box` aims a hidden radio or checkbox at its label: landing on that label is landing on the control.
    const aim = clickTarget(target);
    return Boolean((el === target || target.contains(el) || el === aim || aim.contains(el)) && !clickable(ref));
  }

  /**
   * Widget helper: choose a dropdown option by activating the option element itself (pointer and click events on it), when a click
   * at its coordinates would land on something else (a menu clipped by its own scroll box, a sticky footer over it). It runs only on an
   * element `matchOption` or `typedSuggestion` returned as an option, and refuses what a click would refuse (a submit control, a
   * disabled or vanished element). Nothing else is reachable through it: it takes no code and no selector, only an observed ref.
   */
  function activateOption(ref) {
    const el = find(ref);
    if (!el) return { ok: false, detail: "That element is gone from the page." };
    const refusal = clickable(ref, false);
    if (refusal) return { ok: false, detail: refusal };
    if (el.disabled || el.getAttribute?.("aria-disabled") === "true") return { ok: false, detail: "That option is disabled." };
    if (el.closest?.("a[href], button[type=submit], input[type=submit]")) return { ok: false, detail: "That option is a link or a submit control." };
    el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    for (const type of ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      el.dispatchEvent(type.startsWith("pointer") && typeof PointerEvent === "function" ? new PointerEvent(type, { ...init, pointerType: "mouse", isPrimary: true }) : new MouseEvent(type, init));
    }
    return { ok: true };
  }

  function observe({ checkLayout = true, isTop = true, extended = false, query = "" } = {}) {
    const doc = document;
    const dialog = activeDialog(doc, checkLayout);
    const scope = dialog ?? doc.body ?? doc.documentElement;
    const seen = new Set();
    const elements = [];
    const push = (items) => {
      for (const item of items) {
        if (extended && query && !JSON.stringify([item.name, item.group, item.options]).toLowerCase().includes(query.toLowerCase())) continue;
        if (seen.has(item.ref) || elements.length >= MAX_ELEMENTS) continue;
        seen.add(item.ref);
        elements.push(item);
      }
    };
    for (const root of roots(doc)) {
      const fields = F.collectFields(root, { checkLayout, shadow: false }).filter((f) => f.kind !== "picker" && (!dialog || contains(dialog, f.el)));
      for (const field of fields) push(fieldElements(field));
      push(extraTextElements(root, dialog, checkLayout));
      push(disabledElements(root, dialog, checkLayout));
      push(attachedUploadElements(root, dialog, checkLayout));
    }
    // Page order, not collection order: collectFields groups by kind (text inputs, then
    // selects, …), and the agent asks its questions in the order the elements come.
    elements.sort((a, b) => {
      const x = find(a.ref), y = find(b.ref);
      if (!x || !y || x === y) return 0;
      const place = x.compareDocumentPosition(y);
      return place & 4 ? -1 : place & 2 ? 1 : 0;
    });
    for (const root of roots(doc)) push(buttonElements(root, dialog, checkLayout));
    for (const root of roots(doc)) push(genericElements(root, dialog, checkLayout));
    if (extended) {
      for (const item of elements) Object.assign(item, contextOf(find(item.ref)));
    }
    for (const parent of elements.slice()) {
      if (!parent.popup && parent.role !== "combobox" && parent.role !== "listbox") continue;
      const el = find(parent.ref);
      if (!el) continue;
      const owned = ownedLists(el);
      revealPacLists(el, owned);
      const lists = owned.filter((list) => isVisible(list, checkLayout));
      if (lists.length) parent.expanded = true;
      for (const list of lists) {
        for (const option of list.querySelectorAll('[role="option"], .pac-item')) {
          const name = clip(optionText(option), 500);
          if (!name || !isVisible(option, checkLayout) || !F.applicationControl(option)) continue;
          push([base(option, { ...(extended ? contextOf(option) : {}), role: "option", name, group: parent.name, section: parent.section })]);
        }
      }
    }
    const win = doc.defaultView;
    const scroller = doc.scrollingElement ?? doc.documentElement;
    return {
      ...(extended ? {
        document_id: (globalThis.__applyshortlyDocumentId ??= (crypto.randomUUID?.() || [...crypto.getRandomValues(new Uint8Array(16))].map((n) => n.toString(16).padStart(2, "0")).join(""))),
        step_label: clip(clean(scope.querySelector('[aria-current="step"], [role="tab"][aria-selected="true"], h1, h2')?.textContent), 300),
        viewport_width: win.innerWidth || 0, viewport_height: win.innerHeight || 0,
        coverage: [
          ...(query ? ["Focused view; inspect the full page before completion."] : elements.length >= MAX_ELEMENTS ? ["Element limit reached; inspect sections separately."] : []),
          ...([...scope.querySelectorAll('[aria-busy="true"]')].some((el) => isVisible(el, checkLayout)) ? ["Page processing is still in progress."] : []),
        ],
      } : {}),
      url: doc.location?.href ?? "",
      title: clip(clean(doc.title), 300),
      dialog: dialog ? clip(clean(dialog.getAttribute("aria-label") || dialog.querySelector("h1, h2, h3, [role=heading]")?.textContent || "Dialog"), 300) : null,
      blockers: blockers(doc, checkLayout, isTop),
      errors: errors(scope, checkLayout),
      text: pageText(scope, checkLayout),
      elements,
      more_below: Boolean(isTop && scroller && scroller.scrollHeight > (win?.innerHeight ?? 0) + (win?.scrollY ?? 0) + 200),
    };
  }

  // ---------------------------------------------------------------- acting

  // Temporary ref labels for a requested screenshot. Never scroll or intercept input.
  function screenshotRefs(items = []) {
    clearScreenshotRefs();
    const layer = document.createElement("div");
    layer.setAttribute("data-applyshortly-screenshot-refs", "");
    // A manual popover joins the browser's top layer, so the labels show over a site's modal
    // (LinkedIn's Easy Apply) as well as over any z-index.
    layer.setAttribute("popover", "manual");
    layer.style.cssText = "position:fixed;inset:0;width:auto;height:auto;margin:0;padding:0;border:0;" +
      "background:transparent;overflow:visible;display:block;pointer-events:none;z-index:2147483647";
    const backdrop = document.createElement("style");
    backdrop.textContent = "[data-applyshortly-screenshot-refs]::backdrop{display:none!important}";
    layer.appendChild(backdrop);
    for (const { local, ref } of items) {
      const el = find(local);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight) continue;
      const tag = document.createElement("span");
      tag.textContent = ref;
      tag.style.cssText = `position:absolute;left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top - 15)}px;` +
        "background:#111;color:#fff;font:12px monospace;padding:1px 3px;border:1px solid #fff";
      layer.appendChild(tag);
    }
    document.documentElement.appendChild(layer);
    try { layer.showPopover?.(); } catch { /* no Popover API: the z-index still applies */ }
  }

  function clearScreenshotRefs() {
    document.querySelectorAll("[data-applyshortly-screenshot-refs]").forEach((el) => el.remove());
  }

  /**
   * Scrolls only when the element is not fully in view (the window and any scrolling box around it, such as a
   * modal's body): a field already on screen stays put, so
   * filling a form doesn't jump the page back and forth between fields.
   */
  function revealIfHidden(el, options) {
    const r = el.getBoundingClientRect?.();
    const win = el.ownerDocument?.defaultView;
    if (r && win && (r.width || r.height)) {
      const a = visibleArea(el);
      if (r.top >= a.top && r.left >= a.left && r.bottom <= a.bottom && r.right <= a.right) return;
    }
    el.scrollIntoView?.(options);
  }

  /**
   * What a click on the control lands on: a radio or checkbox the site hides (opacity 0, no size) behind its own drawn
   * circle is clicked through its label, as a person would.
   */
  function clickTarget(el) {
    return el.matches?.("input[type=radio], input[type=checkbox]") && drawnElsewhere(el)
      ? (el.closest("label") ?? (el.id ? rootOf(el).querySelector(`label[for="${CSS.escape(el.id)}"]`) : null) ?? el)
      : el;
  }

  /**
   * The input is not what a person sees: hidden, fully transparent, or a box too small to click (a 0x0 or 1x1
   * input still has a client rect, so isVisible alone calls it visible).
   */
  function drawnElsewhere(el) {
    if (!isVisible(el, true)) return true;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return true;
    return Number(el.ownerDocument.defaultView?.getComputedStyle(el).opacity ?? 1) === 0;
  }

  /** Scrolls the element into view if needed and returns its box (this frame's viewport), or null. */
  function box(ref) {
    const el = find(ref);
    if (!el) return null;
    revealIfHidden(el, { block: "center", inline: "center" });
    const r = clickTarget(el).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  }

  /** Refuses the final submit even if it reached here: the user always sends the form. */
  function clickable(ref, checkLayout = true) {
    const el = find(ref);
    if (!el) return "That element is gone from the page.";
    const name = buttonText(el);
    const fields = F.collectFields(el.ownerDocument, { checkLayout }).length;
    // Any final-looking control next to a field, or inside a form, is the user's to press (one field is enough).
    if (FINAL.test(name) && (fields >= 1 || el.form)) return "Submitting is left to you.";
    return null;
  }

  /** Focus the field and select what it holds, so typing replaces it. Returns how to type. */
  function focusForTyping(ref) {
    const el = find(ref);
    if (!el) return { ok: false, detail: "That field is gone from the page." };
    revealIfHidden(el, { block: "center" });
    el.focus?.({ preventScroll: true });
    if (el.isContentEditable) {
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      const sel = el.ownerDocument.defaultView.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return { ok: true, mode: "keys" };
    }
    // Date and time inputs don't take typed text reliably; their value is set directly.
    if (/^(date|month|time|datetime-local|week|color|range)$/.test(el.type)) return { ok: true, mode: "direct" };
    el.select?.();
    const popup = Boolean(el.classList?.contains("pac-target-input") || el.getAttribute?.("aria-haspopup") === "listbox" || el.getAttribute?.("role") === "combobox" || ["list", "both"].includes(el.getAttribute?.("aria-autocomplete")));
    return { ok: true, mode: "keys", ...(popup ? { popup: true } : {}) };
  }

  /** The text typed into a field (search text in a typeahead), as the input holds it. */
  function typedText(ref) {
    const el = find(ref);
    return el && "value" in el ? String(el.value ?? "") : "";
  }

  /** Clicks the control itself through the DOM, for a custom checkbox the pointer click missed. */
  function activate(ref) {
    const el = find(ref);
    if (!el) return false;
    // Only checkboxes and radios: this never presses a button.
    if (!el.matches?.('input[type=checkbox], input[type=radio], [role=checkbox], [role=radio]')) return false;
    el.click();
    return true;
  }

  function setDirect(ref, value) {
    const el = find(ref);
    if (!el) return { ok: false, detail: "That field is gone from the page." };
    const win = el.ownerDocument.defaultView;
    const proto = el instanceof win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
    el.dispatchEvent(new win.Event("change", { bubbles: true }));
    return { ok: Boolean(el.value), detail: el.value ? null : `"${value}" isn't a valid ${el.type}` };
  }

  function blur(ref) {
    find(ref)?.blur?.();
    return true;
  }

  /** A native <select>: choose the matching option. Returns the chosen text, or a reason. */
  function selectNative(ref, answer, ruleMatch = false) {
    const el = find(ref);
    if (!el) return { ok: false, detail: "That field is gone from the page." };
    if (el.tagName !== "SELECT") return { ok: false, native: false };
    const options = [...el.options].filter((o) => o.value !== "" && !F.isPlaceholderOption(o.text)).map((o) => ({ text: clean(o.text), el: o }));
    const option = ruleMatch ? F.chooseOption(options, answer) : exactOption(options, answer);
    if (!option) return { ok: false, native: true, detail: `No option matches "${answer}". Options: ${options.slice(0, 15).map((o) => o.text).join(", ")}` };
    const win = el.ownerDocument.defaultView;
    el.value = option.el.value;
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
    el.dispatchEvent(new win.Event("change", { bubbles: true }));
    return { ok: true, native: true, value: option.text };
  }

  /** Options showing for an open dropdown or typeahead (in its listbox, else anywhere visible). */
  // What the page showed just before a dropdown was opened (noteShown), for lists without roles.
  let shownBefore = null;
  let shownFor = null; // the field it was taken for, until a pick settles it
  function noteShown(checkLayout = true, ref = null) {
    // Suggestions that typing left open belong to the pick that follows: a new snapshot would count them as old page text.
    if (ref && ref === shownFor && visibleOptions(ref, checkLayout).length) return true;
    shownBefore = F.shownTexts(document, checkLayout);
    shownFor = ref;
    return true;
  }

  /** Readable text for a dropdown/autocomplete option (joins Google Places .pac-item query + secondary text with ", "). */
  function optionText(o) {
    const aria = o.getAttribute?.("aria-label");
    if (aria) return clean(aria);
    if (o.classList?.contains("pac-item")) {
      const q = clean(o.querySelector?.(".pac-item-query")?.textContent);
      const rest = clean([...o.children].filter((c) => !c.classList?.contains("pac-icon") && !c.classList?.contains("pac-item-query")).map((c) => c.textContent).join(" "));
      if (q && rest) return `${q}, ${rest}`;
    }
    return clean(o.textContent);
  }

  function visibleOptions(ref, checkLayout = true, limit = 100) {
    const el = find(ref);
    if (!el) return [];
    const doc = el.ownerDocument;
    const owned = ownedLists(el);
    revealPacLists(el, owned);
    const scopes = owned.length ? owned : roots(doc);
    const selector = el.getAttribute("aria-haspopup") === "menu"
      ? '[role="option"], mat-option, li[id*="option" i], .pac-item, .dropdown-location, [role="menuitem"], [role="menuitemcheckbox"]'
      : '[role="option"], mat-option, li[id*="option" i], .pac-item, .dropdown-location';
    let found = [...new Set(
      scopes
        .flatMap((s) => [...s.querySelectorAll(selector)])
        .filter((o) => isVisible(o, checkLayout) && o.getAttribute("aria-disabled") !== "true"),
    )];
    if (!found.length && shownBefore) found = F.appearedOptions(shownBefore, doc, checkLayout).map((o) => o.el);
    return found
      .slice(0, limit)
      .map((o) => ({ ref: refOf(o), text: clip(optionText(o), 200), shown: clip(clean(o.textContent), 200) }));
  }

  /** The answers an open dropdown offers, for the panel to show as choices. */
  function shownChoices(ref, checkLayout = true) {
    return answerTexts(visibleOptions(ref, checkLayout).map((o) => o.text)).slice(0, 30);
  }

  /** The uniquely matching option among the visible choices. */
  function matchOption(ref, answer, checkLayout = true, ruleMatch = false) {
    // The whole list, not the first hundred: a country picker has 244 entries and India is past 100.
    const options = visibleOptions(ref, checkLayout, Infinity);
    // An option's accessible name can say more than it shows ("Add skill : Python" for "Python"): either one names it.
    const chosen = ruleMatch ? F.chooseOption(options, answer)
      : exactOption(options, answer) ?? exactOption(options.map((o) => ({ ref: o.ref, text: o.shown })), answer);
    if (chosen) shownFor = null;
    return chosen ? { ok: true, ref: chosen.ref, text: chosen.text } : { ok: false, options: options.map((o) => o.text).slice(0, 15) };
  }

  /**
   * Is the first entry of the open list the answer? Enter commits the highlighted entry, which is the
   * first one only when the typed text narrowed the list: a country list searched by name does not
   * narrow on "+91", so its first entry (Afghanistan) would be picked. known=false when no option
   * can be read (role-less lists), where the caller falls back on reading the widget back.
   */
  function firstOptionMatches(ref, answer, ruleMatch = false) {
    const [first] = visibleOptions(ref, true, 3);
    if (!first) return { known: false, matches: false };
    const matches = Boolean(ruleMatch ? F.chooseOption([first], answer) : exactOption([first], answer));
    return { known: true, matches };
  }

  /**
   * The suggestion to commit after typing into a box that turned out to be a pick-one
   * typeahead (a "Search…" country box): typing alone is dropped by the page, and dependent
   * fields unlock only when a suggestion is clicked. { ok: false } for a plain text answer,
   * which stays as typed. noteShown must run before the typing for boxes without ARIA roles.
   */
  function typedSuggestion(ref, answer, checkLayout = true, ruleMatch = false) {
    const el = find(ref);
    if (!el) return { ok: false };
    let options;
    if (el.matches?.('[role="combobox"], [aria-haspopup], [aria-expanded], [aria-controls], [aria-owns], [aria-autocomplete="list"], [aria-autocomplete="both"]')) {
      options = visibleOptions(ref, checkLayout);
    } else {
      // A plain box: trust only what appeared since noteShown, in response to the typing. One
      // item is enough here (typing often narrows the list to the single match); the option
      // still has to match the answer exactly before it can be clicked.
      if (!shownBefore) return { ok: false };
      const items = [];
      for (const leaf of F.shownTexts(document, checkLayout)) {
        if (shownBefore.has(leaf)) continue;
        let item = leaf;
        while (item.parentElement && item.parentElement !== document.body && item.parentElement.childElementCount === 1) item = item.parentElement;
        if (!items.some((known) => known.item === item)) items.push({ item, leaf });
      }
      // A single match climbs to the box around it, whose middle can be empty space: the model's pick clicks the text itself.
      options = items.map(({ item, leaf }) => ({ ref: refOf(ruleMatch ? item : leaf), text: clip(clean(item.textContent), 200) }));
    }
    const chosen = ruleMatch ? F.chooseOption(options, answer) : exactOption(options, answer);
    return chosen ? { ok: true, ref: chosen.ref, text: chosen.text } : { ok: false };
  }

  /**
   * Scrolls a virtualized option list (only the options in view are rendered) one page further,
   * from the top when restart is set. False when there is nothing more to scroll.
   */
  function scrollOptions(ref, restart = false, checkLayout = true) {
    const first = visibleOptions(ref, checkLayout)[0];
    let scroller = first ? find(first.ref)?.parentElement : null;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 1)) scroller = scroller.parentElement;
    if (!scroller) return false;
    if (restart) {
      scroller.scrollTop = 0;
      return true;
    }
    const at = scroller.scrollTop;
    scroller.scrollTop = at + Math.max(40, scroller.clientHeight * 0.8);
    return scroller.scrollTop !== at;
  }

  /**
   * Whether the field's own list is showing: Escape then closes that list. With nothing open,
   * Escape goes to the page, and dialogs (an Apply pop-up with the whole form) close on it.
   */
  /** The input's own list is showing: it says it is expanded, or a list it controls is visible. */
  function listShown(el) {
    const opener = el.closest?.("[aria-expanded]") ?? el;
    if (el.getAttribute?.("aria-expanded") === "true" || opener.getAttribute?.("aria-expanded") === "true") return true;
    return ownedLists(el).some((list) => isVisible(list, true));
  }

  /** Whether an open picker actually has at least one selectable option (not "No options" / loading). */
  function hasSelectableOption(ref, el = find(ref)) {
    if (!el) return false;
    const owned = ownedLists(el);
    if (owned.length) {
      return owned.some((list) => Boolean(list.querySelector('[role="option"], option, li[data-value], .pac-item')));
    }
    return visibleOptions(ref, false).length > 0;
  }

  function pickerOpen(ref, checkLayout = true, boundOnly = false) {
    const el = find(ref);
    if (!el) return false;
    const opener = el.closest?.('[aria-expanded]') ?? el;
    if (opener.getAttribute?.("aria-expanded") === "true" || el.getAttribute?.("aria-expanded") === "true") return true;
    const owned = ownedLists(el);
    revealPacLists(el, owned);
    if (owned.some((list) => isVisible(list, checkLayout))) return true;
    return !boundOnly && visibleOptions(ref, checkLayout).length > 0;
  }

  /** Whether `text` shows anywhere visible in this frame (wait_for). */
  function hasText(text, checkLayout = true) {
    const wanted = clean(text).toLowerCase();
    if (!wanted) return false;
    return roots(document).some((root) => [...root.querySelectorAll("*")].some((n) =>
      n.tagName !== PANEL_TAG && !["SCRIPT", "STYLE"].includes(n.tagName) &&
      [...n.childNodes].some((c) => c.nodeType === 3 && clean(c.textContent).toLowerCase().includes(wanted)) &&
      isVisible(n, checkLayout)));
  }

  /** A file into an <input type=file>, or dropped on a drop zone that has none. */
  async function attach(ref, base64, name, type) {
    const el = find(ref);
    if (!el) return { ok: false, detail: "That upload is gone from the page." };
    const win = el.ownerDocument.defaultView;
    const bytes = Uint8Array.from(win.atob(base64), (c: any) => c.charCodeAt(0));
    const file = new win.File([bytes], name, { type });
    const input = el.matches("input[type=file]") ? el : el.querySelector?.("input[type=file]");
    if (input) {
      F.attachFile(input, file);
      if (!uploadedFileName(input)) {
        await new Promise((resolve) => win.setTimeout(resolve, 100));
      }
      return { ok: Boolean(uploadedFileName(input)), value: name };
    }
    const dt = new win.DataTransfer();
    dt.items.add(file);
    const stem = name.replace(/\.[^.]+$/, "").toLowerCase();
    // The file's name shown anywhere on the page: in the zone's container, or in a dialog the site
    // opens for the drop (Airtable shows the file there, with an "Attach file" button, outside the zone).
    const doc = el.ownerDocument;
    const mentions = () => {
      const lower = (text) => String(text ?? "").toLowerCase();
      let count = lower(doc.body?.textContent).split(stem).length - 1;
      for (const n of doc.querySelectorAll("[aria-label]")) count += lower(n.getAttribute("aria-label")).includes(stem) ? 1 : 0;
      return count;
    };
    const before = mentions();
    const around = el.parentElement ?? el;
    const shownBefore = clean(around.textContent).toLowerCase().includes(stem);
    for (const kind of ["dragenter", "dragover", "drop"]) {
      el.dispatchEvent(new win.DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: dt }));
    }
    // A drop zone that ignores synthetic drops shows nothing: report it rather than "attached".
    // The name must show up more often after the drop than before it: a name already on the page
    // proves nothing by itself.
    for (let waited = 0; waited <= 3000; waited += 150) {
      const taken = [...el.querySelectorAll("input[type=file]")].some((i) => i.files?.length) ||
        (!shownBefore && clean(around.textContent).toLowerCase().includes(stem)) || mentions() > before;
      if (taken) return { ok: true, value: name };
      await new Promise((resolve) => win.setTimeout(resolve, 150));
    }
    // The site's upload dialog was left open by an earlier drop and already lists this file: it is
    // staged there, waiting for the dialog's own confirm button.
    if (before && [...doc.querySelectorAll('[role="dialog"]')].some((d) => (d.textContent + " " + [...d.querySelectorAll("[aria-label]")].map((n) => n.getAttribute("aria-label")).join(" ")).toLowerCase().includes(stem))) {
      return { ok: true, value: name };
    }
    return { ok: false, detail: "The drop area didn't take the file. Attach it yourself, then continue." };
  }

  /** What a field holds now, to report whether an action stuck. */
  function state(ref) {
    const el = find(ref);
    if (!el) return null;
    if (el.matches("input[type=checkbox], input[type=radio]")) return { checked: el.checked };
    if (el.getAttribute("role") === "checkbox" || el.getAttribute("role") === "radio") return { checked: el.getAttribute("aria-checked") === "true" };
    // Toggle buttons and switches: a pressed, checked or selected state is what "answered" means.
    for (const attr of ["aria-pressed", "aria-checked", "aria-selected"]) {
      if (el.hasAttribute(attr) && !el.matches("input, select, textarea")) return { checked: el.getAttribute(attr) === "true" };
    }
    if (el.matches("input[type=file]")) return { value: uploadedFileName(el) };
    if (el.tagName === "SELECT") return { value: clean(el.options[el.selectedIndex]?.text) };
    if (el.isContentEditable) return { value: clean(el.textContent) };
    return { value: el.value ?? clean(el.textContent), ...invalidInfo({ el, kind: "text" }) };
  }

  /**
   * What a control shows as its answer right now, the same value an observation reports for it:
   * the input's text, a native select's chosen option, or (react-select, intl-tel-input and other
   * custom widgets, whose input stays empty) the choice displayed in the widget.
   */
  function committedValue(ref, widgetOnly = false) {
    // widgetOnly: report only what the widget displays as chosen, never the input's own text
    // (which can be search text that was typed and never picked).
    const el = find(ref);
    if (!el) return null;
    const chips = selectedChips(el);
    if (chips) return clip(chips, 2000);
    const root = el.getRootNode?.() ?? document;
    const field = F.collectFields(root.nodeType === 9 || root.host ? root : document, { checkLayout: false, shadow: false })
      .find((f) => f.el === el || f.options?.some?.((o) => o.el === el));
    // A rich-text box (contenteditable) has no `value`: what it holds is its text.
    const rich = el.isContentEditable || el.hasAttribute?.("contenteditable");
    if (!field) return widgetOnly ? shownChoice(el) : rich ? clean(el.textContent) : el.value ?? el.getAttribute("aria-valuetext") ?? (shownChoice(el) || null);
    if (field.kind === "select") return field.phoneFor ? F.countryText(field) : F.isEmpty(field) ? "" : clean(el.options[el.selectedIndex]?.text);
    if (field.kind === "dropdown") return clip(field.phoneFor ? F.countryText(field) : F.dropdownValue(field, { widgetOnly }), 2000);
    if (field.kind === "text" && el.matches?.("input")) {
      const picked = F.widgetPick(el);
      return widgetOnly ? picked : el.value || picked;
    }
    return widgetOnly ? "" : rich ? clean(el.textContent) : el.value ?? "";
  }

  const squashText = (t) => String(t ?? "").toLowerCase().replace(/[^\p{L}\p{N}+]+/gu, " ").trim();

  /**
   * Whether a field shows what was typed (a mask may add spaces, dashes or separators). Shared by
   * the extension's loop and the platform's server driver, so both judge a write the same way.
   */
  function holdsTyped(value, text) {
    const digits = (t) => String(t ?? "").replace(/\D/g, "");
    const words = (t) => String(t ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    if (/^[\d\s+()\-.,]+$/.test(text) && digits(text).length >= 3) {
      return digits(value).endsWith(digits(text).replace(/^0+/, "")) || digits(value).includes(digits(text));
    }
    return words(value).includes(words(text));
  }

  /** Does what a widget shows correspond to the option picked or the answer asked for? */
  function showsChoice(shown, ...wanted) {
    const seen = squashText(shown);
    return Boolean(seen) && wanted.some((w) => {
      const want = squashText(w);
      return want && (seen === want || seen.includes(want) || want.includes(seen));
    });
  }

  /**
   * Before committing a typeahead's highlighted entry with ArrowDown + Enter: the first entry is the
   * answer only when the typed search text has narrowed the list to it, so refuse otherwise.
   * { ok, before } where `before` is what the widget showed as chosen.
   */
  function keyCommitStart(ref, answer) {
    if (!showsChoice(typedText(ref), answer)) return { ok: false, before: "" };
    if (!hasSelectableOption(ref)) return { ok: false, before: "" };
    const first = firstOptionMatches(ref, answer);
    if (first?.known && !first.matches) return { ok: false, before: "" };
    return { ok: true, before: committedValue(ref, true) ?? "" };
  }

  /**
   * After Enter: did the widget take the answer? `wrong` is a different entry having taken the
   * Enter (to be taken back); `undone` says the widget is back to what it showed before.
   */
  function keyCommitCheck(ref, answer, before) {
    const committed = committedValue(ref, true) ?? "";
    const shown = squashText(committed);
    return {
      committed,
      verified: showsChoice(committed, answer),
      wrong: Boolean(shown) && shown !== squashText(before),
      undone: !shown || shown === squashText(before),
    };
  }

  /**
   * For a phone box that has a country selector (intl-tel-input and friends): what to type, or
   * which country to pick first. null when the box has no selector, so plain typing applies.
   */

  /**
   * A control the site re-rendered keeps no ref on its new node. Finds the one control with the
   * same role and name and gives it the old ref, so a held observation stays usable.
   */
  function rebind(ref, name, role) {
    if (find(ref)) return true;
    const matches = [];
    for (const root of roots(document)) {
      for (const field of F.collectFields(root, { checkLayout: false, shadow: false })) {
        for (const item of fieldElements(field)) {
          if (item.name === name && item.role === role) matches.push(item.ref);
        }
      }
    }
    if (matches.length !== 1) return false;
    const el = find(matches[0]);
    el?.setAttribute(REF, String(ref));
    return Boolean(el);
  }

  function scrollPage(direction) {
    const win = document.defaultView;
    win.scrollBy({ top: (direction === "up" ? -1 : 1) * Math.round(win.innerHeight * 0.8), behavior: "instant" });
    return true;
  }

  /** Resolves once the DOM has been quiet for quietMs (or after maxMs): the page settled. */
  function settle(quietMs = 400, maxMs = 4000) {
    return new Promise((resolve) => {
      const win = document.defaultView;
      let timer = win.setTimeout(done, quietMs);
      const cap = win.setTimeout(done, maxMs);
      const observer = new win.MutationObserver(() => {
        win.clearTimeout(timer);
        timer = win.setTimeout(done, quietMs);
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      function done() {
        observer.disconnect();
        win.clearTimeout(timer);
        win.clearTimeout(cap);
        resolve(document.readyState);
      }
    });
  }

  globalThis.JobHuntAgentPage = {
    observe,
    describeAccessible,
    hitTest,
    activateOption,
    prepareKey,
    /** The most characters a text box takes (its maxlength), or 0 when it has no limit. */
    textLimit: (ref) => {
      const n = find(ref)?.maxLength;
      return Number.isInteger(n) && n > 0 && n < 1_000_000 ? n : 0;
    },
    snapshotState,
    executionState: (value) => { tracking.executing = value; passThrough(value); },
    freshState: (ref) => {
      const el = find(ref);
      return { document_id: globalThis.__applyshortlyDocumentId, user_edited: Boolean(el && userEdited.has(el)), present: Boolean(el), value: el?.value ? el.value : (el && committedValue(ref)) || (el?.getAttribute("aria-valuetext") ?? el?.value ?? null) };
    },
    scrollControl,
    screenshotRefs,
    clearScreenshotRefs,
    box,
    clickable,
    focusForTyping,
    setDirect,
    blur,
    selectNative,
    committedValue,
    holdsTyped,
    showsChoice,
    keyCommitStart,
    keyCommitCheck,
    typedText,
    activate,
    rebind,
    visibleOptions,
    shownChoices,
    noteShown,
    matchOption,
    firstOptionMatches,
    typedSuggestion,
    scrollOptions,
    attach,
    pickerOpen,
    hasText,
    state,
    scrollPage,
    settle,
  };
})();
