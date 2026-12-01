const $ = (id: string): any => document.getElementById(id);
const P = globalThis.JobHuntPanel;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "onclick") node.addEventListener("click", v);
    else if (k === "class") node.className = v;
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) node.append(c);
  return node;
}
const button = (label, onclick, cls = "") => el("button", { type: "button", class: cls, onclick }, label);

function show(...nodes) {
  $("view").replaceChildren(...nodes.flat(Infinity).filter((n) => n != null && n !== false));
}

function setConn(kind, text) {
  $("dot").className = `status-dot ${kind}`;
  $("connText").textContent = text;
}

async function openTab(url) {
  const u = new URL(url);
  const path =
    (u.pathname === "/applications" && u.searchParams.has("add")) ||
    (u.pathname === "/profile" && u.searchParams.get("from") === "extension")
      ? u.pathname + u.search
      : u.pathname;
  const result = await chrome.runtime.sendMessage({ type: "openWebsite", path });
  if (!result?.ok) { setConn("bad", result?.error || "Could not open ApplyShortly."); return; }
  window.close();
}

$("settings").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const fillable = Boolean(tab?.url && /^https?:/.test(tab.url));

async function shortcut() {
  try {
    const cmd = (await chrome.commands.getAll()).find((c) => c.name === "autofill");
    return cmd?.shortcut || null;
  } catch {
    return null;
  }
}

async function start(allowUntracked, btn, autoSubmit = false) {
  btn.disabled = true;
  (btn.querySelector(".t") ?? btn).textContent = "Starting…";
  const r = await chrome.runtime.sendMessage({ type: "start", tabId: tab.id, url: tab.url, allowUntracked, autoSubmit });
  if (!r?.ok) {
    const e = P.friendlyError(r?.error, r?.status);
    show(el("div", { class: "card bad" }, el("b", {}, e.title), el("p", {}, e.detail)));
    return;
  }
  if (!r.data.found) return render(await status(), { notFound: true });
  window.close(); // the panel on the page takes it from here
}

async function status() {
  const res = await chrome.runtime.sendMessage({ type: "status", tabId: tab?.id, url: tab?.url });
  return res?.data ?? { configured: false };
}

async function render(s, { notFound = false } = {}) {
  $("prefs").hidden = true;
  $("foot").hidden = true;

  if (!s.configured) {
    setConn("off", "Not connected");
    return show(el("div", { class: "card" },
      el("b", {}, "Connect to your ApplyShortly account"),
      el("p", { class: "muted" }, "Sign in to use your profile."),
      button("Set up now", () => { chrome.runtime.openOptionsPage(); window.close(); }, "primary block"),
    ));
  }

  if (!s.connected) {
    const e = P.friendlyError(s.error, s.status, s.baseUrl);
    setConn("bad", "Can't connect");
    return show(el("div", { class: "card bad" },
      el("b", {}, e.title),
      el("p", {}, e.detail),
      el("div", { class: "row-btns" },
        button("Try again", async () => {
          show(el("div", { class: "loading" }, el("span", { class: "spin" }), "Reconnecting…"));
          await chrome.runtime.sendMessage({ type: "test" });
          render(await status());
        }, "primary"),
        button("Settings", () => { chrome.runtime.openOptionsPage(); window.close(); }),
      ),
    ));
  }

  let provider = "ApplyShortly AI";
  if (s.customAI) {
    let host = "";
    try { host = new URL(s.customAI.baseUrl).hostname.replace(/^(api|generativelanguage)\./, ""); } catch { /* keep empty */ }
    provider = `${s.customAI.model || "Custom"}${host ? ` (${host})` : ""}`;
  }
  const connSummary = s.ai?.mode === "personal"
    ? "Re-enter AI key in extension settings"
    : `${provider} · ${P?.formatCredits?.(s.credits) ?? (s.credits ?? 0)} credits`;
  setConn("good", connSummary);
  $("conn").title = [s.name, connSummary].filter(Boolean).join(" — ");
  const saved = await chrome.storage.local.get(["autoApply", "aiDrafts", "fillOptional", "autoShowLauncher", "extensionEngine"]);
  $("autoApply").checked = saved.autoApply === true;
  $("aiDrafts").checked = saved.aiDrafts != null ? saved.aiDrafts === true : Boolean(s.aiDrafts);
  $("fillOptional").checked = saved.fillOptional !== false;
  $("autoShowLauncher").checked = saved.autoShowLauncher !== false;
  $("prefs").hidden = false;
  const currentEngine = normEngine(saved.extensionEngine ?? s.extensionEngine);
  syncEngineUI(currentEngine);
  const key = await shortcut();
  $("foot").replaceChildren(
    el("a", { href: "#", onclick: (e) => { e.preventDefault(); openTab(`${s.baseUrl}/applications`); } }, "Open ApplyShortly"),
    key ? el("span", {}, "Shortcut ", el("kbd", {}, key)) : null,
  );
  $("foot").hidden = false;

  if (s.hasProfile === false) {
    return show(el("div", { class: "card" },
      el("b", {}, "Set up your profile first"),
      el("p", { class: "muted" }, "Upload your resume and confirm your basic details so the extension can autofill applications."),
      button("Upload resume & set up profile", () => openTab(`${s.baseUrl}/profile?from=extension`), "primary block"),
    ));
  }

  const profileNotice = (s.resumeReady === false || s.contactReady === false)
    ? el("div", { class: "card" },
        el("b", {}, "Finish your profile for better autofill"),
        el("p", { class: "muted" }, [
          s.resumeReady === false ? "Resume not uploaded" : null,
          s.contactReady === false ? "Contact details incomplete" : null,
        ].filter(Boolean).join(" · ") + "."),
        button("Complete profile", () => openTab(`${s.baseUrl}/profile?from=extension`), "block"),
      )
    : null;

  if (!fillable) {
    return show(
      profileNotice,
      el("div", { class: "card" },
        el("b", {}, "Open a job application to get started"),
        el("p", { class: "muted" }, "Then click this icon again."),
        button("Go to Applications", () => openTab(`${s.baseUrl}/applications`), "block"),
      ),
    );
  }

  if (s.app) {
    const sent = !["saved", "queued", "filling", "ready_for_review"].includes(s.app.status);
    return show(
      profileNotice,
      el("div", { class: "card" },
        el("div", { class: "eyebrow" }, "This page is in ApplyShortly"),
        el("b", { class: "title" }, s.app.title || "Application"),
        el("div", { class: "muted" }, s.app.company_name ?? ""),
        s.app.status ? el("span", { class: "pill" }, "● " + s.app.status.replace(/_/g, " ")) : null,
        sent ? el("p", { class: "hint good" }, "✓ Already applied.") : null,
        sent ? button("Fill again", (e) => void start(false, e.currentTarget), "block") : button("Start applying", (e) => void start(false, e.currentTarget), "primary block"),
      ),
    );
  }

  let host = "";
  try { host = new URL(tab.url).hostname.replace(/^www\./, ""); } catch { /* keep empty */ }
  return show(
    profileNotice,
    el("div", { class: "card" },
      el("div", { class: "eyebrow" }, host || "This page"),
      notFound ? el("b", { class: "title" }, "Not in ApplyShortly yet") : null,
      button("Start applying", (e) => void start(true, e.currentTarget), "primary block"),
      button("Add this job to ApplyShortly", () => openTab(`${s.baseUrl}/applications?${new URLSearchParams({ add: "1", url: tab.url })}`), "block"),
    ),
  );
}

const normEngine = (v: any) => (v === "ai_led" || v === "rules_led" ? v : "auto");
const ENGINE_HINTS: Record<string, string> = {
  auto: "Rule fills first, then Agent reviews",
  ai_led: "AI-led from start to finish",
  rules_led: "Deterministic fill, no AI credits",
};

function syncEngineUI(engine: string) {
  const val = normEngine(engine);
  const seg = $("engineSeg");
  if (seg) {
    for (const b of seg.querySelectorAll("button[data-engine]")) {
      b.setAttribute("aria-checked", b.dataset.engine === val ? "true" : "false");
    }
  }
  const hint = $("engineHint");
  if (hint) hint.textContent = ENGINE_HINTS[val];
}

for (const b of $("engineSeg")?.querySelectorAll("button[data-engine]") ?? []) {
  b.addEventListener("click", async () => {
    const next = normEngine(b.dataset.engine);
    syncEngineUI(next);
    await chrome.storage.local.set({ extensionEngine: next });
  });
}

chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if ("extensionEngine" in changes) syncEngineUI(changes.extensionEngine.newValue);
  if ("autoShowLauncher" in changes) $("autoShowLauncher").checked = changes.autoShowLauncher.newValue !== false;
  if ("autoApply" in changes) $("autoApply").checked = changes.autoApply.newValue === true;
  if ("aiDrafts" in changes) $("aiDrafts").checked = changes.aiDrafts.newValue === true;
  if ("fillOptional" in changes) $("fillOptional").checked = changes.fillOptional.newValue !== false;
});

for (const key of ["autoApply", "aiDrafts", "fillOptional", "autoShowLauncher"]) {
  $(key).addEventListener("change", async (e: any) => {
    await chrome.storage.local.set({ [key]: (e.target as HTMLInputElement).checked });
  });
}

await render(await status());
