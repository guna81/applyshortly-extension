// One profile projection for custom planning, panel chat and answer drafting.
// Resume bytes and storage locations never go to the model.

import type { ExtensionProfile } from "./types.js";

function wholeNumberOrSame(value: unknown): unknown {
  if (value == null || value === "") return value;
  const n = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(n) ? Math.round(n) : value;
}

export function candidateContext(profile: Partial<ExtensionProfile> & Record<string, unknown>) {
  const preferences = profile.preferences
    ? {
        ...profile.preferences,
        ...(profile.preferences.current_ctc != null ? { current_ctc: wholeNumberOrSame(profile.preferences.current_ctc) } : {}),
        ...(profile.preferences.expected_ctc != null ? { expected_ctc: wholeNumberOrSame(profile.preferences.expected_ctc) } : {}),
        ...(profile.preferences.notice_period_days != null ? { notice_period_days: wholeNumberOrSame(profile.preferences.notice_period_days) } : {}),
      }
    : profile.preferences;
  return {
    full_name: profile.full_name,
    email: profile.email,
    phone: profile.phone,
    location: profile.location,
    ...(profile.street_address ? { street_address: profile.street_address } : {}),
    ...(profile.city ? { city: profile.city } : {}),
    ...(profile.state ? { state: profile.state } : {}),
    ...(profile.postal_code ? { postal_code: profile.postal_code } : {}),
    ...(profile.country ? { country: profile.country } : {}),
    gender: profile["gender"],
    date_of_birth: profile["date_of_birth"],
    links: profile.links,
    summary: profile.summary,
    ...(profile.cover_letter ? { cover_letter: profile.cover_letter } : {}),
    skills: profile.skills,
    experience: profile.experience,
    education: profile.education,
    ...(Array.isArray(profile.languages) && profile.languages.length > 0 ? { languages: profile.languages } : {}),
    total_experience_years: wholeNumberOrSame(profile.total_experience_years),
    preferences,
    answers: profile.answers,
    has_resume_file: Boolean(profile.resume_url),
    has_cover_letter_file: Boolean(profile.cover_letter_url || profile.cover_letter),
  };
}
