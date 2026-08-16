import { NextResponse } from "next/server";
import { Profile } from "./types";

export function badRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

const MAX_STR = { name: 120, email: 200, title: 160, location: 120, bio: 2000, avatar: 2000, phone: 40 };

/**
 * Validation results are returned as { error, value } rather than a discriminated
 * union — this repo builds with strict:false (tsconfig.json), and TS control-flow
 * narrowing of `{ ok: true } | { ok: false }` unions is unreliable without
 * strictNullChecks. A flat nullable shape sidesteps that entirely.
 */
export interface ValidationResult<T> { error: string | null; value: T | null }

/** Validates a profile POST body. Returns a cleaned Profile or an error message. */
export function validateProfile(body: any): ValidationResult<Profile> {
  if (!body || typeof body !== "object") return { error: "Invalid profile payload.", value: null };
  const { name, email, title, location, bio, avatar, fcmToken, phone } = body;
  const fields: [string, any, number][] = [
    ["name", name, MAX_STR.name], ["email", email, MAX_STR.email],
    ["title", title, MAX_STR.title], ["location", location, MAX_STR.location],
    ["bio", bio, MAX_STR.bio], ["phone", phone, MAX_STR.phone],
  ];
  for (const [key, val, max] of fields) {
    if (val !== undefined && val !== null && typeof val !== "string") {
      return { error: `Field "${key}" must be a string.`, value: null };
    }
    if (typeof val === "string" && val.length > max) {
      return { error: `Field "${key}" is too long (max ${max} characters).`, value: null };
    }
  }
  if (email && typeof email === "string" && email.length > 0 && !/^\S+@\S+\.\S+$/.test(email)) {
    return { error: "Invalid email address.", value: null };
  }
  if (avatar !== undefined && avatar !== null) {
    if (typeof avatar !== "string" || avatar.length > MAX_STR.avatar) {
      return { error: "Invalid avatar value.", value: null };
    }
  }
  return {
    error: null,
    value: {
      name: name ?? "", email: email ?? "", title: title ?? "",
      location: location ?? "", bio: bio ?? "",
      ...(phone ? { phone } : {}),
      ...(avatar ? { avatar } : {}),
      ...(fcmToken ? { fcmToken } : {}),
    },
  };
}

const MAX_QUESTION_LEN = 2000;

export function validateChatQuestion(body: any): ValidationResult<string> {
  const question = body?.question;
  if (typeof question !== "string" || !question.trim()) return { error: "No question provided.", value: null };
  if (question.length > MAX_QUESTION_LEN) {
    return { error: `Question is too long (max ${MAX_QUESTION_LEN} characters).`, value: null };
  }
  return { error: null, value: question.trim() };
}

const VALID_TEMPLATES = ["ATS", "Modern", "Professional", "Minimal"];

export function validateTemplate(template: any): string {
  return typeof template === "string" && VALID_TEMPLATES.includes(template) ? template : "ATS";
}
