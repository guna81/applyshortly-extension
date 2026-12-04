// One profile projection for custom planning, panel chat and answer drafting.
// Resume bytes and storage locations never go to the model.

import type { ExtensionProfile } from "./types.js";

export function candidateContext(profile: Partial<ExtensionProfile> & Record<string, unknown>) {
  return {
    full_name: profile.full_name,
    email: profile.email,
    phone: profile.phone,
    location: profile.location,
    gender: profile["gender"],
    date_of_birth: profile["date_of_birth"],
    links: profile.links,
    summary: profile.summary,
    ...(profile.cover_letter ? { cover_letter: profile.cover_letter } : {}),
    skills: profile.skills,
    experience: profile.experience,
    education: profile.education,
    ...(Array.isArray(profile.languages) && profile.languages.length > 0 ? { languages: profile.languages } : {}),
    total_experience_years: profile.total_experience_years,
    preferences: profile.preferences,
    answers: profile.answers,
    has_resume_file: Boolean(profile.resume_url),
    has_cover_letter_file: Boolean(profile.cover_letter_url || profile.cover_letter),
  };
}
