export interface ExtensionAccount {
  email: string;
  name: string | null;
  credits: number;
  plan: "free" | "pro" | "premium";
  billing_enabled: boolean;
  ai: { mode: "platform" | "personal"; provider: "gemini" | "anthropic" | "openai" | null; configured: { provider: "gemini" | "anthropic" | "openai"; model: string }[] };
  has_profile?: boolean;
  contact_ready?: boolean;
  resume_ready?: boolean;
}

// Typed client for the Job Hunt extension bridge (/api/extension/*).
// Mirrors extension-bridge/openapi.json; keep the two in sync (CI checks the spec, tsc checks this).
// Call it from the extension's background service worker: with host_permissions for the
// platform origin, requests there are not subject to the job page's CORS rules.

export interface Link {
  label: string;
  url: string;
}

export interface ExtensionAnswer {
  id?: number;
  question_pattern: string;
  question_variants?: string[];
  answer: string;
  tags: string[];
  times_used?: number;
}

export interface ExtensionPreferences {
  notice_period_days: number | null;
  current_ctc: string | null; // decimals arrive as strings
  expected_ctc: string | null;
  currency: string | null;
  available_from: string | null; // YYYY-MM-DD
  willing_to_relocate: boolean;
  requires_sponsorship: boolean | null; // always null now: sponsorship is decided per job country from work_authorization
  work_authorization: Record<string, string>;
  time_zone_regions?: string[];
}

export interface ExtensionProfile {
  full_name: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  street_address?: string | null;
  city?: string | null;
  state?: string | null;
  postal_code?: string | null;
  country?: string | null;
  links: Link[];
  summary: string | null;
  cover_letter?: string | null;
  total_experience_years: number | null;
  skills: string[];
  experience: Record<string, unknown>[];
  education: Record<string, unknown>[];
  languages?: Record<string, unknown>[];
  preferences: ExtensionPreferences | null;
  answers: ExtensionAnswer[];
  answers_total?: number;
  resume_url: string | null; // relative to the platform origin; needs the same API key
  cover_letter_url?: string | null; // relative to the platform origin; needs the same API key
}

export interface ExtensionApplication {
  id: number;
  company_name: string | null;
  title: string | null;
  status: string;
  apply_url: string | null;
  tailored_summary: string | null;
  cover_letter: string | null;
  /** The tailored resume the user approved for this application; use it instead of the profile's resume_url. */
  resume_url?: string | null;
  /** This application's cover letter as a PDF or DOCX file. */
  cover_letter_url?: string | null;
}

export interface FieldReport {
  label: string;
  value?: string;
  reason?: string;
  [key: string]: unknown;
}

export type ExtensionEventKind = "opened" | "filled" | "submission_attempted" | "submitted" | "failed" | "stopped";

export interface ExtensionEvent {
  application_id: number;
  event: ExtensionEventKind;
  url?: string | null;
  filled_fields?: FieldReport[];
  unresolved_fields?: FieldReport[];
  note?: string | null;
  /** With "failed" or "stopped": why it stopped (the platform's FailureCode, e.g. "agent_stuck"). */
  failure_code?: string | null;
  /** Opt-in: save learnable filled answers to AnswerBank when event is "submitted". */
  save_answers?: boolean;
  /** The extension's package version, for the platform's troubleshooting records. */
  runtime_version?: string | null;
  /** The form agent's model session, so an outcome or stop joins that session's record. */
  session_id?: string | null;
}

export interface ExtensionEventResult {
  application_id: number;
  status: string;
}

export interface AnswerSuggestRequest {
  question: string;
  application_id?: number | null;
  /** false = profile facts and answer bank only (no LLM cost). */
  allow_generate?: boolean;
  /** The job as the page shows it; used for drafts only when there is no application_id. */
  page?: PageJob | null;
}

export interface PageJob {
  title?: string;
  company?: string;
  /** Visible page text, at most 6000 characters. */
  description?: string;
}

export interface AnswerSuggestion {
  answer: string | null;
  source: "profile" | "answer_bank" | "generated" | "none";
  needs_review: boolean;
  answer_id?: number | null;
  similarity?: number | null;
  matched_question?: string | null;
}

export interface AssistMessage {
  role: "user" | "assistant";
  text: string;
}

/** A question on the page, as the panel's Assistant tab describes it. */
export interface AssistFormField {
  key: string;
  label: string;
  kind: string;
  options?: string[];
  required?: boolean;
}

export interface AssistRequest {
  messages: AssistMessage[];
  fields: AssistFormField[];
  /** Field key → the value currently on the page. */
  current?: Record<string, string>;
}

export interface AssistResponse {
  reply: string;
  /** Field key → value to write into the page; option fields use one of their options. */
  updates: Record<string, string>;
  warnings: string[];
  done: boolean;
  choices: string[];
}

/** One interactive element of the page, as the form agent observed it. */
export interface AgentElement {
  href?: string | null;
  identity?: string;
  section?: string;
  frame?: string;
  bounds?: number[] | null;
  user_edited?: boolean;
  /** The driver's handle, valid only within the observation that carried it. */
  ref: string;
  role: string;
  name?: string;
  input_type?: string | null;
  value?: string | null;
  checked?: boolean | null;
  required?: boolean;
  invalid?: boolean;
  error?: string | null;
  options?: string[];
  group?: string | null;
  disabled?: boolean;
  in_viewport?: boolean;
  popup?: boolean;
  submit_like?: boolean;
}

export interface AgentObservation {
  observation_id?: string | null;
  document_id?: string | null;
  step_label?: string;
  coverage?: string[];
  accessibility?: string;
  viewport_width?: number;
  viewport_height?: number;
  tabs?: { id: number; url: string; title?: string }[];
  url: string;
  title?: string;
  dialog?: string | null;
  blockers?: ("captcha" | "login")[];
  errors?: string[];
  text?: string;
  elements?: AgentElement[];
  more_below?: boolean;
  /** Base64 JPEG, only when the previous response asked for one. */
  screenshot?: string | null;
  /** Screenshot pixels per CSS pixel (below 1 when the capture was downscaled). */
  screenshot_scale?: number;
}

export interface AgentActionResult {
  command_id?: string | null;
  effect?: string | null;
  index: number;
  ok: boolean;
  detail?: string | null;
  /** What the page showed after a verified command (committed/verified, fill_form fields, options, review). Under 10 KB. */
  result?: Record<string, unknown> | null;
}

export interface AgentStepRequest {
  extension_engine?: "rules_led" | "ai_led";
  runtime_version?: string;
  guarded_commands: true;
  request_id?: string | null;
  user_message?: string | null;
  inspect_only?: boolean;
  session_id?: string | null;
  application_id?: number | null;
  observation: AgentObservation;
  results?: AgentActionResult[];
  user_reply?: string | null;
  skip_question?: boolean;
  resumed?: boolean;
  in_user_tab?: boolean;
  /** This extension runs fill_form / options / review and reports each action's `result`. */
  verified_commands?: boolean; local_planner?: boolean;
}

/** One entry of a fill_form: typed or chosen (`text`), or checked. */
export interface AgentFieldWrite {
  ref: string;
  text?: string | null;
  checked?: boolean | null;
}

/** A vetted step. There is no submit action: the user always sends the form. */
export interface AgentAction {
  command_id?: string | null;
  observation_id?: string | null;
  x?: number | null;
  y?: number | null;
  tab_id?: number | null;
  type: "click" | "type" | "select" | "check" | "upload" | "press" | "scroll" | "wait" | "switch_tab" | "hover" | "drag" | "wait_for" | "fill_form" | "options" | "review";
  ref?: string | null;
  /** fill_form: 1-25 writes, run one after another and stopped at the first that does not stick. */
  fields?: AgentFieldWrite[] | null;
  /** drag: the element to drop on. */
  to_ref?: string | null;
  /** The text to type, the option to select, or (wait_for) the text to wait for. */
  text?: string | null;
  checked?: boolean | null;
  file?: "resume" | "cover_letter" | null;
  key?: "Enter" | "Tab" | "Escape" | "ArrowDown" | "ArrowUp" | "Space" | null;
  direction?: "up" | "down" | null;
  ms?: number | null;
  label?: string;
}

export interface AgentStepResponse {
  guarded_commands: true;
  observation_id?: string | null;
  session_id: string;
  agent_engine?: "rules_led" | "ai_led" | null;
  status: "continue" | "ask_user" | "ready_for_review" | "failed";
  actions: AgentAction[];
  message: string;
  question: { kind: "blocker" | "question" | "click"; text: string; ref?: string | null; optional?: boolean; actions?: ("draft" | "skip" | "on_page")[] } | null;
  focus_query?: string;
  want_screenshot: boolean;
  annotate_screenshot?: boolean;
  filled: { label: string; value: string; source: string; needs_review: boolean }[];
  unresolved: string[];
  failure_code: string | null;
  step: number;
}

/** Fragment the platform's "Open & Autofill" button appends to the posting URL. */
export const AUTOFILL_FRAGMENT = "jobhunt-autofill";
/** Added when the user clicked Apply in ApplyShortly: a one-time code that, claimed, lets Auto
 * apply submit (only once every required field is answered, after its countdown). */
export const AUTO_APPLY_FRAGMENT = "jobhunt-auto";

export function autofillIdFromUrl(url: string): number | null {
  const match = new URL(url).hash.match(new RegExp(`${AUTOFILL_FRAGMENT}=(\\d+)`));
  return match?.[1] ? Number(match[1]) : null;
}

export function autoApplyCodeFromUrl(url: string): string | null {
  const match = new URL(url).hash.match(new RegExp(`${AUTO_APPLY_FRAGMENT}=([A-Za-z0-9_-]{16,64})`));
  return match?.[1] ?? null;
}

export interface ExtensionAutoApply {
  auto_submit: boolean;
}

/** A job Autopilot couldn't finish on its own because it needs this browser's sign-ins. */
export interface ExtensionAutopilotItem {
  application_id: number;
  url: string;
  /** The one-time Auto apply code, to put in the link's fragment. */
  code: string;
}

/** The page Autopilot's window opens: the posting with the id and the one-time code in the fragment. */
export function autoApplyUrl(url: string, id: number, code: string): string | null {
  try {
    const target = new URL(url);
    if (!/^https?:$/.test(target.protocol) || !Number.isInteger(id) || !/^[A-Za-z0-9_-]{16,64}$/.test(code)) return null;
    target.hash = `${AUTOFILL_FRAGMENT}=${id}&${AUTO_APPLY_FRAGMENT}=${code}`;
    return target.href;
  } catch {
    return null;
  }
}

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    /** With `submission_unconfirmed`: the run whose outcome the user should verify. */
    readonly runId?: number,
  ) {
    super(message);
  }
}

export class JobHuntBridge {
  constructor(
    private readonly baseUrl: string, // e.g. "http://localhost:3000"
    private readonly token: string, // the user's API key (Settings → API keys), "jh_…"
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { detail?: unknown; code?: unknown; run_id?: unknown };
      throw new BridgeError(
        res.status,
        typeof body.detail === "string" ? body.detail : res.statusText,
        typeof body.code === "string" ? body.code : undefined,
        typeof body.run_id === "number" && Number.isInteger(body.run_id) && body.run_id > 0 ? body.run_id : undefined,
      );
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  browserRelayUrl(): string {
    const url = new URL(`${this.baseUrl}/api/extension/browser/relay`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.href;
  }

  registerBrowser(name: string): Promise<{ device_id: string }> {
    return this.request("/api/extension/browser/devices", { method: "POST", body: JSON.stringify({ name }) });
  }

  account(): Promise<ExtensionAccount> { return this.request("/api/extension/account"); }

  aiSettings(): Promise<ExtensionAccount["ai"]> { return this.request("/api/extension/ai"); }

  selectAI(body: { mode: "platform" | "personal"; provider?: "openai" | "anthropic" | "gemini" }): Promise<ExtensionAccount["ai"]> {
    return this.request("/api/extension/ai", { method: "PUT", body: JSON.stringify(body) });
  }



  deleteAIProvider(provider: "openai" | "anthropic" | "gemini"): Promise<ExtensionAccount["ai"]> {
    return this.request(`/api/extension/ai/providers/${encodeURIComponent(provider)}`, { method: "DELETE" });
  }

  websiteTicket(): Promise<{ ticket: string }> { return this.request("/api/extension-auth/website-ticket", { method: "POST" }); }

  disconnect(): Promise<void> { return this.request("/api/extension/disconnect", { method: "POST" }); }

  profile(): Promise<ExtensionProfile> {
    return this.request("/api/extension/profile");
  }

  /** The profile resume, or an application's own file when given its `resume_url`. */
  async resume(resumeUrl: string = "/api/extension/resume"): Promise<Blob> {
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}${resumeUrl}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) throw new BridgeError(res.status, "No resume uploaded");
    return res.blob();
  }

  /** The profile cover letter file, or an application's own file when given its `cover_letter_url`. */
  async coverLetter(coverLetterUrl: string = "/api/extension/cover-letter"): Promise<Blob> {
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}${coverLetterUrl}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) throw new BridgeError(res.status, "No cover letter uploaded");
    return res.blob();
  }

  application(id: number): Promise<ExtensionApplication> {
    return this.request(`/api/extension/applications/${id}`);
  }

  /** Register a page the user started filling so its outcome syncs to Applications. */
  trackApplication(body: { url: string; title?: string; company?: string }): Promise<ExtensionApplication> {
    return this.request("/api/extension/applications/track", { method: "POST", body: JSON.stringify(body) });
  }

  /** Claims the one-time Auto apply code from the link ApplyShortly opened; true only once. */
  claimAutoApply(id: number, code: string): Promise<ExtensionAutoApply> {
    return this.request(`/api/extension/applications/${id}/auto-apply`, { method: "POST", body: JSON.stringify({ code }) });
  }

  /** The next job Autopilot needs this browser for, or null when nothing is due. */
  autopilotNext(): Promise<ExtensionAutopilotItem | null> {
    return this.request("/api/extension/autopilot/next", { method: "POST" });
  }

  /** Resolves to null when the page isn't a tracked application. */
  async lookup(pageUrl: string): Promise<ExtensionApplication | null> {
    try {
      return await this.request(`/api/extension/applications/lookup?url=${encodeURIComponent(pageUrl)}`);
    } catch (err) {
      if (err instanceof BridgeError && err.status === 404) return null;
      throw err;
    }
  }

  suggestAnswer(body: AnswerSuggestRequest): Promise<AnswerSuggestion> {
    return this.request("/api/extension/answers/suggest", { method: "POST", body: JSON.stringify(body) });
  }

  assistFill(body: AssistRequest): Promise<AssistResponse> {
    return this.request("/api/extension/assistant/fill", { method: "POST", body: JSON.stringify(body) });
  }

  /** One round trip of the form agent: the page as observed → the next vetted actions. */
  agentCapabilities(custom = false, engine: "rules_led" | "ai_led" = "ai_led"): Promise<{guarded_commands: true; agent_engine: "rules_led" | "ai_led"; extension_engine?: "rules_led" | "ai_led"; verified_commands?: boolean; local_planner?: boolean; planner?: "custom"}> {
    const query = new URLSearchParams({ extension_engine: engine, ...(custom ? { planner: "custom" } : {}) });
    return this.request(`/api/extension/agent/capabilities?${query}`);
  }

  agentModel(body: { session_id: string; application_id: number | null; request_id: string; messages: Array<{role: string; content: string}>; max_output_tokens: number; images?: string[]; native_tools?: boolean }): Promise<{text: string; tool_calls?: Array<{name: string; arguments: Record<string, unknown>}>; tool_calls_unsupported?: boolean}> {
    return this.request("/api/extension/agent/model", { method: "POST", body: JSON.stringify(body) });
  }

  /** A submit attempt the page didn't confirm: one AI read of the page before and after the click. */
  submitCheck(body: { application_id: number | null; url: string; before_text: string; after_text: string; screenshot?: string }): Promise<{ confirmed: boolean; verdict: "submitted" | "not_submitted" | "unclear"; evidence: string }> {
    return this.request("/api/extension/agent/submit-check", { method: "POST", body: JSON.stringify(body) });
  }

  /** Whether the form on the user's page is a job application (the Apply button's check). */
  formCheck(body: { url: string; title: string; heading: string; submit_text: string; fields: Array<{ kind: string; label: string }> }): Promise<{ verdict: "application" | "not_application" | "unclear"; reason: string }> {
    return this.request("/api/extension/form-check", { method: "POST", body: JSON.stringify(body) });
  }

  diagnostic(body: {
    session_key: string; application_id?: number | null; runtime: 'extension';
    status?: 'running' | 'waiting' | 'failed' | 'submitted' | 'ready_for_review' | 'cancelled' | 'submission_unconfirmed' | 'interrupted';
    page_url?: string; failure_code?: string; stage?: string; version?: string;
    events?: Array<{ id: string; sequence: number; kind: 'message' | 'action' | 'result' | 'error' | 'state' | 'heartbeat'; data?: Record<string, unknown> }>;
    screenshot?: string;
  }): Promise<{ id: number }> {
    return this.request('/api/extension/agent/diagnostic', { method: 'POST', body: JSON.stringify(body) });
  }

  agentStep(body: AgentStepRequest): Promise<AgentStepResponse> {
    return this.request("/api/extension/agent/step", { method: "POST", body: JSON.stringify(body) });
  }

  report(event: ExtensionEvent): Promise<ExtensionEventResult> {
    return this.request("/api/extension/events", { method: "POST", body: JSON.stringify(event) });
  }

  // ---- the job card: the match score and tailoring for the job page the user is viewing ----

  /** Stores the viewed job (no application) and gives its keyword/embedding score. */
  checkJob(body: ExtensionJobCheck): Promise<ExtensionJobMatch> {
    return this.request("/api/extension/jobs/check", { method: "POST", body: JSON.stringify(body) });
  }

  jobMatch(jobId: number): Promise<ExtensionJobMatch> {
    return this.request(`/api/extension/jobs/${jobId}`);
  }

  /** The AI score now, when `llm` was "available" (free, within the plan's daily limit). */
  scoreJob(jobId: number): Promise<ExtensionJobMatch> {
    return this.request(`/api/extension/jobs/${jobId}/score`, { method: "POST" });
  }

  /** Saves the job in Applications (status saved) so it can be tailored; idempotent. */
  saveJob(jobId: number): Promise<ExtensionJobMatch> {
    return this.request(`/api/extension/jobs/${jobId}/application`, { method: "POST" });
  }

  tailoring(applicationId: number): Promise<TailoringState> {
    return this.request(`/api/extension/applications/${applicationId}/tailor`);
  }

  /** Writes a summary, cover letter or resume for this job. Uses AI credits (402 when out). */
  tailor(applicationId: number, kind: "summary" | "cover-letter" | "resume"): Promise<{ text?: string; resume?: unknown; warnings: string[] }> {
    return this.request(`/api/extension/applications/${applicationId}/tailor/${kind}`, {
      method: "POST",
      ...(kind === "summary" ? {} : { body: "{}" }),
    });
  }

  /** Approve (true) or drop (false) the tailored resume for this application's uploads. */
  approveResume(applicationId: number, approve: boolean): Promise<TailoringState> {
    return this.request(`/api/extension/applications/${applicationId}/tailor/resume/approve`, { method: approve ? "POST" : "DELETE" });
  }

  /** Approve (true) or drop (false) the cover letter for this application's form fills. */
  approveCoverLetter(applicationId: number, approve: boolean): Promise<TailoringState> {
    return this.request(`/api/extension/applications/${applicationId}/tailor/cover-letter/approve`, { method: approve ? "POST" : "DELETE" });
  }

  /** The tailored resume draft or the cover letter as a PDF or Word file. */
  async tailoredFile(applicationId: number, kind: "resume" | "cover-letter", format: "pdf" | "docx"): Promise<Blob> {
    const res = await this.fetchImpl(
      `${this.baseUrl.replace(/\/$/, "")}/api/extension/applications/${applicationId}/tailor/${kind}/file?format=${format}`,
      { headers: { Authorization: `Bearer ${this.token}` } },
    );
    if (!res.ok) throw new BridgeError(res.status, "Nothing tailored yet");
    return res.blob();
  }
}

export interface ExtensionJobCheck {
  url: string;
  title?: string;
  company?: string;
  location?: string;
  description?: string;
  application_id?: number | null;
}

export interface TailoringState {
  resume: unknown | null;
  resume_approved: boolean;
  resume_approved_at: string | null;
  profile_changed: boolean;
  analysis: unknown | null;
  file_format: "pdf" | "docx";
  /** False when the profile has no work history a tailored resume can be written from. */
  has_work_history?: boolean;
  /** The cover letter is used in forms and uploads; a generated draft isn't until approved. */
  cover_letter_approved?: boolean;
  /** Each draft's review warnings (claims the resume doesn't support). Older servers omit them. */
  resume_warnings?: string[];
  cover_letter_warnings?: string[];
  summary_warnings?: string[];
}

export interface ExtensionJobMatch {
  job_id: number;
  title: string;
  company: string;
  location: string | null;
  status: "scored" | "provisional" | "filtered" | "no_profile";
  scores: { final: number | null; keyword: number | null; embedding: number | null; llm: number | null; weights: Record<string, number>; provisional: boolean } | null;
  filter_reasons: string[];
  matched_skills: string[];
  missing_skills: string[];
  fit_summary: string | null;
  seniority_fit: string | null;
  llm: "done" | "available" | "filtered" | "below_threshold" | "queued" | "cap_reached" | "unavailable";
  llm_scores_left: number | null;
  profile: { name: string | null; headline: string | null; years: number | null; top_skills: string[] } | null;
  application: { id: number; status: string; tailored_summary: string | null; cover_letter: string | null; tailoring: TailoringState } | null;
  billing_enabled: boolean;
  credits: number;
}
