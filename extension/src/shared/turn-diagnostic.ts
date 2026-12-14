// Troubleshooting facts sent with each form-agent model turn. The platform stores them only when
// browser diagnostics are on, and never shows them to the model. No labels or field values: only
// each control's state, the page address without query or fragment, and the page's own errors.

import { redactUrl } from "../page-control/cdp.js";

const ROLES = new Set(["textbox", "checkbox", "radio", "combobox", "button", "select", "file", "textarea"]);
const SENSITIVE_BLOCKERS = new Set(["login", "captcha"]);
const MAX_ELEMENTS = 400;
const MAX_ERRORS = 50;

export interface TurnDiagnostic {
  page_url: string;
  step: number;
  runtime_version?: string;
  sensitive: boolean;
  password_refs: string[];
  structure: { role: string; required: boolean; invalid: boolean; checked: boolean; value_present: boolean }[];
  console: Record<string, unknown>[];
  network: Record<string, unknown>[];
}

const version = (): string | undefined => {
  try {
    return globalThis.chrome?.runtime?.getManifest?.().version?.slice(0, 40);
  } catch {
    return undefined;
  }
};

/** The page facts for one turn: `obs` is the observation the turn was planned on. */
export function turnDiagnostic(obs: any, step: number): TurnDiagnostic {
  const elements: any[] = Array.isArray(obs?.elements) ? obs.elements : [];
  const passwords = elements.filter((e) => e?.input_type === "password");
  const blockers: string[] = Array.isArray(obs?.blockers) ? obs.blockers : [];
  const list = (value: unknown) => (Array.isArray(value) ? value.slice(-MAX_ERRORS) : []);
  const runtimeVersion = version();
  return {
    page_url: redactUrl(obs?.url ?? "").slice(0, 2000),
    step: Math.max(0, Math.floor(Number(step) || 0)),
    ...(runtimeVersion ? { runtime_version: runtimeVersion } : {}),
    // A sign-in or verification page: no screenshot and no typed text are kept. A password field on
    // an application form only drops the screenshot and what was typed into that field.
    sensitive: blockers.some((b) => SENSITIVE_BLOCKERS.has(b)),
    password_refs: passwords.map((e) => String(e.ref ?? "").slice(0, 64)).filter(Boolean).slice(0, 50),
    structure: elements.slice(0, MAX_ELEMENTS).map((e) => ({
      role: ROLES.has(e?.role) ? e.role : "other",
      required: Boolean(e?.required),
      invalid: Boolean(e?.invalid),
      checked: Boolean(e?.checked),
      value_present: e?.input_type !== "password" && e?.value != null && String(e.value) !== "",
    })),
    console: list(obs?.diagnostics?.console),
    network: list(obs?.diagnostics?.network),
  };
}
