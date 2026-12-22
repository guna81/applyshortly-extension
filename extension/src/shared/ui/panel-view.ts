// The autofill panel on the page, drawn in a closed shadow DOM. content.js owns the filling
// and its state; the panel reads that state through `ctl` and calls back for every action.

(() => {
  if (globalThis.JobHuntPanelView) return;
  const P = globalThis.JobHuntPanel;

  /**
   * @typedef {object} PanelController what content.js shares with the panel
   * @property {any} state the page's fill: {appId, ctx, resume, results}, or null
   * @property {any} agent the form agent's latest update for this tab, or null
   * @property {{lines: any[], draft: string, pending: boolean}} chat the assistant's conversation
   * @property {{total: number, answered: number} | null} [pageCount]
   * @property {boolean} submittedReported
   * @property {number} AUTO_APPLY_DELAY_S
   * @property {(...args: any[]) => any} agentControl
   * @property {(...args: any[]) => any} askAssistant
   * @property {(...args: any[]) => any} autoApply
   * @property {(...args: any[]) => any} markSubmitted
   * @property {(...args: any[]) => any} outlineTarget
   * @property {(...args: any[]) => any} run
   * @property {(...args: any[]) => any} send
   */

  /** @param {PanelController} ctl */
  function create(ctl) {
    let host = null;
    let root = null;
    // What the panel shows besides the results: one of busy / error, plus UI state.
    const view: any = {
      busy: null,
      error: null,
      toast: null,
      // The sidebar on the right, or, closed on a page with an application form, the Apply button on the same edge.
      // A run opens the sidebar; it opens again by itself only when the user's answers are needed (see attention()).
      minimized: false,
      jobOpen: false, // the sidebar before any run (a job page, or a form not started yet)
      account: null, // the account and this page (panelStatus): sign-in, credits, profile, the tracked application
      autoShowLauncher: true, autoCheckJobs: true, extensionEngine: "auto", // the Settings tab's other switches
      tab: null, // "chat", "tailor" or "settings" once the user picks one; null = by the page (Chat on a form or a run, Tailor on a job page)
      matchOpen: false, // the score's details ("Why") unfolded under the header
      letterOpen: true, // the cover letter's text shown in the Tailor tab (open until the user folds it)
      attentionKey: null, // what last opened it, so the user closing it keeps it closed until something new needs them
      launcher: false, // an application form was found: the Apply button shows while the sidebar is closed
      launcherHidden: false, // its × during a run: hidden until the sidebar opens again
      jobApplyHidden: false, // its × on a job page's Apply button: hidden until the page moves to another job
      edgePos: null, // {top} where the user dragged the Apply button (kept in the extension's storage)
      confirmSubmit: false,
      autoApply: false, // the run's switches (chips under the main button); kept in storage so the popup and every tab agree
      aiDrafts: true,
      fillOptional: true, // the third switch: off leaves optional fields to the person
      countdown: null, // {left, cancel} while Submit waits to click the form's button
      chatSeen: "",
      paneShown: null, // the tab last rendered, so switching tabs starts each at its own place
    };
    let toastTimer = 0;

    const css = `
      :host { all: initial; }
      :host::backdrop { display: none !important; }
      .wrap {
        color-scheme: light dark;
        --bg: light-dark(#ffffff, #17181e);
        --fg: light-dark(#18181b, #ececf1);
        --muted: light-dark(#5f6673, #9ca3af);
        --line: light-dark(#e5e7eb, #2c2d36);
        --soft: light-dark(#f4f4f6, #20212a);
        --hover: light-dark(#ececf1, #2a2b35);
        --raise: light-dark(#f8f9fb, #1e2028);
        --sunk: light-dark(#f6f7f9, #131419);
        --accent: light-dark(#078651, #34d399);
        --accent-soft: light-dark(#ecfdf5, #064e3b88);
        --accent-fg: light-dark(#ffffff, #052e1f);
        --good: light-dark(#15803d, #86efac);
        --good-soft: light-dark(#dcfce7, #14532d55);
        --warn: light-dark(#b45309, #fcd34d);
        --warn-soft: light-dark(#fef3c7, #78350f66);
        --bad: light-dark(#b91c1c, #fca5a5);
        --bad-soft: light-dark(#fee2e2, #7f1d1d55);
        --badge-bad: #b91c1c; --badge-ok: #15803d;
        font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg);
        -webkit-font-smoothing: antialiased;
      }
      .wrap[data-theme="light"] { color-scheme: light; }
      .wrap[data-theme="dark"] { color-scheme: dark; }
      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
        .spin { animation: none; border-top-color: var(--line); border-right-color: var(--accent); }
      }
      @media (forced-colors: active) {
        .p { border: 1px solid CanvasText; }
        .bar i { forced-color-adjust: none; }
      }
      .p, .launcher { pointer-events: auto; }
      :host([data-applyshortly-executing]) .p, :host([data-applyshortly-executing]) .launcher { pointer-events: none; }
      .p { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; width: 380px;
        max-width: calc(100vw - 32px); height: min(680px, calc(100vh - 32px)); min-height: 0; max-height: calc(100vh - 32px); display: flex; flex-direction: column;
        background: var(--bg); border: 1px solid var(--line); border-radius: 14px;
        box-shadow: 0 18px 48px rgba(0,0,0,.22), 0 2px 6px rgba(0,0,0,.08); overflow: hidden;
        }
      .p > :not(.body) { flex-shrink: 0; }
      .p.enter { animation: in .18s ease-out; }
      @keyframes in { from { opacity: 0; transform: translateY(8px); } }
      .h { display: flex; align-items: center; gap: 6px; padding: 14px 8px 12px 14px; background: var(--raise); }
      .h .t { margin-left: 4px; }
      .mark { flex: none; width: 32px; height: 32px; border-radius: 9px; display: grid; place-items: center;
        /* Embedded from frontend/public/favicon.svg so the panel needs no exposed extension resources. */
        background: url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2032%2032%22%3E%0A%20%20%3Crect%20width%3D%2232%22%20height%3D%2232%22%20rx%3D%227%22%20fill%3D%22%23059669%22%2F%3E%0A%20%20%3Cg%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%223.5%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%0A%20%20%20%20%3Cpath%20d%3D%22M8%2024%2015%208h2l4%209%22%2F%3E%0A%20%20%20%20%3Cpath%20d%3D%22M12%2019h13m-4-4%204%204-4%204%22%2F%3E%0A%20%20%3C%2Fg%3E%0A%3C%2Fsvg%3E%0A") center / contain no-repeat; }
      .t { flex: 1; min-width: 0; }
      .t b { display: block; font-size: 15px; font-weight: 650; letter-spacing: -.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .t small { display: block; color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .icon { border: 0; background: transparent; color: var(--muted); width: 36px; height: 36px; border-radius: 8px;
        font-size: 18px; line-height: 1; cursor: pointer; display: grid; place-items: center; padding: 0; }
      .icon:hover { background: var(--soft); color: var(--fg); }
      .hero { padding: 0 14px 12px; }
      .hero strong { display: block; font-size: 15px; }
      .bar { height: 6px; border-radius: 99px; background: var(--soft); margin: 8px 0 4px; overflow: hidden; }
      .bar i { display: block; height: 100%; border-radius: 99px; background: var(--accent); transition: width .3s; }
      .bar.full i { background: var(--good); }
      .meta { color: var(--muted); font-size: 12px; }
      .body { flex: 1 1 auto; min-height: 0; overflow: auto; border-top: 1px solid var(--line); padding: 10px 12px 12px; }
      .chip { flex: none; font-size: 12px; padding: 1px 7px; border-radius: 99px; background: var(--bg);
        color: var(--muted); border: 1px solid var(--line); white-space: nowrap; }
      .recheck { margin: 0 0 10px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--soft); }
      .recheck-h { font-size: 12.5px; font-weight: 600; margin-bottom: 6px; }
      .recheck-chips { display: flex; flex-wrap: wrap; gap: 5px; }
      .recheck-chips .chip { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
      .acts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
      button.b { font: inherit; font-size: 12.5px; border-radius: 8px; padding: 5px 10px; border: 1px solid var(--line);
        background: var(--bg); color: var(--fg); cursor: pointer; white-space: nowrap; }
      button.b:hover:not(:disabled) { background: var(--hover); }
      button.b:disabled { opacity: .6; cursor: default; }
      button.b.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
      button.b.primary:hover { filter: brightness(1.08); background: var(--accent); }
      button.b:disabled { opacity: 1; cursor: not-allowed; filter: none; }
      button.b.primary:disabled { background: var(--soft); border-color: var(--line); color: var(--muted); }
      button.b.ghost { border-color: transparent; background: transparent; color: var(--accent); padding: 5px 6px; }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
      .f { display: flex; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--line); align-items: center; }
      .f .grow { flex: 1; }
      .alog { list-style: none; margin: 0; padding: 0; font-size: 13px; }
      .alog li { padding: 4px 0; border-bottom: 1px solid var(--line); color: var(--muted); }
      .alog li:last-child { color: var(--fg); }
      details > summary { cursor: pointer; color: var(--muted); font-size: 13px; margin: 2px 0 6px; }
      .msg { margin: 4px 0 8px; padding: 12px; border-radius: 10px; }
      .msg.bad { background: var(--bad-soft); }
      .msg.bad b { color: var(--bad); }
      .msg.good { background: var(--good-soft); }
      .msg.good b { color: var(--good); }
      .msg p { margin: 4px 0 10px; }
      .busy { display: flex; gap: 10px; align-items: center; padding: 18px 14px; border-top: 1px solid var(--line); color: var(--muted); }
      .spin { flex: none; width: 18px; height: 18px; border-radius: 50%; border: 2px solid var(--line);
        border-top-color: var(--accent); animation: spin .8s linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }
      .toast { margin: 0 12px 10px; padding: 8px 10px; border-radius: 8px; background: var(--fg); color: var(--bg);
        font-size: 13px; animation: in .15s ease-out; display: flex; gap: 8px; align-items: flex-start; }
      .toast .grow { flex: 1; min-width: 0; }
      .toast.sticky { border-left: 4px solid var(--warn); }
      .toast button.b { color: inherit; border-color: transparent; text-decoration: underline; padding: 0 4px; }
      .toast button.b:hover:not(:disabled) { background: transparent; }
      .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
      .p:focus { outline: none; }
      .icon svg { width: 18px; height: 18px; }
      .why { padding: 8px 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; }
      .f.counting { background: var(--warn-soft); }
      .f.counting .cd { font-weight: 600; color: var(--warn); }
      .chat { display: flex; flex-direction: column; gap: 8px; min-height: 140px; }
      .bubble { max-width: 88%; padding: 8px 11px; border-radius: 12px; white-space: pre-wrap; word-break: break-word; line-height: 1.5; }
      .bubble.assistant { white-space: normal; display: flex; flex-direction: column; gap: 8px; }
      .bubble.assistant p { margin: 0; }
      .bubble.user { align-self: flex-end; background: var(--accent); color: var(--accent-fg); border-bottom-right-radius: 4px; }
      .bubble.assistant { width: fit-content; max-width: 100%; box-sizing: border-box; background: var(--soft); border-top-left-radius: 4px; }
      .turn { display: flex; align-items: flex-start; gap: 8px; }
      .avatar { flex: none; display: grid; place-items: center; width: 24px; height: 24px; margin-top: 2px; border-radius: 50%;
        background: var(--accent-soft); color: var(--accent); }
      .avatar svg { width: 14px; height: 14px; }
      .said { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
      .said .filled { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
      .said .filled li { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .said .filled li span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .said .filled svg { flex: none; width: 14px; height: 14px; color: var(--good); }
      .bubble.assistant.question { gap: 4px; }
      .question p { margin: 0; word-break: break-word; }
      .question .step { font-size: 11px; font-weight: 600; color: var(--muted); }
      .question .note { font-size: 12px; color: var(--muted); }
      .question .quick { padding-top: 4px; }
      .said .warn { margin: 0; color: var(--bad); font-size: 12px; }
      .quick { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; max-width: 100%; }
      .quick.options-list { flex-direction: column; flex-wrap: nowrap; max-height: 240px; overflow-y: auto; overscroll-behavior: contain; padding: 4px; }
      .quick.options-list button { flex-shrink: 0; width: 100%; text-align: left; border-radius: 8px; padding: 8px 10px; }
      .quick button { font: inherit; font-size: 12.5px; border-radius: 99px; padding: 4px 11px; cursor: pointer;
        border: 1px solid var(--accent); color: var(--accent); background: var(--bg);
        min-width: 0; max-width: 100%; box-sizing: border-box; white-space: normal; overflow-wrap: anywhere; line-height: 1.4; }
      .quick button:hover:not(:disabled) { background: var(--accent-soft); }
      .quick button:disabled { opacity: .6; cursor: default; }
      .quick-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; padding-top: 6px; min-width: 0; max-width: 100%; }
      .quick-actions button { font: inherit; font-size: 12px; padding: 2px 0; cursor: pointer;
        border: 0; border-radius: 4px; background: transparent; color: var(--muted);
        text-decoration: underline; text-decoration-color: transparent; text-underline-offset: 2px; }
      .quick-actions button:hover:not(:disabled) { color: var(--fg); text-decoration-color: currentColor; }
      .quick-actions button:disabled { opacity: .5; cursor: default; }
      .thinking { align-self: flex-start; padding-left: 32px; display: flex; gap: 8px; align-items: center; color: var(--muted); font-size: 13px; }
      .thinking .spin { width: 14px; height: 14px; }
      .composer { padding: 10px 12px; border-top: 1px solid var(--line); }
      /* The input and its Send button share one box, so they line up whatever the text's height. */
      .composer .box { display: flex; align-items: flex-end; gap: 6px; padding: 4px 4px 4px 10px;
        border: 1px solid var(--line); border-radius: 12px; background: var(--bg); }
      .composer .box:focus-within { outline: 2px solid var(--accent); outline-offset: -1px; }
      .composer textarea { flex: 1; box-sizing: border-box; min-height: 32px; max-height: 120px; margin: 0; padding: 6px 0;
        resize: none; border: 0; outline: none; background: transparent; color: var(--fg); font: inherit; font-size: 13.5px; line-height: 20px; }
      .composer .send { flex: none; display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border-radius: 8px; }
      .composer .send svg { width: 16px; height: 16px; }
      .composer .hint { display: block; color: var(--muted); font-size: 11px; margin: 6px 2px 0; }
      .hero-top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
      .hero .count { font-size: 12.5px; font-variant-numeric: tabular-nums; color: var(--muted); }
      .bar.indeterminate i { width: 40%; animation: bar-slide 1.4s ease-in-out infinite; }
      @keyframes bar-slide { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
      @media (prefers-reduced-motion: reduce) { .bar.indeterminate i { animation: none; width: 100%; opacity: .35; } }
      .sub { padding: 0 14px 8px; font-size: 12px; color: var(--muted); }
      details.sub > summary { font-size: 12px; margin: 0; }
      .f .submit-main { flex: 1.6 1 0; min-width: 0; white-space: nowrap; font-weight: 600; }
      .f .submit-main.secondary { flex: 1 1 0; font-weight: 500; font-size: 12px; background: transparent; color: var(--muted); }
      .f.wrap-actions { flex-wrap: wrap; }
      .f .submit-hint { flex: 1 0 100%; color: var(--warn); font-size: 11.5px; }
      .f .hint-row { display: flex; align-items: center; gap: 8px; flex: 1 0 100%; }
      .f .hint-row .submit-hint { flex: 1 1 0; }
      /* The Apply button: one tab docked to the right edge, near the bottom until dragged up or down. */
      .launcher { position: fixed; right: 0; bottom: 24px; z-index: 2147483647; touch-action: none; user-select: none; }
      .launcher.enter { animation: edge-in .18s ease-out; }
      @keyframes edge-in { from { opacity: 0; transform: translateX(12px); } }
      .launcher-go { display: flex; align-items: center; gap: 8px; height: 40px; padding: 0 14px 0 12px; border: 0;
        border-radius: 12px 0 0 12px; background: var(--accent); color: var(--accent-fg); font: inherit; font-size: 14px;
        font-weight: 600; white-space: nowrap; cursor: pointer;
        box-shadow: 0 6px 20px rgba(0,0,0,.18), 0 1px 3px rgba(0,0,0,.12); transition: padding-right .15s ease, filter .15s ease; }
      .launcher-go:hover { filter: brightness(1.06); padding-right: 18px; }
      .launcher-go svg { flex: none; width: 18px; height: 18px; stroke-width: 2.6; }
      .launcher-sep { align-self: stretch; width: 1px; margin: 11px 0; background: currentColor; opacity: .35; }
      .launcher-pct { font-variant-numeric: tabular-nums; }
      .launcher-pct small { font-size: 12px; font-weight: 500; opacity: .85; }
      /* × to hide it: a small badge on its corner, shown on hover or keyboard focus (always on touch screens). */
      .launcher-close { position: absolute; top: -8px; left: -8px; display: grid; place-items: center; width: 20px; height: 20px;
        padding: 0; border: 1px solid var(--line); border-radius: 50%; background: var(--bg); color: var(--muted);
        font: inherit; font-size: 13px; line-height: 1; cursor: pointer; box-shadow: 0 1px 4px rgba(0,0,0,.18);
        opacity: 0; transform: scale(.8); transition: opacity .12s ease, transform .12s ease; }
      .launcher:hover .launcher-close, .launcher:focus-within .launcher-close { opacity: 1; transform: none; }
      .launcher-close:hover { color: var(--fg); }
      @media (hover: none) { .launcher-close { opacity: 1; transform: none; } }
      .launcher.dragging, .launcher.dragging button { cursor: grabbing; }
      .launcher.dragging .launcher-go { box-shadow: 0 10px 28px rgba(0,0,0,.26); }
      .jc { display: flex; flex-direction: column; gap: 12px; font-size: 13px; }
      .jc h3 { margin: 0 0 6px; font-size: 11.5px; font-weight: 600; letter-spacing: .02em; text-transform: uppercase; color: var(--muted); }
      .jc p { margin: 0; }
      .jc-band strong { display: block; font-size: 14px; }
      .jc-band small, .jc-note { color: var(--muted); font-size: 12px; }
      .jc-tag { display: inline-block; margin-left: 6px; font-size: 11px; padding: 0 6px; border-radius: 99px; background: var(--soft); color: var(--muted); vertical-align: middle; }
      .jc-note { display: flex; gap: 6px; align-items: center; }
      .jc-note .spin { width: 12px; height: 12px; }
      .jc-chips { display: flex; flex-wrap: wrap; gap: 4px; }
      .jc-chips .chip.good { color: var(--good); border-color: var(--good-soft); background: var(--good-soft); }
      .jc-chips .chip.miss { color: var(--warn); border-color: var(--warn-soft); background: var(--warn-soft); }
      .jc-reasons { margin: 0; padding-left: 18px; color: var(--muted); }
      .jc-sec { border-top: 1px solid var(--line); padding-top: 10px; }
      .jc-row { display: flex; flex-direction: column; gap: 4px; padding: 6px 0; }
      .jc-row + .jc-row { border-top: 1px dashed var(--line); }
      .jc-row .acts { margin-top: 2px; }
      .jc-warn { margin: 0; padding: 6px 10px 6px 24px; border-radius: 8px; background: var(--warn-soft); color: var(--warn); font-size: 12px; }
      .jc-warn li + li { margin-top: 2px; }
      .jc-quote { padding: 8px 10px; border-radius: 8px; background: var(--soft); white-space: pre-wrap; max-height: 160px; overflow: auto; }
      .jc-err { padding: 8px 10px; border-radius: 8px; background: var(--bad-soft); }
      .jc-foot { display: flex; justify-content: flex-end; align-items: center; color: var(--muted); font-size: 12px; }
      /* The panel is a sidebar: docked to the window's right edge at full height, over the page. */
      .p.side { top: 0; right: 0; bottom: 0; left: auto; width: min(400px, 100vw); max-width: 100vw; height: 100vh; height: 100dvh;
        max-height: none; border-radius: 0; border-width: 0 0 0 1px; box-shadow: -14px 0 36px rgba(0,0,0,.16), -1px 0 4px rgba(0,0,0,.06); }
      /* A small slide and fade in as the page makes room, and back out when closed. */
      .p.side.enter { animation: side-in .16s ease-out; }
      .p.side.leaving { animation: side-out .14s ease-in forwards; pointer-events: none; }
      @keyframes side-in { from { opacity: 0; transform: translateX(16px); } }
      @keyframes side-out { to { opacity: 0; transform: translateX(16px); } }
      @media (prefers-reduced-motion: reduce) { .p.side.enter, .p.side.leaving { animation: none; } }
      .h .spin { width: 14px; height: 14px; margin: 0 6px; }
      /* The match score, right under the header: shown as soon as the sidebar opens; "Why" unfolds the details. */
      details.match, div.match { background: var(--raise); border-bottom: 1px solid var(--line); }
      details.match:has(+ .tabs-wrap), div.match:has(+ .tabs-wrap) { border-bottom: 0; }
      details.match > summary { list-style: none; display: flex; align-items: center; gap: 12px; margin: 0; padding: 2px 14px 14px; color: var(--fg); font-size: 13px; cursor: pointer; }
      details.match > summary::-webkit-details-marker { display: none; }
      .match-num { --ring: var(--accent); flex: none; display: grid; place-items: center; width: 52px; height: 52px; border-radius: 50%;
        font-size: 15px; font-weight: 700; letter-spacing: -.02em; color: var(--fg); font-variant-numeric: tabular-nums;
        background: radial-gradient(closest-side, var(--raise) 82%, transparent 84%), conic-gradient(var(--ring) calc(var(--p, 0) * 1%), var(--line) 0); }
      .match-num.weak { --ring: var(--warn); }
      .match-num.none { --ring: var(--line); color: var(--muted); }
      .match-band { flex: 1; min-width: 0; display: flex; flex-direction: column; }
      .match-band { gap: 2px; }
      .match-band strong { font-size: 14px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .match-band small { color: var(--muted); font-size: 12px; line-height: 1.4; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
      .match-band small.jc-note { display: flex; }
      .match-band .spin { width: 12px; height: 12px; }
      .match-why { flex: none; align-self: center; padding: 3px 8px 3px 10px; border-radius: 99px; background: var(--soft); color: var(--muted); font-size: 12px; font-weight: 600; }
      details.match > summary:hover .match-why { color: var(--fg); background: var(--hover); }
      .match-why::after { content: "▾"; display: inline-block; margin-left: 3px; font-size: 13px; line-height: 1; vertical-align: -1px; transition: transform .15s; }
      details.match[open] .match-band small:not(.jc-note) { display: none; } /* the full fit summary is right below */
      details.match[open] .match-why::after { transform: rotate(180deg); }
      details.match > .jc { padding: 0 14px 12px; max-height: 42vh; overflow: auto; }
      div.match { padding: 2px 14px 14px; }
      /* Two tabs: the chat (the autofill) and the tailoring. */
      .tabs-wrap { padding: 0 14px 12px; background: var(--raise); border-bottom: 1px solid var(--line); }
      .tabs { display: flex; gap: 2px; padding: 3px; border-radius: 10px; background: var(--soft); }
      .tab { flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 6px; border: 0; border-radius: 8px;
        background: transparent; color: var(--muted); font: inherit; font-size: 13px; font-weight: 600; padding: 6px 8px; cursor: pointer; transition: background .12s, color .12s; }
      .tab:hover { color: var(--fg); }
      .tab[aria-selected="true"] { color: var(--fg); background: light-dark(#ffffff, #2c2e38); box-shadow: 0 1px 2px rgba(0,0,0,.12), 0 0 0 1px var(--line); }
      .tab .spin { width: 12px; height: 12px; }
      .tab .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warn); }
      .tabs-wrap + .run-hero, .tabs-wrap + .body, .match + .body, .run-hero + .body { border-top: 0; }
      .run-hero { padding: 10px 14px; border-bottom: 1px solid var(--line); }
      .body > .busy { border-top: 0; padding: 8px 2px; }
      /* The Chat tab's one next step, pinned above the message box: Autofill, Pause, Submit; then this application's options. */
      .act { display: flex; flex-direction: column; gap: 10px; padding: 12px; border-top: 1px solid var(--line); background: var(--sunk); }
      .act .f { padding: 0; border-top: 0; }
      .act .f.counting { padding: 8px 10px; border-radius: 10px; }
      .act + .composer { border-top: 0; padding-top: 0; }
      button.b.act-go { width: 100%; padding: 11px 14px; border-radius: 10px; font-size: 14.5px; font-weight: 650; letter-spacing: -.005em;
        box-shadow: inset 0 1px 0 rgba(255,255,255,.22), 0 8px 20px -10px var(--accent); transition: filter .12s, transform .12s; }
      button.b.act-go:active:not(:disabled) { transform: translateY(1px); }
      /* Before Autofill: the ready list and the Fill button sit in the middle of the empty pane. */
      .body.prefill { display: flex; flex-direction: column; gap: 14px; padding: 16px 18px 24px; }
      .body.prefill > :first-child { margin-top: auto; }
      .body.prefill > :last-child { margin-bottom: auto; }
      .body.prefill .ready-list { margin: 0; }
      .pre { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 6px; }
      .pre-icon { display: grid; place-items: center; width: 48px; height: 48px; margin-bottom: 6px; border-radius: 14px; background: var(--accent-soft); color: var(--accent); }
      .pre-icon.muted { background: var(--soft); color: var(--muted); border: 1px solid var(--line); }
      .pre-icon svg { width: 24px; height: 24px; }
      .pre-pill { display: inline-flex; align-items: center; gap: 6px; margin-bottom: 4px; padding: 4px 10px; border-radius: 99px;
        background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 600; }
      .pre-pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
      .pre-pill.good { background: var(--good-soft); color: var(--good); }
      .pre-pill.warn { background: var(--warn-soft); color: var(--warn); }
      .pre-title { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: -.015em; }
      .pre-text { margin: 0; max-width: 300px; color: var(--muted); font-size: 13px; line-height: 1.5; }
      .pre-acts { display: flex; flex-direction: column; gap: 8px; width: 100%; max-width: 320px; margin: 2px auto 0; }
      button.b.act-sub { width: 100%; padding: 9px 14px; border-radius: 10px; font-size: 13.5px; font-weight: 550;
        background: var(--soft); border-color: var(--line); color: var(--fg); }
      button.b.act-sub:hover:not(:disabled) { background: var(--hover); }
      .pre-acts button.b.ghost { align-self: center; font-size: 12.5px; font-weight: 550; padding: 6px 10px; }
      .pre-acts button.b.ghost:hover:not(:disabled) { background: var(--soft); }
      .pre-foot { margin: -4px 0 0; text-align: center; color: var(--muted); font-size: 12px; }
      .pre-foot.on { color: var(--warn); }
      .opts { display: flex; flex-wrap: wrap; gap: 5px; }
      .opt { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 4px 10px 4px 6px; border-radius: 99px;
        border: 1px solid var(--line); background: var(--bg); color: var(--fg); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; }
      .opt:hover { background: var(--hover); }
      /* Off: a hollow ring and muted label; on: a filled dot. The shape differs too, so the state never rests on colour alone. */
      .opt[aria-pressed="false"] { color: var(--muted); }
      .opt .dot { flex: none; position: relative; width: 22px; height: 13px; border-radius: 99px; background: transparent; box-shadow: inset 0 0 0 1.5px var(--muted); transition: background .15s; }
      .opt .dot::after { content: ""; position: absolute; top: 3px; left: 3px; width: 7px; height: 7px; border-radius: 50%; background: var(--muted); transition: transform .15s, background .15s; }
      .opt[aria-pressed="true"] .dot { background: var(--accent); box-shadow: none; }
      .opt[aria-pressed="true"] .dot::after { background: var(--accent-fg); transform: translateX(9px); }
      .opt[data-opt="autoApply"][aria-pressed="true"] { border-color: color-mix(in srgb, var(--warn) 45%, var(--line)); background: var(--warn-soft); }
      .opt[data-opt="autoApply"][aria-pressed="true"] .dot { background: var(--warn); }
      .card-err { margin: 0 0 10px; }
      /* The Settings tab: the account, then the switches the toolbar popup used to hold. */
      .set-sec { padding: 4px 2px 12px; border-bottom: 1px solid var(--line); margin-bottom: 12px; font-size: 13px; }
      .set-sec h3 { margin: 0 0 8px; font-size: 11.5px; font-weight: 600; letter-spacing: .02em; text-transform: uppercase; color: var(--muted); }
      .set-sec p { margin: 0 0 4px; }
      .set-sec .msg { margin: 0; }
      .set-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; cursor: pointer; }
      .set-row + .set-row { border-top: 1px solid var(--line); }
      .set-lbl { display: flex; flex-direction: column; min-width: 0; }
      .set-lbl b { font-size: 13px; font-weight: 600; }
      .set-lbl small { color: var(--muted); font-size: 12px; }
      /* Off: an outlined track with a grey thumb (3:1 against the panel); on: a filled track with a white thumb. */
      .set-switch { appearance: none; flex: none; position: relative; width: 36px; height: 20px; margin: 0; border-radius: 99px; background: var(--soft);
        box-shadow: inset 0 0 0 1.5px var(--muted); cursor: pointer; transition: background .15s; }
      .set-switch::after { content: ""; position: absolute; top: 4px; left: 4px; width: 12px; height: 12px; border-radius: 50%; background: var(--muted); transition: transform .15s, width .15s, height .15s, top .15s, left .15s; }
      .set-switch:checked { background: var(--accent); box-shadow: none; }
      .set-switch:checked::after { top: 2px; left: 2px; width: 16px; height: 16px; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.25); transform: translateX(16px); }
      .set-switch:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
      .seg { flex: none; display: inline-flex; padding: 2px; border: 1px solid var(--line); border-radius: 9px; }
      .seg button { border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 12.5px; padding: 4px 10px; border-radius: 7px; cursor: pointer; }
      .seg button[aria-checked="true"] { background: var(--accent); color: var(--accent-fg); font-weight: 600; }
      kbd { font: 12px ui-monospace, monospace; padding: 1px 5px; border: 1px solid var(--line); border-radius: 5px; background: var(--soft); }
      .tailor-pane .jc-foot { padding-top: 10px; border-top: 1px solid var(--line); }
      /* The Tailor tab opens with the user's profile as a card: initials, name, headline and years, then the top skills. */
      .jc-glance { display: flex; flex-direction: column; gap: 10px; padding: 12px; border: 1px solid var(--line); border-radius: 12px; background: var(--soft); }
      .jc-glance-h { display: flex; align-items: center; gap: 10px; min-width: 0; }
      .jc-avatar { flex: none; width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center;
        background: var(--accent-soft); color: var(--accent); font-size: 13.5px; font-weight: 700; letter-spacing: .02em; }
      .jc-who { flex: 1; min-width: 0; display: flex; flex-direction: column; }
      .jc-who b { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .jc-who small { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .jc-glance-edit { flex: none; border: 0; background: transparent; color: var(--accent); font: inherit; font-size: 12.5px; font-weight: 600;
        padding: 4px 6px; border-radius: 6px; cursor: pointer; }
      .jc-glance-edit:hover { background: var(--hover); }
      .jc-glance .jc-chips { gap: 5px; }
      .jc-glance .chip { font-size: 11.5px; padding: 2px 8px; background: var(--bg); color: var(--fg); border-color: var(--line); }
      .jc-glance + .jc-row { border-top: 0; }
      /* A long choice list says how many there are and that typing filters it. */
      .quick-hint { margin: 2px 0 0; font-size: 11.5px; color: var(--muted); }
      /* While a run is on, the score folds to one line so the chat gets the room. */
      details.match.compact > summary { padding-bottom: 8px; gap: 8px; }
      details.match.compact > summary { padding-top: 0; }
      details.match.compact .match-num { width: auto; height: auto; background: none; font-size: 15px; color: var(--ring); }
      details.match.compact .match-num.none { color: var(--muted); }
      details.match.compact .match-band { flex-direction: row; align-items: baseline; gap: 6px; }
      details.match.compact .match-band strong { font-size: 13px; font-weight: 600; }
      details.match.compact .match-band small:not(.jc-note) { display: none; }
      /* The header's Settings button: pressed while the Settings view is open. */
      .icon[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent); }
      .set-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-bottom: 1px solid var(--line); font-size: 13px; font-weight: 600; }
      .set-head .b.ghost { display: inline-flex; align-items: center; gap: 2px; padding: 4px 6px; }
      .set-head svg { width: 15px; height: 15px; }
      .set-head + .body, .h + .body { border-top: 1px solid var(--line); }
      .set-head + .body { border-top: 0; }
      .h + .run-hero { border-top: 1px solid var(--line); }
      /* Tailor rows: one main action, then Preview, a Download menu (PDF, Word) and an icon to regenerate. */
      .jc-row .acts { align-items: center; }
      .dl { position: relative; }
      .dl > summary { list-style: none; margin: 0; font: inherit; font-size: 12.5px; color: var(--fg); border: 1px solid var(--line); border-radius: 8px;
        padding: 5px 10px; background: var(--bg); display: inline-flex; align-items: center; gap: 4px; }
      .dl > summary::-webkit-details-marker { display: none; }
      .dl > summary::after { content: "▾"; font-size: 11px; color: var(--muted); }
      .dl > summary:hover { background: var(--hover); }
      .dl > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
      .dl-menu { position: absolute; z-index: 1; top: calc(100% + 4px); left: 0; display: flex; flex-direction: column; min-width: 150px; padding: 4px;
        border: 1px solid var(--line); border-radius: 10px; background: var(--bg); box-shadow: 0 8px 24px rgba(0,0,0,.16); }
      .dl-menu button.b { border: 0; text-align: left; }
      button.b.regen { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 0; color: var(--muted); }
      button.b.regen:hover:not(:disabled) { color: var(--fg); }
      button.b.regen svg { width: 15px; height: 15px; }
      .acts > .jc-letter { flex: 1 0 100%; }
      .jc-letter > summary { margin: 0 0 6px; }
      /* Before Autofill: what the sidebar already knows about this form and the user's setup. */
      .ready-list { list-style: none; margin: 10px 0 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(0, 1fr)); gap: 8px; font-size: 12px; }
      .ready-list li { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-width: 0; min-height: 58px;
        padding: 8px 6px; border-radius: 10px; background: var(--soft); color: var(--muted); text-align: center; }
      .ready-list li b { color: var(--fg); font-size: 18px; font-weight: 650; line-height: 1.2; font-variant-numeric: tabular-nums; }
      .ready-list li span { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ready-list svg { flex: none; width: 20px; height: 20px; margin: 1px 0 2px; }
      .ready-list .todo { background: var(--warn-soft); }
      .ready-list .ok svg { color: var(--good); }
      .ready-list .todo { color: var(--warn); }
      .ready-list .todo svg { color: var(--warn); }
    `;

    function el(tag: string, attrs: Record<string, any> = {}, ...children: any[]) {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === "onclick") node.addEventListener("click", (e) => { e.stopPropagation(); (v as any)(e); });
        else if (k === "class") node.className = v;
        else if (k === "style") node.style.cssText = v;
        else node.setAttribute(k, v === true ? "" : v);
      }
      for (const c of children.flat(Infinity)) if (c != null && c !== false) node.append(c);
      return node;
    }

    const btn = (label, onclick, cls = "", attrs = {}) => el("button", { class: `b ${cls}`, type: "button", onclick, ...attrs }, label);

    // A site's own modals (LinkedIn's Easy Apply, a native <dialog>, popovers) sit in the browser's
    // top layer, above any z-index, and a modal <dialog> makes everything outside it inert. So the
    // panel is a manual popover (top layer), lives inside an open modal dialog (the only place a
    // modal leaves clickable), and is raised again whenever the site puts something above it.
    const HOST_STYLE = {
      position: "fixed", inset: "auto 0 0 auto", width: "0", height: "0", margin: "0", padding: "0",
      border: "0", background: "transparent", overflow: "visible", display: "block", "z-index": "2147483647",
      // A site's modal library (Radix, MUI) sets pointer-events:none on body/html while its dialog is open; the panel would inherit it.
      "pointer-events": "auto",
    };
    let watching = false;
    let raiseQueued = false;
    let modalTimer: any = 0;
    let watchdogTimer: any = 0;
    let domObserver: MutationObserver | null = null;
    let observedRoot: Element | null = null;
    // True while the panel or the Apply button is meant to be on the page. A site that rebuilds
    // its whole document (a React app recovering from a hydration mismatch replaces <html>) takes
    // the host with it; the watchdog puts it back.
    let wanted = false;
    let onToggle: ((e: Event) => void) | null = null;
    let launcherToken = 0;

    function contextLost() {
      return typeof chrome !== "undefined" && Boolean(chrome.runtime) && !chrome.runtime.id;
    }

    // The sidebar takes its room from the page instead of covering it: while it is open, the page's
    // own width shrinks by the sidebar's, so the form and its Submit button stay in view. Narrow
    // windows keep the overlay (pushing would leave the page too little room). A site's fixed
    // header can still sit under it.
    const SIDEBAR_W = 400;
    const PUSH_MIN_W = 960;
    const SLIDE_MS = 160;
    let pushedFrom: [string, string] | null = null; // <html>'s own margin-right before the push, restored after
    let pushTimer: any = 0;
    let slideTimer: any = 0;
    let leaveTimer: any = 0;
    let resizeHooked = false;
    const motionOk = () => typeof matchMedia === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const sidebarOpen = () => Boolean(host?.isConnected && root?.querySelector(".p.side:not(.leaving)"));
    const executing = () => Boolean(host?.hasAttribute("data-applyshortly-executing"));
    const keepStyle = (s: CSSStyleDeclaration, prop: string): [string, string] => [s.getPropertyValue(prop), s.getPropertyPriority(prop)];
    const parseStyle = (raw: string | null): [string, string] | null => {
      if (raw == null) return null;
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
          return [parsed[0], parsed[1]];
        }
      } catch {
        // Ignore tampered or malformed host attributes.
      }
      return null;
    };
    const putStyle = (s: CSSStyleDeclaration, prop: string, [value, priority]: string[]) => {
      if (value) s.setProperty(prop, value, priority);
      else s.removeProperty(prop);
    };
    /** The page's width changes with a short transition, in step with the sidebar sliding. */
    function slidePage(html: HTMLElement) {
      if (!motionOk()) return;
      if (!html.hasAttribute("data-applyshortly-transition-from")) {
        html.setAttribute("data-applyshortly-transition-from", JSON.stringify(keepStyle(html.style, "transition")));
      }
      html.style.setProperty("transition", `margin-right ${SLIDE_MS}ms ease-out`, "important");
      clearTimeout(slideTimer);
      slideTimer = setTimeout(() => {
        const kept = parseStyle(html.getAttribute("data-applyshortly-transition-from"));
        if (kept) putStyle(html.style, "transition", kept);
        html.removeAttribute("data-applyshortly-transition-from");
      }, SLIDE_MS + 60);
    }
    function pushPage(want) {
      clearTimeout(pushTimer);
      const html = document.documentElement;
      const on = Boolean(want) && innerWidth >= PUSH_MIN_W;
      if (on === Boolean(pushedFrom)) return;
      // Never shift the layout while the agent is carrying out an action: try again just after it.
      if (executing()) {
        pushTimer = setTimeout(() => pushPage(sidebarOpen()), 250);
        return;
      }
      slidePage(html);
      if (on) {
        // The page's own value is kept on <html> too: a panel left behind by an extension reload
        // can't restore it, so the next one restores the original rather than the old push.
        pushedFrom = parseStyle(html.getAttribute("data-applyshortly-push-from")) ?? keepStyle(html.style, "margin-right");
        html.setAttribute("data-applyshortly-push-from", JSON.stringify(pushedFrom));
        html.style.setProperty("margin-right", `${SIDEBAR_W}px`, "important");
      } else {
        putStyle(html.style, "margin-right", pushedFrom);
        html.removeAttribute("data-applyshortly-push-from");
        pushedFrom = null;
      }
      if (!resizeHooked) {
        resizeHooked = true;
        addEventListener("resize", () => pushPage(sidebarOpen()), { passive: true });
      }
    }
    /** Takes the panel off the page and gives the page its width back; the sidebar slides out first. */
    function removeHost({ animate = true } = {}) {
      wanted = false;
      clearTimeout(leaveTimer);
      const p = host?.isConnected ? root?.querySelector(".p.side") : null;
      pushPage(false);
      if (animate && p && motionOk()) {
        p.classList.add("leaving");
        // Reopened meanwhile, the sidebar was redrawn (this one is gone): keep the host.
        leaveTimer = setTimeout(() => { if (p.isConnected) host?.remove(); }, 140);
        return;
      }
      host?.remove();
    }

    function teardownOrphan() {
      clearInterval(modalTimer);
      modalTimer = 0;
      clearInterval(watchdogTimer);
      watchdogTimer = 0;
      domObserver?.disconnect();
      domObserver = null;
      observedRoot = null;
      if (onToggle) {
        document.removeEventListener("toggle", onToggle, true);
        onToggle = null;
      }
      watching = false;
      removeHost({ animate: false });
    }

    function topModal() {
      let top = null;
      for (const d of document.querySelectorAll("dialog")) {
        try { if (d.matches(":modal")) top = d; } catch { /* no :modal support */ }
      }
      return top;
    }

    function raise() {
      if (contextLost()) { teardownOrphan(); return; }
      if (!host?.parentNode) return; // closed by the user
      const home = topModal() ?? document.documentElement;
      // Moving the host and re-entering the top layer both drop focus: keep the user's typing.
      const focused = root.activeElement;
      const caret = typeof focused?.selectionStart === "number" ? focused.selectionStart : null;
      if (host.parentNode !== home) home.append(host);
      if (host.inert) host.inert = false;
      try {
        if (host.matches(":popover-open")) host.hidePopover();
        host.showPopover();
      } catch { /* no Popover API: the z-index still applies */ }
      if (focused && root.activeElement !== focused) {
        focused.focus({ preventScroll: true });
        if (caret != null) focused.setSelectionRange?.(caret, caret);
      }
      clearInterval(modalTimer);
      // A modal removed from the page without closing takes the panel with it: bring it back.
      if (home !== document.documentElement) {
        modalTimer = setInterval(() => {
          if (contextLost()) { teardownOrphan(); return; }
          if (host.parentNode === home && host.isConnected && topModal() === home) return;
          if (host.parentNode === home) document.documentElement.append(host);
          raise();
        }, 500);
      }
    }

    function queueRaise() {
      if (contextLost()) { teardownOrphan(); return; }
      if (raiseQueued) return;
      raiseQueued = true;
      queueMicrotask(() => { raiseQueued = false; raise(); });
    }

    function watch() {
      if (watching) return;
      watching = true;
      const ours = (node) =>
        node === host ||
        node?.tagName?.toLowerCase() === "jobhunt-autofill-panel" ||
        node?.hasAttribute?.("data-applyshortly-screenshot-refs");
      // Popovers announce themselves with a toggle event, which doesn't bubble: listen in capture.
      onToggle = (e) => {
        if (contextLost()) { teardownOrphan(); return; }
        if (!ours(e.target) && (e as any).newState === "open") queueRaise();
      };
      document.addEventListener("toggle", onToggle, true);
      // A dialog opened with showModal() or closed again flips its `open` attribute; a site that
      // marks the panel inert (focus traps do) gets it undone.
      // Watchdog: if clicks at the panel's centre don't reach it (a site made it inert, covered it or
      // turned pointer events off), raise it again and restore its own hit-testing. Otherwise it stays dead until a reload.
      watchdogTimer = setInterval(() => {
        if (contextLost()) { teardownOrphan(); return; }
        if (!host?.isConnected) {
          // The page dropped the host: show it again, unless another panel took its place.
          if (wanted && !document.querySelector("jobhunt-autofill-panel")) render();
          return;
        }
        if (host.hasAttribute("data-applyshortly-executing")) return;
        const box = root.querySelector(".p, .launcher")?.getBoundingClientRect();
        if (!box || !box.width) return;
        const x = Math.min(Math.max(box.left + box.width / 2, 0), innerWidth - 1), y = Math.min(Math.max(box.top + box.height / 2, 0), innerHeight - 1);
        if (document.elementFromPoint(x, y) === host) return;
        host.style.setProperty("pointer-events", "auto", "important");
        if (host.closest("[inert]") && host.parentNode !== document.documentElement) document.documentElement.append(host);
        raise();
      }, 1000);
      // Node-based UI tests may return a timer object; browsers return a numeric id.
      (watchdogTimer as any)?.unref?.();
      domObserver = new MutationObserver((records) => {
        if (contextLost()) { teardownOrphan(); return; }
        if (records.some((r) => (r.target === host && host.inert) || (!ours(r.target) && r.target instanceof HTMLDialogElement))) queueRaise();
      });
      observeDialogs();
    }

    /** Watches the current <html>: a site can replace it, and the old one no longer reports. */
    function observeDialogs() {
      if (!domObserver || observedRoot === document.documentElement) return;
      domObserver.disconnect();
      observedRoot = document.documentElement;
      domObserver.observe(observedRoot, { subtree: true, attributes: true, attributeFilter: ["open", "inert"] });
    }

    function ensure() {
      // Remove any orphaned panel left behind by an earlier extension load so two hosts never fight for the top layer.
      for (const stale of document.querySelectorAll("jobhunt-autofill-panel")) {
        if (stale !== host) stale.remove();
      }
      wanted = true;
      if (host?.isConnected) return;
      if (!host) {
        host = document.createElement("jobhunt-autofill-panel");
        root = host.attachShadow({ mode: "closed" });
        host.setAttribute("popover", "manual");
        holdRendersWhilePressed();
        for (const [prop, value] of Object.entries(HOST_STYLE)) host.style.setProperty(prop, value, "important");
      }
      document.documentElement.append(host);
      watch();
      observeDialogs();
      raise();
    }

    /**
     * Agent updates re-render the panel several times a second while it fills. Replacing a button
     * between the press and the release loses the click (and a drag), so redraws wait until the
     * pointer is released; the click on the element under it fires first.
     */
    let pressed = false, renderHeld = false, pressTimer = null;
    // The agent clicks and types with the same mouse and keyboard as the user, so one of its clicks
    // would end a drag of the panel: while the panel is held, the agent's input waits (see TabDriver).
    let agentHeld = false;
    const tellAgent = (down) => {
      if (down === agentHeld || (down && !agentLive())) return;
      agentHeld = down;
      try { void chrome.runtime.sendMessage({ type: "panelPointer", down }).catch(() => {}); } catch { /* extension reloaded */ }
    };
    function holdRendersWhilePressed() {
      root.addEventListener("pointerdown", () => {
        pressed = true;
        tellAgent(true);
        clearTimeout(pressTimer);
        pressTimer = setTimeout(release, 15000); // a lost pointerup never freezes the panel
      }, true);
      const release = () => {
        if (!pressed) return;
        pressed = false;
        tellAgent(false);
        clearTimeout(pressTimer);
        if (renderHeld) setTimeout(() => { if (renderHeld && !pressed) render(); }, 0);
      };
      for (const type of ["pointerup", "pointercancel"]) root.addEventListener(type, release, true);
      for (const type of ["pointerup", "pointercancel", "blur"]) addEventListener(type, release, true);
    }

    function focusField(field) {
      const target = ctl.outlineTarget(field);
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      if (field.kind === "text" || field.kind === "select") field.el.focus({ preventScroll: true });
      target.animate?.(
        [{ boxShadow: "0 0 0 0 rgba(7,134,81,.6)" }, { boxShadow: "0 0 0 14px rgba(7,134,81,0)" }],
        { duration: 900, iterations: 2, delay: 250 },
      );
    }

    // A confirmation ("Submit cancelled") fades after a few seconds. A message the user has to act
    // on or could miss (why nothing was submitted, an error) stays until they dismiss it.
    function toast(text, { persist = false } = {}) {
      view.toast = text;
      view.toastPersist = persist;
      clearTimeout(toastTimer);
      if (!persist) toastTimer = setTimeout(() => { view.toast = null; render(); }, 5000);
      render();
    }

    function dismissToast() {
      clearTimeout(toastTimer);
      view.toast = null;
      render();
    }

    function setMinimized(value) {
      if (value) view.countdown?.cancel(); // never submit from a panel the user can't see
      view.minimized = value;
      render();
      // Every caller is the user minimising or reopening: keep keyboard focus on what they act on.
      if (!value) root.querySelector(".p")?.focus({ preventScroll: true });
    }

    /**
     * What, if anything, needs the user's answers now: the agent asking a question, or required
     * fields still empty once nothing is filling the form. Only these open the sidebar on their own.
     */
    function attention() {
      const a = ctl.agent;
      if (a?.status === "waiting") return `waiting:${a.question?.kind ?? ""}:${a.question?.text ?? a.question?.label ?? ""}`;
      if (agentBusy() || ctl.submittedReported || !ctl.state?.ctx || view.busy) return null;
      return P.missingRequired(ctl.state.results ?? [], ctl.state.readiness ?? a?.readiness).count ? "missing" : null;
    }

    /** Something is open beyond the job card: a run, its start, or why it couldn't start. */
    const active = () => Boolean(ctl.state?.ctx || ctl.submittedReported || ctl.agent || view.busy || view.error);

    /**
     * Closes the sidebar. During a run it is only hidden: the run goes on, a new question opens it
     * again, and so does the toolbar icon. Otherwise it stays closed on this page until the icon.
     */
    function close() {
      view.countdown?.cancel(); // never submit from a panel the user can't see
      if (active()) return setMinimized(true);
      view.jobOpen = false;
      if (view.launcher) return render(); // back to the Apply button
      ctl.dismissLauncher?.();
      if (launcherWanted()) return render(); // back to the job page's Apply button
      removeHost();
    }

    /**
     * On a job page with no application form, the Apply button floats on the same edge once the
     * match score is final ("Apply · 82% match"). A click starts a run, which opens the job's
     * application form (behind its Apply button or in a pop-up) and fills it.
     */
    function jobApplyScore() {
      if (active() || view.launcher || view.jobApplyHidden || !jobShown()) return null;
      if (ctl.job.status !== "ready" || ctl.job.busy?.kind === "score") return null; // the AI score replaces the estimate first
      const m = J.cardModel(ctl.job.data);
      return m.status === "filtered" ? null : m.score;
    }

    /** The Apply button shows while the sidebar is closed: on a page with an application form (or a run going on in it), and on a job page once its score is final. */
    const launcherWanted = () => active() ? !view.launcherHidden : view.launcher || jobApplyScore() != null;

    /** Reopens the sidebar from the floating button during a run. */
    function openFromLauncher() {
      Object.assign(view, { jobOpen: true, minimized: false, launcherHidden: false });
      render();
      root.querySelector(".p")?.focus({ preventScroll: true });
      void loadAccount();
    }

    /**
     * The Apply button, with the match score when there is one. Docked to the right edge and
     * dragged up or down (the place is kept); a click starts filling (or reopens the sidebar
     * during a run); × hides it on this page.
     */
    function launcherButton() {
      const run = active();
      const jobPage = !run && !view.launcher; // a job page with no form: the run opens its application form first
      const m = jobShown() && ctl.job?.data ? J.cardModel(ctl.job.data) : null;
      const score = jobPage ? jobApplyScore()
        : ctl.job?.busy?.kind !== "score" && m && m.status !== "filtered" ? m.score : null;
      const label = !run ? "Apply" : agentBusy() || view.busy ? "Applying…" : "Review";
      const top = Number.isFinite(view.edgePos?.top) ? Math.min(Math.max(view.edgePos.top, 8), Math.max(8, innerHeight - 56)) : null;
      const entering = !root.querySelector(".launcher");
      const box = el("div", { class: `launcher${entering ? " enter" : ""}`, role: "group", "aria-label": "ApplyShortly",
        style: top != null ? `top:${top}px;bottom:auto` : null });
      let dragged = false;
      const pct = score != null ? el("span", { class: "launcher-pct", "aria-hidden": "true" }, `${score}% `, el("small", {}, "match")) : null;
      const go = el("button", { type: "button", class: `launcher-go${jobPage ? " job" : ""}`,
        "aria-label": `${label}${score != null ? `, ${score}% match` : ""}. ${run ? "Open the ApplyShortly sidebar"
          : jobPage ? "Open this job's application form and fill it with ApplyShortly" : "Start filling this form with ApplyShortly"}`,
        onclick: () => {
          if (dragged) { dragged = false; return; }
          if (active()) return openFromLauncher();
          view.jobOpen = false;
          void ctl.launch?.();
        } },
      icon(LOGO), label, pct ? [el("span", { class: "launcher-sep", "aria-hidden": "true" }), pct] : null);
      const hide = el("button", { type: "button", class: "launcher-close",
        "aria-label": "Hide the Apply button on this page", title: "Hide on this page",
        onclick: () => {
          if (active()) { view.launcherHidden = true; return render(); }
          view.jobApplyHidden = true;
          if (!jobPage) {
            view.launcher = false;
            ctl.dismissLauncher?.();
          }
          removeHost();
        } }, "×");
      box.append(go, hide);
      // Dragged up and down along the edge; a press that doesn't move is a click.
      box.addEventListener("pointerdown", (e: PointerEvent) => {
        if (e.button !== 0 || (e.target as Element)?.closest?.(".launcher-close")) return;
        const startY = e.clientY, startTop = box.getBoundingClientRect().top;
        let moving = false;
        const move = (ev: PointerEvent) => {
          const dy = ev.clientY - startY;
          if (!moving && Math.abs(dy) < 5) return;
          if (!moving) { moving = true; box.classList.add("dragging"); try { box.setPointerCapture(e.pointerId); } catch { /* released already */ } }
          const y = Math.min(Math.max(startTop + dy, 8), innerHeight - box.offsetHeight - 8);
          box.style.top = `${y}px`;
          box.style.bottom = "auto";
        };
        const up = () => {
          box.removeEventListener("pointermove", move);
          box.removeEventListener("pointerup", up);
          box.removeEventListener("pointercancel", up);
          if (!moving) return;
          dragged = true;
          setTimeout(() => { dragged = false; }, 0); // the click that ends a drag doesn't open the sidebar
          box.classList.remove("dragging");
          view.edgePos = { top: Math.round(box.getBoundingClientRect().top) };
          void ctl.send({ type: "panelPrefs", set: { edgePos: view.edgePos } })?.catch?.(() => {});
        };
        box.addEventListener("pointermove", move);
        box.addEventListener("pointerup", up);
        box.addEventListener("pointercancel", up);
      });
      return box;
    }

    /** Opens the sidebar (if folded) on a tab: "chat" or "tailor". */
    function openTab(name) {
      if (name === "settings" && view.tab !== "settings") view.tabBeforeSettings = view.tab;
      view.tab = name;
      if (name === "settings") void loadAccount(); // fresh credits and sign-in state each time
      if (active()) view.minimized = false;
      else view.jobOpen = true;
      render();
    }

    /** The job and close. The score sits right under it (matchStrip); everything else is in the tabs. */
    function header(title, subtitle, tab) {
      const inSettings = tab === "settings";
      return el("div", { class: "h" },
        el("div", { class: "mark", "aria-hidden": "true" }),
        el("div", { class: "t" }, el("b", { title }, title), subtitle ? el("small", { title: subtitle }, subtitle) : null),
        el("button", {
          class: "icon", type: "button", "data-tab": "settings", "aria-pressed": inSettings ? "true" : "false",
          "aria-label": "Settings", title: inSettings ? "Back" : "Settings",
          onclick: () => (inSettings ? leaveSettings() : openTab("settings")),
        }, icon(GEAR)),
        el("button", { class: "icon", type: "button", title: "Close (Esc). The toolbar icon opens it again.", "aria-label": "Close", onclick: close }, "×"),
      );
    }

    /** Back from Settings to the tab the user was on (or the page's own choice). */
    function leaveSettings() {
      openTab(view.tabBeforeSettings ?? null);
    }

    // The chat is the agent: while it clicks through the form, its steps and questions show here.
    const AGENT_LIVE = ["starting", "running", "waiting", "paused"];
    const agentLive = () => Boolean(ctl.agent && AGENT_LIVE.includes(ctl.agent.status));
    const agentBusy = () => agentLive() && ctl.agent.status !== "waiting";
    const isPostingGone = () => Boolean(ctl.state?.postingGone || (ctl.agent?.status === "failed" && ctl.agent?.failure_code === "posting_gone"));

    /** Headline, count and progress bar. Until the form has been read there is no total to show, so the bar animates instead. */
    function heroSection(summary, results) {
      const agent = ctl.agent;
      const working = agentLive();
      const paused = agent?.status === "paused";
      const busy = agentBusy() && !paused;
      const completed = agent?.status === "ready";
      const postingGone = isPostingGone();
      const missing = completed ? P.missingRequired(results, ctl.state?.readiness ?? agent?.readiness).count : 0;
      const full = ctl.submittedReported || (!missing && summary.progress >= 1);
      const trackedSubmitted = ctl.submittedReported && ctl.state?.appId != null;
      const headline = ctl.submittedReported ? (trackedSubmitted ? "Saved in ApplyShortly ✓" : "Application submitted ✓")
        : postingGone ? "Posting closed"
        : agent && ["stopped", "failed"].includes(agent.status) ? "Stopped: review the form"
        : missing ? `${missing} required ${missing === 1 ? "answer" : "answers"} needed`
        : completed ? "Ready for your review"
        : working ? (agent.status === "waiting" ? "Needs you" : agent.status === "paused" ? "Paused" : "Working through the form…")
        : summary.headline;
      // Keep the numerator and denominator on a single consistent source so the ratio never mixes
      // all-fields scan counts with required-only summary counts.
      const filledCount = agent?.filled_count ?? (Array.isArray(agent?.filled) ? agent.filled.length : 0);
      const agentTotal = agent?.field_total ?? 0;
      const agentAnswered = agent?.field_answered ?? 0;
      // Before the agent has read the form, the page's own quick count stands in.
      const early = working && !summary.total && !agentTotal ? ctl.pageCount : null;
      const useSummary = summary.total > 0 && (!working || !agentTotal);
      const useAgent = !useSummary && (working || completed) && agentTotal > 0;
      const total = useSummary
        ? (missing ? Math.max(summary.total, agent?.readiness?.total ?? 0, missing) : summary.total)
        : useAgent ? (missing ? Math.max(agentTotal, agent?.readiness?.total ?? 0, missing) : agentTotal)
        : (early?.total ?? 0);
      const live = useSummary ? summary.answered
        : useAgent ? agentAnswered
        : (early?.answered ?? filledCount);
      const done = full && total ? total : total ? Math.min(live, Math.max(0, total - missing)) : live;
      const pct = full ? 100 : total ? Math.round((done / total) * 100) : 0;
      const reading = busy && !full && !total && !filledCount;
      const unknownTotal = busy && !full && !total && filledCount > 0;
      const stopped = Boolean(agent && ["stopped", "failed"].includes(agent.status));
      const meta = ctl.submittedReported ? (trackedSubmitted ? "Tracked in ApplyShortly" : "Submitted on this site")
        : postingGone ? "This job is no longer accepting applications."
        : missing ? "Fill the remaining required fields to continue."
        : completed ? "Review your answers on the form before submitting."
        : paused ? "Paused. Press Resume to continue."
        : reading ? "Reading the form to see what it asks…"
        : !total ? (working || filledCount ? `${filledCount} filled so far` : stopped ? "Review the form and finish any remaining fields." : "Try again once the form has loaded")
        // The count sits beside the headline, so the line under the bar says what happens next instead of repeating it.
        : stopped ? "Review the form and finish any remaining fields."
        : agent?.status === "waiting" ? "Answer the question below to continue."
        : working ? "Filling the form from your profile…"
        : done < total ? "Answer below, or fill them on the form yourself."
        : "Review the form, then submit.";
      const indeterminate = reading || unknownTotal;
      return el("div", { class: "hero" },
        el("div", { class: "hero-top" },
          el("strong", {}, headline),
          !reading && total ? el("span", { class: "count" }, `${done} of ${total} filled`) : null),
        el("div", {
          class: `bar${full ? " full" : ""}${indeterminate ? " indeterminate" : ""}`, role: "progressbar", "aria-label": "Form progress",
          ...(indeterminate ? {} : { "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct) }),
        }, el("i", { style: indeterminate ? "" : `width:${pct}%` })),
        el("div", { class: "meta", role: "status" }, meta));
    }

    /** A transient status describes current work, never repeats an earlier assistant reply. */
    function agentActivity() {
      if (!ctl.agent || !agentBusy()) return null;
      const paused = ctl.agent.status === "paused";
      const steps = ctl.agent.log ?? [];
      if (paused) {
        const last = steps.at(-1) ?? "";
        if (!/Paused to avoid|temporarily unavailable/.test(last)) return null;
        if (ctl.chat.lines.some((line) => line.text === last || line.parts?.includes(last))) return null;
        return el("div", { class: "thinking", role: "status" }, last);
      }
      const replied = ctl.chat.lines.some((line) => line.role === "user");
      const text = replied ? "Applying your answer and checking the form…"
        : steps.length ? "Filling and checking the form…"
        : "Reading the form and matching your profile. The first fill may take a moment…";
      return el("div", { class: "thinking", role: "status" }, el("span", { class: "spin" }), text);
    }

    function agentControls() {
      return el("div", { class: "f" },
        ctl.agent.status === "paused"
          ? btn("Resume", () => void ctl.agentControl("resume"), "primary")
          : ctl.agent.status === "waiting" ? null : btn("Pause", () => void ctl.agentControl("pause"), ""),
        el("span", { class: "grow" }),
        btn("Stop and take over", () => void ctl.agentControl("stop"), "ghost"));
    }

    // Long replies arrive as one block: break on newlines, else after every two sentences.
    function paragraphs(text) {
      const blocks = String(text).split(/\n+/).map((p) => p.trim()).filter(Boolean);
      if (blocks.length > 1 || text.length <= 140) return blocks;
      const sentences = text.trim().split(/(?<=[.!?])\s+(?=[A-Z])/);
      const out = [];
      for (let i = 0; i < sentences.length; i += 2) out.push(sentences.slice(i, i + 2).join(" "));
      return out;
    }

    function chatView(results) {
      const hello = ctl.state?.ctx ? P.assistantGreeting(results) : null;
      const greeting = hello ? [{ role: "assistant", greeting: true, ...hello }] : [];
      const lines = ctl.chat.lines.length ? ctl.chat.lines : greeting;
      const log = el("div", { class: "chat", "aria-live": "polite" });
      lines.forEach((line, i) => {
        if (line.role === "user") return void log.append(el("div", { class: "bubble user" }, line.text));
        // Like the website's chat: a bot avatar, the message, what it filled, then the question it asks.
        const q = line.question;
        const isLast = i === lines.length - 1;
        const last = isLast && line.choices?.length;
        const listed = last && (line.choices.length > 4 || line.choices.some((c) => String(c).length > 60));
        const shown = listed ? choiceMatches(line.choices, ctl.chat.draft) : null;
        const quick = last
          ? [el("div", { class: `quick${listed ? " options-list" : ""}`, role: "group", "aria-label": "Quick replies" },
            line.choices.map((c, n) => el("button", { type: "button", hidden: shown ? !shown[n] : false, disabled: ctl.chat.pending || agentBusy(), onclick: () => void ctl.askAssistant(c) }, c))),
          // A long list can hide its last options below the fold: say how many there are, and that typing narrows it.
          listed && line.choices.length > 6 ? el("p", { class: "quick-hint" }, `${line.choices.length} options. Scroll, or type below to filter.`) : null]
          : null;
        const actionsRow = isLast && line.actions?.length
          ? el("div", { class: "quick-actions", role: "group", "aria-label": "Other actions" },
            line.actions.map((a) => el("button", { type: "button", disabled: ctl.chat.pending || agentBusy(), onclick: () => void ctl.askAssistant(a) }, a)))
          : null;
        log.append(el("div", { class: line.step ? "turn step-turn" : "turn" },
          el("span", { class: "avatar" }, icon(BOT)),
          el("div", { class: "said" },
            line.text ? el("div", { class: line.step ? "bubble assistant stepline" : "bubble assistant" }, ...paragraphs(line.text).map((t) => el("p", {}, t))) : null,
            line.filled?.length ? el("ul", { class: "filled", "aria-label": "Filled" }, line.filled.map((f) => el("li", { title: f }, icon(CHECK), el("span", {}, f)))) : null,
            q ? el("div", { class: "bubble assistant question" },
              q.step ? el("p", { class: "step" }, q.step) : null,
              el("p", { class: "label" }, q.label),
              q.note ? el("p", { class: "note" }, q.note) : null,
              quick, actionsRow) : [quick, actionsRow],
            line.warnings?.map((w) => el("p", { class: "warn" }, w)))));
      });
      if (ctl.chat.pending) log.append(el("div", { class: "thinking", role: "status" }, el("span", { class: "spin" }), "Thinking…"));
      else {
        const activity = agentActivity();
        if (activity) log.append(activity);
      }
      return log;
    }

    /** Which choices match what the user has typed; every one when nothing is typed or nothing matches. */
    function choiceMatches(choices, typed) {
      const q = String(typed ?? "").trim().toLowerCase();
      const hits = choices.map((c) => !q || String(c).toLowerCase().includes(q));
      return hits.some(Boolean) ? hits : choices.map(() => true);
    }

    /** Filters the open choice list in place as the user types (no re-render, so the box keeps focus). */
    function filterChoices() {
      const buttons = [...(root?.querySelectorAll(".quick.options-list button") ?? [])] as HTMLButtonElement[];
      const hits = choiceMatches(buttons.map((b) => b.textContent), ctl.chat.draft);
      buttons.forEach((b, n) => { b.hidden = !hits[n]; });
    }

    // Lucide icons, as on the website's chat.
    const SEND = ["M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z",
      "m21.854 2.147-10.94 10.939"];
    const BOT = ["M12 8V4H8", "M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z", "M2 14h2", "M20 14h2", "M15 13v2", "M9 13v2"];
    const CHECK = ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z", "m9 12 2 2 4-4"];
    const ALERT = ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z", "M12 8v4", "M12 16h.01"];
    const GEAR = ["M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
      "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z"];
    const REFRESH = ["M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8", "M21 3v5h-5", "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16", "M8 16H3v5"];
    const BACK = ["m15 18-6-6 6-6"];
    const FORM = ["M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z",
      "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2", "M12 11h4", "M12 16h4", "M8 11h.01", "M8 16h.01"];

    /** @param {string[]} paths */
    // The ApplyShortly mark's strokes alone (the tab's colour is its background).
    const LOGO = ["M6 18 11.25 6h1.5l3 6.75", "M9 14.25h9.75m-3-3 3 3-3 3"];
    function icon(paths) {
      const NS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(NS, "svg");
      for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2",
        "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
      for (const d of paths) {
        const path = document.createElementNS(NS, "path");
        path.setAttribute("d", d);
        svg.append(path);
      }
      return svg;
    }

    function composer() {
      // Stays open while the agent works: a question queues for its next step.
      const busy = false;
      const input = el("textarea", {
        class: "composer-input", rows: "1", "aria-label": "Message the agent", disabled: busy,
        placeholder: ctl.agent?.status === "waiting" ? "Type your answer…" : "Type your answer, or ask to change one…",
      }) as HTMLTextAreaElement;
      input.value = ctl.chat.draft;
      const grow = () => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 120)}px`; };
      input.addEventListener("input", () => { ctl.chat.draft = input.value; grow(); filterChoices(); });
      input.addEventListener("keydown", (e) => {
        e.stopPropagation(); // keep the job site's own shortcuts out of the chat box
        if (e.key === "Escape") { e.preventDefault(); setMinimized(true); } // not the site's modal too
        else if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void ctl.askAssistant(input.value); }
      });
      queueMicrotask(grow);
      return el("div", { class: "composer" },
        el("div", { class: "box" }, input,
          btn(icon(SEND), () => void ctl.askAssistant(input.value), "primary send", { disabled: ctl.chat.pending || busy, "aria-label": "Send", title: "Send" })),
      );
    }

    // The stylesheet stays in place between renders; only the content is swapped, so nothing
    // restyles or flashes between updates.
    const styleEl = el("style", {}, css);
    // ---- the job card (match score, profile at a glance, tailoring); see job-card.ts ----

    const J = (globalThis as any).JobHuntJobCard;
    const jobShown = () => Boolean(J && ctl.job && !view.jobDismissed);

    function jobSpinner(text) {
      return el("p", { class: "jc-note", role: "status" }, el("span", { class: "spin" }), text);
    }

    /** Write it (the row's main button), or once written a small icon to write it again. */
    function jobGenerate(kind, label, again = false) {
      const busy = ctl.job.busy;
      const go = () => void ctl.jobAct?.("tailor", { kind, action: "generate" });
      if (!again) return btn(label, go, "primary", { disabled: Boolean(busy) });
      const name = { resume: "tailored resume", coverLetter: "cover letter", summary: "summary" }[kind] ?? "it";
      return btn(icon(REFRESH), go, "regen", { disabled: Boolean(busy), "aria-label": `Regenerate ${name}`, title: `Regenerate ${name}` });
    }

    /** Preview, then one Download menu (PDF, Word) instead of two loose links. */
    function jobFiles(kind, name) {
      const busy = Boolean(ctl.job.busy);
      const menu = el("details", { class: "dl", open: view.dlOpen === kind },
        el("summary", { "aria-label": `Download ${name}` }, "Download"),
        el("div", { class: "dl-menu", role: "group", "aria-label": `Download ${name}` },
          btn("PDF", () => { view.dlOpen = null; void ctl.jobAct?.("file", { kind, format: "pdf" }); }, "", { disabled: busy, "aria-label": `Download ${name} as PDF` }),
          btn("Word (.docx)", () => { view.dlOpen = null; void ctl.jobAct?.("file", { kind, format: "docx" }); }, "", { disabled: busy, "aria-label": `Download ${name} as Word` }))) as HTMLDetailsElement;
      // Kept open across re-renders (a tailoring update redraws the tab) until a format is picked or it is closed.
      menu.addEventListener("toggle", () => { if (menu.isConnected) view.dlOpen = menu.open ? kind : view.dlOpen === kind ? null : view.dlOpen; });
      return [
        btn("Preview", () => void ctl.jobAct?.("file", { kind, format: "pdf", open: true }), "", { disabled: busy, "aria-label": `Preview ${name} as PDF` }),
        menu,
      ];
    }

    /** A draft's review warnings: claims the resume doesn't support, to check before it is used. */
    function jobWarnings(items) {
      return items?.length ? el("ul", { class: "jc-warn", "aria-label": "Check before using" }, ...items.map((w) => el("li", {}, w))) : null;
    }

    /** One tailoring row: what's there, its review warnings, then its actions (or a spinner while it is written). */
    function jobRow(kind, title, state, actions, warnings = []) {
      const j = ctl.job;
      const busy = j.busy?.kind === kind;
      const writing = busy && j.busy.action === "generate";
      const what = { resume: "Tailoring your resume", coverLetter: "Writing your cover letter", summary: "Writing your summary" }[kind] ?? "Writing";
      // While it is written the row's state ("None for this job yet.") would contradict the spinner, so only the spinner shows.
      return el("div", { class: "jc-row" },
        el("b", {}, title),
        writing || !state ? null : el("small", { class: "meta" }, state),
        writing ? null : jobWarnings(warnings),
        busy ? jobSpinner(writing ? `${what}… this can take a minute.` : "Saving…")
          : el("div", { class: "acts" }, ...actions));
    }

    /** Checking, or a check that failed. Null once there is a result. */
    function jobPending() {
      const j = ctl.job;
      if (j.status === "checking") return el("section", { class: "jc" }, jobSpinner("Checking how well this job matches your profile…"));
      if (j.status === "error" && !j.data) {
        return el("section", { class: "jc" }, el("div", { class: "jc-err", role: "alert" }, el("p", {}, j.error?.text ?? "Couldn't check this job."),
          el("div", { class: "acts" },
            j.error?.action === "settings" ? btn("Open settings", () => void ctl.send({ type: "openOptions" })?.catch?.(() => {}), "primary") : null,
            j.error?.action === "retry" ? btn("Try again", () => void ctl.jobAct?.("check"), "primary") : null)));
      }
      return null;
    }

    /** A failed Tailor action (a summary, a resume, credits): shown at the top of the Tailor tab. */
    function jobActionError() {
      if (!ctl.job?.data) return null;
      const e = ctl.job.error;
      return e ? el("div", { class: "jc-err card-err", role: "alert" }, el("p", {}, e.text),
        e.action === "billing" ? btn("Get credits", () => void ctl.jobAct?.("website", { target: "billing" }), "primary") : null,
        e.action === "profile" ? btn("Open profile", () => void ctl.send({ type: "openProfile" })?.catch?.(() => {}), "primary") : null) : null;
    }

    /** The website link at the bottom of the tailoring card. */
    function jobFooter(m) {
      return [el("div", { class: "jc-foot" },
        m.appId != null ? btn("Edit on ApplyShortly", () => void ctl.jobAct?.("website", { target: "tailor" }), "ghost") : null)];
    }

    /** Why the score: the fit and the skills. */
    function jobMatch() {
      const j = ctl.job;
      const m = J.cardModel(j.data);
      const box = el("section", { class: "jc", id: "match-why", "aria-label": "Why this score" });
      if (m.estimateNote && j.busy?.kind !== "score") box.append(el("p", { class: "jc-note" }, m.estimateNote));
      if (m.fitSummary) box.append(el("p", {}, m.fitSummary));
      if (m.status === "filtered") {
        box.append(el("div", {},
          el("ul", { class: "jc-reasons" }, ...m.reasons.map((r) => el("li", {}, r))),
          btn("Review preferences", () => void ctl.send({ type: "openProfile" }).catch(() => {}), "ghost")));
      }
      if (m.matched.length || m.missing.length) {
        box.append(el("div", { class: "jc-chips", "aria-label": "Skills" },
          ...m.matched.map((s) => el("span", { class: "chip good", title: "In your profile" }, s)),
          ...m.missing.map((s) => el("span", { class: "chip miss", title: "Not in your profile" }, s))));
      }
      return box;
    }

    /** The user at a glance (name, headline, years, top skills): first thing in the Tailor tab, as a card. */
    function profileGlance(m) {
      if (!m.profile) return null;
      const p = m.profile;
      const initials = String(p.name ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
      const sub = [p.headline, p.years != null ? `${Math.round(p.years)} yrs experience` : null].filter(Boolean).join(" · ");
      return el("div", { class: "jc-glance", role: "group", "aria-label": "Your profile" },
        el("div", { class: "jc-glance-h" },
          el("span", { class: "jc-avatar", "aria-hidden": "true" }, initials || "•"),
          el("span", { class: "jc-who" },
            el("b", { title: p.name ?? "" }, p.name || "Your profile"),
            sub ? el("small", { title: sub }, sub) : null),
          el("button", { class: "jc-glance-edit", type: "button", title: "Edit your profile on the website",
            onclick: () => void ctl.send({ type: "openProfile" })?.catch?.(() => {}) }, "Edit")),
        p.top_skills?.length ? el("div", { class: "jc-chips", "aria-label": "Top skills" }, ...p.top_skills.map((s) => el("span", { class: "chip" }, s))) : null);
    }

    /** The cover letter's text, open by default; folding it stays folded across re-renders. */
    function letterText(text) {
      const box = el("details", { class: "jc-letter", open: view.letterOpen }, el("summary", {}, "Read it"), el("p", { class: "jc-quote" }, text)) as HTMLDetailsElement;
      box.addEventListener("toggle", () => { if (box.isConnected) view.letterOpen = box.open; });
      return box;
    }

    /** The Tailor tab: the resume, cover letter and profile summary for this job. A tailored resume or a written cover letter is used only once approved. */
    function jobTailor() {
      const pending = jobPending();
      if (pending) return pending;
      const j = ctl.job;
      const m = J.cardModel(j.data);
      const resumeState = m.resume === "none" && m.noWorkHistory
        ? "A tailored resume rewords your own roles: add your work history to your profile first."
        : {
          none: "Your profile resume is uploaded.",
          draft: "Tailored draft. Not used until you approve it.",
          approved: "Tailored resume ✓ uploaded for this job.",
        }[m.resume] + (!m.resumeStale ? ""
          : m.resume === "approved" ? " Your profile changed since you chose it: Autopilot won't send it until you choose it again."
          : " Your profile changed since it was written.");
      const useResume = btn("Use for this job", () => void ctl.jobAct?.("tailor", { kind: "resume", action: "approve" }), "primary", { disabled: Boolean(j.busy) });
      const resumeActs = m.resume === "none"
        ? [m.noWorkHistory
          ? btn("Open profile", () => void ctl.send({ type: "openProfile" })?.catch?.(() => {}), "primary")
          : jobGenerate("resume", "Tailor resume")]
        : [
          m.resume === "draft" ? useResume
            : btn("Use profile resume", () => void ctl.jobAct?.("tailor", { kind: "resume", action: "unapprove" }), "", { disabled: Boolean(j.busy) }),
          // Choosing it again, against the profile as it is now, settles a profile change.
          m.resume === "approved" && m.resumeStale ? useResume : null,
          ...jobFiles("resume", "tailored resume"),
          jobGenerate("resume", "Tailor resume", true),
        ].filter(Boolean);
      const letterActs = !m.coverLetter ? [jobGenerate("coverLetter", "Write cover letter")]
        : [letterText(m.coverLetter),
          m.letter === "draft"
            ? btn("Use for this job", () => void ctl.jobAct?.("tailor", { kind: "coverLetter", action: "approve" }), "primary", { disabled: Boolean(j.busy) })
            : btn("Don't use", () => void ctl.jobAct?.("tailor", { kind: "coverLetter", action: "unapprove" }), "", { disabled: Boolean(j.busy) }),
          ...jobFiles("coverLetter", "cover letter"), jobGenerate("coverLetter", "Write cover letter", true)];
      const letterState = !m.coverLetter ? "None for this job yet."
        : m.letter === "draft" ? "Draft. Not used until you approve it."
        : "Cover letter ✓ used where the form asks for one.";
      return el("section", { class: "jc", "aria-label": "Tailor for this job" },
        profileGlance(m),
        m.profile ? jobRow("summary", "Summary for this job", m.summary ? "" : "A short summary of your profile for this role.",
          [m.summary ? el("p", { class: "jc-quote" }, m.summary) : null, jobGenerate("summary", "Write summary", Boolean(m.summary))], m.warnings.summary) : null,
        jobRow("resume", "Resume", resumeState, resumeActs, m.warnings.resume),
        jobRow("coverLetter", "Cover letter", letterState, letterActs, m.warnings.coverLetter),
        ...jobFooter(m));
    }

    /** The score right under the header, shown as soon as the sidebar opens; "Why" unfolds the details. */
    function matchStrip() {
      const j = ctl.job;
      if (j.status === "checking") return el("div", { class: "match" }, jobSpinner("Checking how well this job matches your profile…"));
      if (j.status === "error" && !j.data) return el("div", { class: "match" }, jobPending());
      if (!j.data) return null;
      const m = J.cardModel(j.data);
      const weak = m.status === "filtered" || (m.score != null && m.score < 55);
      const scoring = j.busy?.kind === "score";
      // During a run the score folds to one line (unless its details are open), leaving the room to the chat.
      const compact = !view.matchOpen && Boolean(ctl.state?.ctx || ctl.agent || ctl.submittedReported);
      const d = el("details", { class: compact ? "match compact" : "match", open: view.matchOpen },
        el("summary", { "aria-label": m.score == null ? `${m.band ?? "No score yet"}. Show why` : `Match ${m.score} percent, ${m.band}. Show why` },
          el("span", { class: `match-num${m.score == null || m.status === "filtered" ? " none" : weak ? " weak" : ""}`, "aria-hidden": "true",
            style: m.score != null && m.status !== "filtered" ? `--p: ${Math.max(0, Math.min(100, Number(m.score) || 0))}` : null },
            m.status === "filtered" || m.score == null ? "–" : `${m.score}%`),
          el("span", { class: "match-band", "aria-hidden": "true" },
            el("strong", {}, m.band ?? "Match", m.estimate && !scoring ? el("span", { class: "jc-tag", title: m.estimateNote }, "Estimate") : null),
            scoring ? el("small", { class: "jc-note" }, el("span", { class: "spin" }), "AI review in progress…")
              : m.fitSummary ? el("small", { title: m.fitSummary }, m.fitSummary) : null),
          el("span", { class: "match-why", "aria-hidden": "true" }, "Why")),
        jobMatch()) as HTMLDetailsElement;
      d.addEventListener("toggle", () => { if (d.isConnected) view.matchOpen = d.open; });
      return d;
    }

    /** Save a switch: the extension keeps it, shared with every tab and the Settings tab. */
    function setPref(patch) {
      Object.assign(view, patch);
      render();
      void ctl.send({ type: "panelPrefs", set: patch })?.catch?.(() => {});
    }

    /** One switch row, the same in Chat and in Settings. */
    function prefRow(key, label, note) {
      const input = el("input", { type: "checkbox", class: "set-switch", "data-pref": key, checked: Boolean(view[key]) }) as HTMLInputElement;
      input.addEventListener("change", () => setPref({ [key]: input.checked }));
      return el("label", { class: "set-row" }, el("span", { class: "set-lbl" }, el("b", {}, label), el("small", {}, note)), input);
    }

    /** The run's switches: rows in Settings; chips at the bottom of Chat where there is a form. */
    const RUN_SWITCHES = [
      ["autoApply", "Auto submit", "Submits after a countdown you can cancel, once every required answer is in", "Auto submit"],
      ["aiDrafts", "Auto-draft open-ended answers", "Drafts long and screening answers; uses credits", "Auto-draft"],
      ["fillOptional", "Fill optional fields", "Also fills fields that aren't required", "Optional fields"],
    ];
    const runSwitches = () => RUN_SWITCHES.map(([key, label, note]) => prefRow(key, label, note));

    /** A switch as a chip: the dot is green when it is on. */
    function switchChip(key, label, title) {
      const on = Boolean(view[key]);
      return el("button", { class: "opt", type: "button", "data-opt": key, "aria-pressed": on ? "true" : "false", title,
        onclick: () => setPref({ [key]: !on }) }, el("span", { class: "dot", "aria-hidden": "true" }), label);
    }

    function runOptions(forForm) {
      return forForm ? el("div", { class: "opts", role: "group", "aria-label": "Options for this application" },
        ...RUN_SWITCHES.map(([key, , note, chip]) => switchChip(key, chip, note))) : null;
    }

    /** The run's next step under its progress: Pause, Resume, Submit, the countdown or "Did you submit it?". */
    function runActions(results) {
      if (ctl.submittedReported || isPostingGone()) return null;
      if (agentLive()) return agentControls();
      if (ctl.agent && !ctl.state?.ctx) {
        const stopped = ["stopped", "failed"].includes(ctl.agent.status);
        return el("div", { class: "f" },
          el("small", { class: "meta grow" }, "Review and submit using the form on this page."),
          stopped ? btn("Resume", () => void ctl.resumeAgent(), "primary") : null);
      }
      if (!ctl.state?.ctx) return null;
      // Announced once, when it appears. The ticking number is hidden from screen readers and
      // updated in place (see countdown() below), so Cancel keeps focus and nothing re-reads.
      if (view.countdown) {
        return el("div", { class: "f counting" },
          el("span", { class: "sr", role: "alert" }, "Submitting soon. Press Cancel to stop it."),
          el("span", { class: "grow cd", "aria-hidden": "true" }, `Submitting in ${view.countdown.left}s…`),
          btn("Cancel", view.countdown.cancel, "primary", { "data-cancel": "" }));
      }
      // Sites where the confirmation can't be detected: the user says it was sent.
      if (view.confirmSubmit) {
        return el("div", { class: "f" },
          el("span", { class: "grow meta" }, "Did you submit it?"),
          btn("Yes, I submitted it", () => { view.confirmSubmit = false; void ctl.markSubmitted("marked from the extension panel"); }, "primary"),
          btn("Not yet", () => { view.confirmSubmit = false; render(); }, "ghost"));
      }
      // Submit runs the guarded flow: enabled only when every required answer is in (the note and
      // the tooltip say what's missing), then clicks the form's own Submit without a countdown.
      const why = P.autoApplyBlockers(results, ctl.state.ctx.app, ctl.state.readiness ?? ctl.agent?.readiness, ctl.state.captchaPending);
      const stopped = Boolean(ctl.agent && ["stopped", "failed"].includes(ctl.agent.status));
      if (stopped) why.push("The form agent stopped before completing its review");
      return el("div", { class: "f wrap-actions" },
        stopped
          ? el("div", { class: "hint-row" },
            why.length ? el("small", { class: "submit-hint" }, `${why[0]}.`) : el("span", { class: "grow" }),
            btn("Resume", () => void ctl.resumeAgent(), "primary"))
          : why.length ? el("small", { class: "submit-hint" }, `${why[0]}.`) : null,
        ctl.state.appId != null ? btn("Already submitted", () => { view.confirmSubmit = true; render(); }, "ghost submit-main secondary") : el("span", { class: "grow" }),
        btn("Submit", () => void ctl.autoApply(false, { skipCountdown: true }), "primary submit-main", {
          disabled: why.length > 0,
          title: why.length ? `Not ready: ${why.join(". ")}.` : "Clicks the form's Submit button for you.",
        }));
    }

    /** Chat and Tailor. Arrow keys move between them, as in any tab list. Settings opens from the header's gear. */
    function tabBar(tab) {
      if (tab === "settings") {
        return el("div", { class: "set-head" },
          btn([icon(BACK), "Back"], leaveSettings, "ghost", { "aria-label": "Back" }),
          el("span", { role: "heading", "aria-level": "2" }, "Settings"));
      }
      const working = agentBusy() || Boolean(view.busy);
      const tailoring = Boolean(ctl.job?.busy && ["resume", "coverLetter", "summary"].includes(ctl.job.busy.kind));
      const tabs = [
        ["chat", "Chat", tab !== "chat" && ctl.agent?.status === "waiting" ? el("span", { class: "dot", title: "Needs you", "aria-label": "Needs you" })
          : tab !== "chat" && working ? el("span", { class: "spin", "aria-hidden": "true" }) : null],
        jobShown() ? ["tailor", "Tailor", tailoring ? el("span", { class: "spin", "aria-hidden": "true" }) : null] : null,
      ].filter(Boolean);
      if (tabs.length < 2) return null; // one tab is no choice: no bar
      const bar = el("div", { class: "tabs", role: "tablist", "aria-label": "ApplyShortly" },
        ...tabs.map(([name, label, extra]) => el("button", {
          class: "tab", type: "button", role: "tab", id: `tab-${name}`, "data-tab": name, "aria-controls": "pane",
          "aria-selected": tab === name ? "true" : "false", tabindex: tab === name ? "0" : "-1",
          onclick: () => { if (tab !== name) openTab(name); },
        }, label, extra)));
      bar.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const names = tabs.map(([name]) => name);
        openTab(names[(names.indexOf(tab) + (e.key === "ArrowRight" ? 1 : names.length - 1)) % names.length]);
        root.querySelector(`[data-tab="${view.tab}"]`)?.focus({ preventScroll: true });
      });
      return el("div", { class: "tabs-wrap" }, bar);
    }

    /** What the Chat tab shows before and after the conversation: starting, a failed start, or the result. */
    function chatPane(body, { run, form, results, blocked }) {
      if (view.busy) return void body.append(el("div", { class: "busy", role: "status" }, el("span", { class: "spin" }), view.busy));
      if (view.error) {
        const e = view.error;
        const retry = (kind) => btn("Try again", () => { view.error = null; void ctl.run(ctl.state?.appId ?? retryAppId); }, kind);
        const action = {
          settings: btn("Open settings", () => void ctl.send({ type: "openOptions" }), "primary"),
          verify: el("div", { class: "acts" }, btn("Verify on ApplyShortly", () => void ctl.send({ type: "openSubmissionCheck", runId: e.runId }).catch(() => {}), "primary"), retry("")),
          reload: btn("Reload page", () => location.reload(), "primary"),
          retry: retry("primary"),
          profile: el("div", { class: "acts" }, btn("Set up profile", () => void ctl.send({ type: "openProfile" }).catch(() => {}), "primary"), retry("")),
        }[e.action];
        return void body.append(el("div", { class: "msg bad", role: "alert" }, el("b", {}, e.title), el("p", {}, e.detail), action));
      }
      if (ctl.submittedReported) {
        const tracked = ctl.state?.appId != null;
        return void body.append(el("div", { class: "msg good" },
          el("b", {}, tracked ? "Saved in ApplyShortly" : "Application submitted"),
          el("p", {}, tracked ? "This application is now marked Submitted. Good luck!" : "Your application was submitted. Good luck!"),
          ctl.state?.ctx?.baseUrl ? btn("Open ApplyShortly", () => window.open(`${ctl.state.ctx.baseUrl}/applications`, "_blank", "noopener"), "primary") : null));
      }
      if (run) return void body.append(chatView(results));
      if (blocked) return void body.append(blocked);
      const app = view.account?.app;
      // A form on the page: what happens next, the form and profile at a glance, then the Fill button, centred in the pane.
      if (form) {
        body.classList.add("prefill");
        body.append(el("div", { class: "pre" },
          el("div", { class: "pre-icon", "aria-hidden": "true" }, icon(FORM)),
          el("h2", { class: "pre-title" }, "Ready to fill this application"),
          el("p", { class: "pre-text" }, "Fills what your profile already knows, then asks you about anything else, one question at a time.")));
        const ready = readyList();
        if (ready) body.append(ready);
        body.append(btn("Fill this form", () => { view.jobOpen = false; void ctl.launch?.(); }, "primary act-go"));
        body.append(el("p", { class: view.autoApply ? "pre-foot on" : "pre-foot" }, view.autoApply
          ? "Auto submit is on: it submits after a countdown you can cancel, once every required answer is in."
          : "You review everything before it's submitted."));
        return;
      }
      body.classList.add("prefill");
      const rawStatus = app?.status ? app.status.replace(/_/g, " ") : "";
      const statusLabel = rawStatus ? rawStatus[0].toUpperCase() + rawStatus.slice(1) : "";
      const pillTone = !app?.status ? ""
        : /^(submitted|applied|interview|offer)/i.test(app.status) ? " good"
          : /^(needs_|failed|blocked|paused)/i.test(app.status) ? " warn" : "";
      body.append(el("div", { class: "pre" },
        el("div", { class: "pre-icon muted", "aria-hidden": "true" }, icon(FORM)),
        app ? el("span", { class: `pre-pill${pillTone}` }, statusLabel ? `In ApplyShortly · ${statusLabel}` : "In ApplyShortly") : null,
        el("h2", { class: "pre-title" }, "Open the application form"),
        el("p", { class: "pre-text act-note" }, "To apply, open the job's application form (its Apply button). ApplyShortly offers to fill it there.")));
      body.append(el("div", { class: "pre-acts" },
        !jobShown() ? btn("Check my match for this page", () => void ctl.jobAct?.("check"), "primary act-go") : null,
        btn("Fill this page anyway", () => void ctl.launch?.(), "act-sub"),
        app
          ? btn("Open in ApplyShortly", () => void ctl.send({ type: "openApplications" }).catch(() => {}), "ghost")
          : btn("Add this job to ApplyShortly", () => void ctl.send({ type: "openAddJob" }).catch(() => {}), "ghost")));
    }

    /** Before Autofill: the form's size and whether the profile is ready, from what the sidebar already knows. */
    function readyList() {
      const a = view.account;
      const count = ctl.pageCount;
      // Each fact is a tile: a number or a mark on top, a short label below; the full sentence is its tooltip.
      const item = (ok, top, label, full) => el("li", { class: ok ? "ok" : "todo", title: full },
        typeof top === "string" ? el("b", { "aria-hidden": "true" }, top) : top, el("span", { "aria-hidden": "true" }, label),
        el("span", { class: "sr" }, full));
      const mark = (ok) => icon(ok ? CHECK : ALERT);
      const items = [
        count?.total ? item(true, String(count.total), count.answered ? `fields, ${count.answered} filled` : count.total === 1 ? "field" : "fields",
          `Form found: ${count.total} ${count.total === 1 ? "field" : "fields"}${count.answered ? `, ${count.answered} already filled` : ""}`) : null,
        a?.connected ? item(a.resumeReady !== false, mark(a.resumeReady !== false), a.resumeReady === false ? "No resume yet" : "Resume ready",
          a.resumeReady === false ? "No resume on your profile yet" : "Resume ready to attach") : null,
        a?.connected && a.contactReady === false ? item(false, mark(false), "Contact details", "Contact details incomplete") : null,
        a?.connected && !a.personalKey && a.credits != null ? item(true, String(P?.formatCredits?.(a.credits) ?? a.credits), "AI credits",
          `${P?.formatCredits?.(a.credits) ?? a.credits} AI credits`) : null,
      ].filter(Boolean);
      return items.length ? el("ul", { class: "ready-list", "aria-label": "Ready to autofill" }, ...items) : null;
    }

    /** Sign-in, connection, data notice or profile problems: what the toolbar popup used to show first. Null when all is well. */
    function accountNotice() {
      const a = view.account;
      if (!a || a.failed) return null; // a failed check is shown (with Try again) in Settings, never as a block on Autofill
      const box = (title, text, ...actions) => el("div", { class: "msg bad", role: "alert" }, el("b", {}, title), el("p", {}, text), el("div", { class: "acts" }, ...actions));
      const settings = (label = "Open settings", kind = "primary") => btn(label, () => void ctl.send({ type: "openOptions" }).catch(() => {}), kind);
      if (!a.configured) return box("Connect to your ApplyShortly account", "Sign in to use your profile.", settings("Set up now"));
      if (!a.connected) {
        const e = P.friendlyError(a.error, a.status);
        return box(e.title, e.detail, btn("Try again", () => void loadAccount(), "primary"), settings("Settings", ""));
      }
      if (!a.dataNotice) return box("Agree to how ApplyShortly uses page data", "Before the extension reads any page, read the short data notice in settings and choose I agree.", settings());
      if (!a.hasProfile) return box("Set up your profile first", "Upload your resume and confirm your basic details so the extension can autofill applications.",
        btn("Upload resume & set up profile", () => void ctl.send({ type: "openProfile" }).catch(() => {}), "primary"));
      return null;
    }

    /** The Settings tab: the account, then every switch the toolbar popup had. All saved by the extension, shared with every tab. */
    function settingsPane(body) {
      const a = view.account;
      const set = setPref;
      const row = prefRow;
      const engines = [["auto", "Auto", "Rule fills first, then Agent reviews"], ["ai_led", "Agent", "AI-led from start to finish"], ["rules_led", "Rule", "Deterministic fill, no AI credits"]];
      const engine = engines.find(([v]) => v === view.extensionEngine) ?? engines[0];
      body.append(...[
        el("section", { class: "set-sec" },
          el("h3", {}, "Account"),
          !a ? jobSpinner("Checking your account…")
            : a.failed ? el("div", { class: "msg bad", role: "alert" }, el("b", {}, "Couldn't load your account"),
              el("p", {}, "Check your connection, then try again."), btn("Try again", () => { view.account = null; render(); void loadAccount(); }, "primary"))
            : accountNotice() ?? el("p", {}, [a.name, a.personalKey ? "Re-enter your AI key in settings" : `${a.provider} · ${P?.formatCredits?.(a.credits) ?? a.credits ?? 0} credits`].filter(Boolean).join(" · ")),
          a?.connected && (!a.resumeReady || !a.contactReady) ? el("p", { class: "jc-note" },
            [!a.resumeReady ? "Resume not uploaded" : null, !a.contactReady ? "Contact details incomplete" : null].filter(Boolean).join(" · "), ". ",
            btn("Complete profile", () => void ctl.send({ type: "openProfile" }).catch(() => {}), "ghost")) : null),
        el("section", { class: "set-sec" },
          el("h3", {}, "Filling"),
          el("div", { class: "set-row" },
            el("span", { class: "set-lbl" }, el("b", {}, "Form engine"), el("small", {}, engine[2])),
            el("div", { class: "seg", role: "radiogroup", "aria-label": "Form engine" },
              ...engines.map(([v, label]) => el("button", { type: "button", role: "radio", "data-engine": v, "aria-checked": v === engine[0] ? "true" : "false",
                onclick: () => set({ extensionEngine: v }) }, label)))),
          ...runSwitches()),
        el("section", { class: "set-sec" },
          el("h3", {}, "On pages"),
          row("autoShowLauncher", "Apply button on forms", "Shows an Apply button on pages with a job application form"),
          row("autoCheckJobs", "Match score on job pages", "Checks job postings you open against your profile and shows an Apply button with the score"),
          btn(`Never show on ${location.hostname.replace(/^www\./, "")}`, () => { view.jobOpen = false; ctl.hideLauncher?.("site"); removeHost(); }, "ghost hide-site")),
        el("div", { class: "acts" },
          btn("Open ApplyShortly", () => void ctl.send({ type: "openApplications" }).catch(() => {}), "primary"),
          btn("All settings", () => void ctl.send({ type: "openOptions" }).catch(() => {}), "")),
        a?.shortcut ? el("p", { class: "jc-note" }, "Shortcut to fill a form: ", el("kbd", {}, a.shortcut)) : null,
      ].filter(Boolean)); // append() would print a null as the text "null"
    }

    /**
     * The sidebar, the one open surface: the header, the match score, then two tabs. Chat holds the
     * autofill (its progress, the conversation, the one next step and the message box); Tailor holds
     * the resume, cover letter and summary for this job.
     */
    function sidebar(wrap, { summary, results, title, subtitle, prevScroll }) {
      const run = Boolean(ctl.state?.ctx || ctl.submittedReported || ctl.agent);
      const form = !run && !view.busy && !view.error && Boolean(view.launcher || ctl.formDetected?.());
      const hasJob = jobShown();
      // Starting, a failed start, a countdown or "Did you submit it?" always show in Chat.
      const forced = Boolean(view.busy || view.error || view.countdown || view.confirmSubmit);
      const picked = view.tab === "tailor" && !hasJob ? null : view.tab;
      const tab = forced ? "chat" : picked ?? (run || form || !hasJob ? "chat" : "tailor");
      const samePane = view.paneShown === tab;
      view.paneShown = tab;
      // Slide in only when the sidebar appears, not on every re-render (agent updates, typing).
      const entering = !root.querySelector(".p:not(.leaving)");
      const p = el("div", { class: `p side${entering ? " enter" : ""}`, role: "dialog", "aria-label": "ApplyShortly", tabindex: "-1" });
      p.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault(); // inside a site's modal dialog, Escape would close the application too
        close();
      });
      p.append(header(title, subtitle, tab));
      if (ctl.agent?.filling_notice) p.append(el("div", { class: "sub", role: "status" }, ctl.agent.filling_notice));
      if (hasJob) {
        const strip = matchStrip();
        if (strip) p.append(strip);
      }
      const bar = tabBar(tab);
      if (bar) p.append(bar);
      const live = run && !ctl.submittedReported && !view.busy && !view.error;
      // The run's progress (or its result) heads the Chat tab.
      if (tab === "chat" && run && !view.busy && !view.error) {
        const hero = heroSection(summary, results);
        hero.classList.add("run-hero");
        p.append(hero);
      }

      const blocked = tab === "chat" && !run && !view.busy && !view.error ? accountNotice() : null;
      const body = el("div", { class: `body ${tab}-pane`, id: "pane", role: "tabpanel", "aria-labelledby": `tab-${tab}` });
      if (tab === "tailor") body.append(...[jobActionError(), ctl.job?.data ? jobTailor() : null].filter(Boolean));
      else if (tab === "settings") settingsPane(body);
      else chatPane(body, { run, form, results, blocked });
      p.append(body);
      // A reply replacing "Thinking…" counts as new, so the chat scrolls to show all of it.
      const seen = `${ctl.chat.lines.length}:${ctl.chat.pending}`;
      const chatting = tab === "chat" && run && !ctl.submittedReported;
      const newLines = chatting && (!samePane || agentLive() || seen !== view.chatSeen);
      if (chatting) view.chatSeen = seen;
      queueMicrotask(() => { body.scrollTop = newLines ? body.scrollHeight : samePane ? prevScroll : 0; });

      if (view.toast) {
        p.append(el("div", { class: view.toastPersist ? "toast sticky" : "toast", role: view.toastPersist ? "alert" : "status" },
          el("span", { class: "grow" }, view.toast),
          view.toastPersist ? btn("Dismiss", dismissToast, "ghost", { "aria-label": "Dismiss message" }) : null));
      }
      if (tab !== "chat") return void wrap.append(p);
      // Chat's one next step, pinned above the message box, then this application's options.
      if (!view.busy && !view.error) {
        const act = el("div", { class: "act" });
        if (run) {
          const next = runActions(results);
          if (next) act.append(next);
        }
        const opts = runOptions((form && !blocked) || (run && !ctl.submittedReported && !isPostingGone()));
        if (opts) act.append(opts);
        if (act.childNodes.length) p.append(act);
      }
      if (live && !isPostingGone()) p.append(composer());
      wrap.append(p);
    }

    function mount(wrap) {
      if (!root.contains(styleEl)) root.replaceChildren(styleEl);
      const old = root.querySelector(".wrap");
      // The agent reports several times per step, mostly with nothing new to show: keeping the
      // identical panel avoids restarting its spinner and animations (a visible flicker).
      if (old && old.outerHTML === wrap.outerHTML) return;
      if (old) old.replaceWith(wrap);
      else root.append(wrap);
    }

    function render() {
      ensure();
      if (pressed) { renderHeld = true; return; }
      renderHeld = false;
      // Re-rendering replaces the panel; keep the chat box focused while the user is typing.
      const focused = root.activeElement;
      const typingIn = ["composer-input", "note-input"].find((name) => focused?.classList?.contains(name));
      const typing = typingIn ? focused.selectionStart : null;
      const prevScroll = root.querySelector(".body")?.scrollTop ?? 0;
      const app = ctl.state?.ctx?.app;
      const tracked = app ?? view.account?.app;
      const results = ctl.state?.results ?? [];
      const summary = P.summarize(results, { submitted: ctl.submittedReported });
      const job = jobShown() ? ctl.job.data : null;
      const title = app?.title || job?.title || tracked?.title || document.title || "ApplyShortly";
      const subtitle = [app?.company_name || job?.company || tracked?.company_name, ctl.state && ctl.state.appId == null ? "Not tracked in ApplyShortly" : null]
        .filter(Boolean).join(" · ");

      const wrap = el("div", { class: "wrap", "data-theme": view.theme === "light" || view.theme === "dark" ? view.theme : null });

      const needs = attention();
      if (needs && needs !== view.attentionKey) {
        if (view.minimized) view.tab = "chat"; // reopened for a question: straight to it. Open on Tailor, the Chat tab shows a dot instead.
        view.minimized = false;
      }
      view.attentionKey = needs;

      // The sidebar; or, closed on a page with an application form, the Apply button; on a job page
      // without a form, its match score (also on the toolbar icon); or nothing.
      if (active() ? view.minimized : !view.jobOpen) {
        if (!launcherWanted()) { removeHost(); return; }
        pushPage(false);
        const open = root.querySelector(".p.side:not(.leaving)");
        if (open && motionOk()) { // the sidebar slides out first, then the button appears
          open.classList.add("leaving");
          clearTimeout(leaveTimer);
          leaveTimer = setTimeout(render, 140);
          return;
        }
        wrap.append(launcherButton());
        mount(wrap);
        return;
      }
      clearTimeout(leaveTimer);
      view.launcherHidden = false; // hidden during a run only until the sidebar opens again
      sidebar(wrap, { summary, results, title, subtitle, prevScroll });
      mount(wrap);
      pushPage(true);
      if (typing !== null) {
        const input = root.querySelector(`.${typingIn}`);
        input?.focus({ preventScroll: true });
        input?.setSelectionRange(typing, typing);
      }
    }

    /** The theme and the switches, from the extension (pages can't read its storage). */
    async function loadPrefs() {
      const prefs = await ctl.send({ type: "panelPrefs" });
      if (!prefs) return;
      if (prefs.theme) view.theme = prefs.theme;
      for (const key of ["autoApply", "aiDrafts", "fillOptional", "autoShowLauncher", "autoCheckJobs", "extensionEngine", "edgePos"]) if (key in prefs) view[key] = prefs[key];
    }
    /** The account and this page, as the Settings tab and Chat show them. */
    async function loadAccount() {
      // No answer is a failure too: Settings shows it with Try again rather than "Checking…" forever.
      try { view.account = (await ctl.send({ type: "panelStatus" })) ?? { failed: true }; } catch { view.account = { failed: true }; }
      if (host?.isConnected) render();
    }
    try { void loadPrefs()?.then?.(() => { if (host?.isConnected) render(); })?.catch?.(() => {}); } catch { /* not connected */ }
    let retryAppId = null;
    return {
      render,
      toast,
      busy(text) { launcherToken++; Object.assign(view, { busy: text, error: null, launcher: false, jobOpen: false, minimized: false, tab: null }); render(); },
      idle() { view.busy = null; render(); },
      fail(err) {
        launcherToken++;
        view.busy = null;
        view.launcher = false;
        view.minimized = false; // nothing can go on until the user sees why
        view.error = P.friendlyError(err.message, err.status, ctl.state?.ctx?.baseUrl, err.code, err.runId);
        render();
      },
      /** A form was found: the Apply button shows on the right edge (the setting "Apply button on forms"); a click starts filling. */
      async showLauncher() {
        const token = ++launcherToken;
        try { await loadPrefs(); } catch { /* keep system theme */ }
        if (token !== launcherToken) return;
        if (view.busy || view.error || ctl.state?.ctx || ctl.submittedReported || ctl.agent) return;
        view.launcher = true;
        render();
        void loadAccount();
      },
      /** The toolbar icon: open the sidebar on this page, whatever is on it. */
      openSidebar() {
        Object.assign(view, { jobDismissed: false, jobOpen: true, minimized: false });
        render();
        root.querySelector(".p")?.focus({ preventScroll: true });
        void loadPrefs().then(render).catch(() => {});
        void loadAccount();
      },
      /** The toolbar icon: closes the sidebar when it is showing, opens it otherwise. */
      toggleSidebar() {
        if (sidebarOpen()) close();
        else this.openSidebar();
      },
      /** The settings changed elsewhere (another tab, the options page). */
      prefsChanged() {
        void loadPrefs().then(() => { if (host?.isConnected) render(); }).catch(() => {});
      },
      /** The AI check found the page's form is not a job application: drop the Apply button, but leave a sidebar the user opened. */
      formRejected() {
        if (!sidebarOpen()) return this.hideLauncher();
        launcherToken++;
        view.launcher = false;
        render();
      },
      hideLauncher() {
        launcherToken++;
        if (!view.launcher) return;
        view.launcher = false;
        if (!ctl.state?.ctx && !ctl.agent && !view.busy && !view.error) {
          if (jobShown()) render();
          else removeHost();
        }
      },
      /** The job card changed (a check, a score, a tailoring action), or the page moved to another job. */
      jobChanged({ fresh = false }: { fresh?: boolean } = {}) {
        if (fresh) Object.assign(view, { jobDismissed: false, jobApplyHidden: false, jobOpen: sidebarOpen(), tab: null, matchOpen: false });
        const other = view.launcher || view.busy || view.error || ctl.state?.ctx || ctl.agent || ctl.submittedReported;
        if (!jobShown() && !other) { view.jobOpen = false; removeHost(); return; }
        if (other && !host?.isConnected) return; // a panel the user closed stays closed
        render();
      },
      /** Opens the sidebar with the score's details unfolded (the user asked to check this page). */
      openJob() {
        Object.assign(view, { jobDismissed: false, jobOpen: true, minimized: false, matchOpen: true });
        render();
        void loadAccount();
      },
      setRetry(appId) { retryAppId = appId; },
      /** Shows the agent's latest update. The panel opens by itself only when the agent needs answers. */
      agent(show) {
        launcherToken++;
        view.launcher = false;
        if (show) Object.assign(view, { busy: null, error: null });
        render();
      },
      /** Shows the panel with a message, e.g. why Auto apply didn't submit. */
      stop(text) {
        view.minimized = false;
        toast(text, { persist: true });
      },
      /** Counts down before Auto apply submits; resolves false if the user cancels. */
      countdown(seconds) {
        return new Promise((resolve) => {
          const c: any = { left: seconds };
          const finish = (go) => {
            if (view.countdown !== c) return;
            clearInterval(c.timer);
            view.countdown = null;
            render();
            resolve(go);
          };
          c.cancel = () => finish(false);
          c.timer = setInterval(() => {
            if (--c.left <= 0) return finish(true);
            // Change the number in place: re-rendering would replace the Cancel button each second.
            const label = root.querySelector(".cd");
            if (label) label.textContent = `Submitting in ${c.left}s…`;
            else render();
          }, 1000);
          Object.assign(view, { countdown: c, minimized: false });
          render();
          root.querySelector("[data-cancel]")?.focus({ preventScroll: true }); // Enter cancels
        });
      },
      focus: focusField,
      countdownLeft() { return view.countdown?.left ?? null; },
      cancelCountdown() { view.countdown?.cancel(); },
      async restore(_opts: { show?: boolean } = {}) {
        try { await loadPrefs(); } catch { /* no storage: the page's colour scheme, default switches */ }
        launcherToken++;
        view.launcher = false;
        // A new run opens the sidebar, never the folded tab.
        if (!host?.isConnected || !root?.querySelector(".p")) {
          view.attentionKey = null;
          view.minimized = false;
        }
      },
    };
  }

  globalThis.JobHuntPanelView = { create };
})();
