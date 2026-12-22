// The job card: the match score, the user's profile at a glance and tailoring for the job page the
// user is viewing. What a page says about its job, whether it is a single job posting, and what the
// card shows, as pure functions over the document (no chrome.*, no rendering) so they're tested in
// jsdom. Exposed as globalThis.JobHuntJobCard; content.js sends the job, panel-view.js draws the card.
//
// Only a page that reads as one job posting is ever sent (looksLikeJobPosting), and only its title,
// company, location and posting text.

(() => {
  if ((globalThis as any).JobHuntJobCard) return;

  const MAX_DESCRIPTION = 12000;
  const MIN_DESCRIPTION = 600;

  const clean = (value: any) => String(value ?? "").replace(/\s+/g, " ").trim();
  const block = (value: any) => String(value ?? "").replace(/[ \t ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();

  /** HTML from JSON-LD as readable text, without running it (a detached template never loads). */
  function htmlText(doc: any, html: string): string {
    if (!/[<&]/.test(html)) return block(html);
    const template = doc.createElement("template");
    template.innerHTML = html.replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\b[^>]*>/gi, (m: string) => `${m}\n`);
    return block(template.content.textContent);
  }

  function ldLocation(posting: any): string {
    const places = Array.isArray(posting?.jobLocation) ? posting.jobLocation : posting?.jobLocation ? [posting.jobLocation] : [];
    const names = places.map((place: any) => {
      const address = place?.address;
      if (typeof address === "string") return clean(address);
      const country = typeof address?.addressCountry === "object" ? address.addressCountry?.name : address?.addressCountry;
      return [address?.addressLocality, address?.addressRegion, country].filter(Boolean).map(clean).join(", ");
    }).filter(Boolean);
    if (posting?.jobLocationType === "TELECOMMUTE") names.push("Remote");
    return [...new Set(names)].join("; ").slice(0, 300);
  }

  /** The page's schema.org JobPosting, when it has exactly one. */
  function jsonLdPosting(doc: any): any | null {
    const found: any[] = [];
    const visit = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach(visit);
      const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
      if (types.some((t: any) => String(t ?? "").toLowerCase() === "jobposting")) found.push(node);
      if (Array.isArray(node["@graph"])) visit(node["@graph"]);
    };
    for (const s of doc.querySelectorAll?.('script[type="application/ld+json"]') ?? []) {
      try { visit(JSON.parse(s.textContent ?? "")); } catch { /* ignore malformed JSON-LD */ }
    }
    return found.length === 1 ? found[0] : null;
  }

  // Where postings keep their text: job boards' and ATSs' description containers first, then the
  // page's main content. The first that holds a real description wins.
  const DESCRIPTION_SELECTORS = [
    "#job-details", ".jobs-description__content", "#jobDescriptionText", ".job-desc",
    "[class*='job-description' i]", "[id*='job-description' i]", "[class*='jobDescription' i]", "[id*='jobDescription' i]",
    "[class*='posting-description' i]", "[data-testid*='description' i]", "[class*='description' i]", "[id*='description' i]",
    "[itemprop='description']", "article", "main", "[role='main']",
  ];

  function visibleText(el: any): string {
    return block(el?.innerText ?? el?.textContent ?? "");
  }

  function mainDescription(doc: any): string {
    for (const selector of DESCRIPTION_SELECTORS) {
      let nodes: any[] = [];
      try { nodes = Array.from(doc.querySelectorAll(selector)); } catch { continue; }
      const best = nodes.map(visibleText).sort((a, b) => b.length - a.length)[0] ?? "";
      if (best.length >= 400) return best;
    }
    return visibleText(doc.body);
  }

  const APPLY_TEXT = /^(?:easy\s+apply|apply(?:\s+now|\s+for\s+(?:this\s+)?(?:job|role|position))?|apply\s+on\s+company\s+(?:site|website)|i'?m\s+interested|quick\s+apply)$/i;

  function hasApplyControl(doc: any): boolean {
    for (const el of doc.querySelectorAll?.("button, a, [role='button'], input[type='submit']") ?? []) {
      const text = clean(el.getAttribute?.("aria-label") || el.value || el.textContent);
      if (text && text.length <= 40 && APPLY_TEXT.test(text.replace(/\s+to\s+.+$/i, ""))) return true;
    }
    return false;
  }

  /**
   * What the page says about its job, and the signals looksLikeJobPosting weighs. `base` is the
   * panel model's title/company reading (P.extractPageJob), which handles wizard-step titles.
   */
  function readJobPage(doc: any, href: string, base: { title?: string; company?: string } = {}) {
    const posting = jsonLdPosting(doc);
    const org = posting?.hiringOrganization;
    const ldTitle = clean(posting?.title);
    const ldDescription = posting?.description ? htmlText(doc, String(posting.description)) : "";
    const description = (ldDescription.length >= MIN_DESCRIPTION ? ldDescription : mainDescription(doc) || ldDescription).slice(0, MAX_DESCRIPTION);
    const heading = clean(doc.querySelector?.("h1")?.textContent);
    const password = Array.from(doc.querySelectorAll?.("input[type=password]") ?? []).some((el: any) => !el.hidden && el.type === "password");
    return {
      title: (ldTitle || heading || clean(base.title)).slice(0, 300),
      company: clean(typeof org === "string" ? org : org?.name) || clean(base.company),
      location: posting ? ldLocation(posting) : "",
      description,
      signals: {
        href,
        jsonLd: Boolean(posting && ldTitle),
        title: ldTitle || heading || clean(base.title),
        descriptionLength: description.length,
        sections: sectionCount(description),
        applyControl: hasApplyControl(doc),
        loginWall: password && description.length < 1500,
      },
    };
  }

  const SECTION_WORDS = [
    /responsibilit/i, /requirement/i, /qualification/i, /what you(?:'|’)?ll do/i, /about the (?:role|job|position)/i,
    /about you/i, /experience (?:with|in)/i, /benefits|perks/i, /nice to have|preferred/i, /skills/i, /job (?:type|description)/i,
  ];
  const sectionCount = (text: string) => SECTION_WORDS.filter((re) => re.test(text)).length;

  // Single-posting addresses on the boards and ATSs users apply through most.
  const POSTING_URL = [
    /linkedin\.com\/jobs\/view\/\d+/i, /linkedin\.com\/jobs\/.*[?&]currentJobId=\d+/i,
    /indeed\.[a-z.]+\/(?:viewjob|rc\/clk|.*[?&]vjk=)/i, /naukri\.com\/job-listings-/i,
    /greenhouse\.io\/.+\/jobs\/\d+/i, /[?&]gh_jid=\d+/i, /jobs\.lever\.co\/[^/]+\/[0-9a-f-]{20,}/i,
    /jobs\.ashbyhq\.com\/[^/]+\/[0-9a-f-]{20,}/i, /myworkdayjobs\.com\/.+\/job\//i, /smartrecruiters\.com\/[^/]+\/\d+/i,
    /apply\.workable\.com\/[^/]+\/j\//i, /glassdoor\.[a-z.]+\/job-listing\//i, /wellfound\.com\/jobs\/\d+/i,
    /\/(?:jobs?|careers?|positions?|openings?|vacanc(?:y|ies))\/[^/?#]*\d[^/?#]*/i,
  ];
  // Pages that are never a single job, even with a job's words on them.
  const NOT_A_POSTING = /\/(?:login|signin|sign-in|signup|register|account|settings|feed|messaging|notifications|search\/?$)/i;
  const GENERIC_TITLE = /^(?:jobs?|careers?|job (?:search|details?|description)|search results?|open positions|apply|home|sign in|log in)$/i;

  /** Whether the page is one job posting worth a match check: never a list, a sign-in or an article. */
  function looksLikeJobPosting(signals: any): boolean {
    if (!signals || signals.loginWall) return false;
    const title = clean(signals.title);
    if (!title || title.length > 200 || GENERIC_TITLE.test(title)) return false;
    if (signals.jsonLd) return signals.descriptionLength >= 200;
    const href = String(signals.href ?? "");
    let path = "";
    try { path = new URL(href).pathname; } catch { return false; }
    const postingUrl = POSTING_URL.some((re) => re.test(href));
    if (!postingUrl && NOT_A_POSTING.test(path)) return false;
    if (signals.descriptionLength < MIN_DESCRIPTION) return false;
    let score = 0;
    if (postingUrl) score += 2;
    if (signals.sections >= 2) score += 1;
    if (signals.sections >= 4) score += 1;
    if (signals.applyControl) score += 1;
    return score >= 3;
  }

  // Query parameters that name the job on a page (everything else is search state or tracking).
  const KEY_PARAMS = ["currentJobId", "jk", "vjk", "gh_jid", "jobId", "job_id", "jobid", "id"];

  /** One key per job, however the user reached it: the same posting isn't checked twice. */
  function jobPageKey(href: string): string {
    try {
      const url = new URL(href);
      const kept = KEY_PARAMS.filter((k) => url.searchParams.has(k)).map((k) => `${k}=${url.searchParams.get(k)}`);
      return `${url.origin}${url.pathname.replace(/\/$/, "")}${kept.length ? `?${kept.join("&")}` : ""}`;
    } catch {
      return String(href ?? "");
    }
  }

  // ---- what the card shows ----

  function scoreBand(score: number | null): string {
    if (score == null) return "Not scored yet";
    if (score >= 75) return "Strong match";
    if (score >= 55) return "Good match";
    if (score >= 35) return "Partial match";
    return "Weak match";
  }

  const ESTIMATE_NOTES: Record<string, string> = {
    available: "Keyword estimate. AI review in progress…",
    cap_reached: "Keyword estimate: today's AI reviews are used up.",
    below_threshold: "Keyword estimate: too low a match for an AI review.",
    queued: "Keyword estimate: the AI review runs tonight.",
    unavailable: "Keyword estimate: the AI review isn't available right now.",
  };

  /** A draft's stored review warnings; none from a server that doesn't send them. */
  const warningList = (value: any): string[] => (Array.isArray(value) ? value.map(clean).filter(Boolean).slice(0, 6) : []);

  /** The card's view of a check result (ExtensionJobMatch). */
  function cardModel(data: any) {
    const final = data?.scores?.final;
    const score = typeof final === "number" ? Math.round(final) : null;
    const app = data?.application ?? null;
    const tailoring = app?.tailoring ?? null;
    const resume = !tailoring?.resume ? "none" : tailoring.resume_approved ? "approved" : "draft";
    const summary = clean(app?.tailored_summary);
    const coverLetter = block(app?.cover_letter);
    // An older server sends no approval: its letters were always used.
    const letter = !coverLetter ? "none" : tailoring?.cover_letter_approved === false ? "draft" : "approved";
    return {
      status: data?.status ?? "provisional",
      score,
      band: data?.status === "filtered" ? "Outside your preferences" : scoreBand(score),
      estimate: data?.status === "provisional" && score != null,
      estimateNote: data?.status === "provisional" ? ESTIMATE_NOTES[data?.llm] ?? ESTIMATE_NOTES.unavailable : "",
      fitSummary: clean(data?.fit_summary),
      matched: (data?.matched_skills ?? []).slice(0, 8),
      missing: (data?.missing_skills ?? []).slice(0, 6),
      reasons: (data?.filter_reasons ?? []).slice(0, 4),
      profile: data?.profile ?? null,
      appId: app?.id ?? null,
      summary,
      resume,
      resumeStale: Boolean(tailoring?.profile_changed),
      // No work history to write a tailored resume from (an older server never says so).
      noWorkHistory: tailoring?.has_work_history === false,
      coverLetter,
      letter,
      // Shown beside each draft, so a claim the resume doesn't support is seen before it is used.
      warnings: {
        resume: resume === "none" ? [] : warningList(tailoring?.resume_warnings),
        coverLetter: coverLetter ? warningList(tailoring?.cover_letter_warnings) : [],
        summary: summary ? warningList(tailoring?.summary_warnings) : [],
      },
      billing: data?.billing_enabled === true,
      credits: typeof data?.credits === "number" ? data.credits : null,
    };
  }

  /** The chip on the floating button ("78% match"), or null before there is a score. */
  function chipText(data: any): string | null {
    const m = cardModel(data);
    if (m.status === "filtered") return "Not a fit";
    return m.score == null ? null : `${m.score}% match`;
  }

  /** Words for a failed card action (status and code come from the platform). */
  function errorText(err: any): { text: string; action: "billing" | "retry" | "settings" | "profile" | null } {
    const status = err?.status;
    const code = err?.code;
    if (code === "insufficient_credits" || code === "plan_limit" || status === 402)
      return { text: "You're out of AI credits for tailoring.", action: "billing" };
    if (status === 401 || status === 403) return { text: "Sign in to ApplyShortly again.", action: "settings" };
    if (code === "data_notice" || status === 428) return { text: "Review and accept the data notice in settings first.", action: "settings" };
    if (status === 429) return { text: "Too many checks right now. Try again in a minute.", action: "retry" };
    if (status === 503) return { text: "The AI is unavailable. Try again shortly.", action: "retry" };
    if (status === 422) return { text: clean(err?.message) || "Couldn't read this job's details.", action: null };
    if (status === 404) {
      const msg = clean(err?.message);
      if (!msg || /^not found$/i.test(msg)) {
        return { text: "Job match checking isn't available on this ApplyShortly server yet.", action: null };
      }
      return { text: msg, action: null };
    }
    if (status === 409 && /work history/i.test(String(err?.message))) return { text: "Add your work history to your profile first.", action: "profile" };
    if (status === 409 && /profile/i.test(String(err?.message))) return { text: "Finish your profile on ApplyShortly first.", action: "settings" };
    return { text: clean(err?.message) || "Something went wrong.", action: "retry" };
  }

  (globalThis as any).JobHuntJobCard = {
    readJobPage,
    looksLikeJobPosting,
    jobPageKey,
    scoreBand,
    cardModel,
    chipText,
    errorText,
  };
})();
