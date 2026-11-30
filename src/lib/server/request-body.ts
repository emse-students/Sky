import { m } from '#lib/paraglide/messages.js';

/** Longest first or last name accepted from a client (real names fit well under this). */
export const MAX_NAME_LENGTH = 100;

/**
 * Reads a JSON request body that must be an object. Returns `null` for malformed JSON or any other
 * shape (array, string, null), so a route answers 400 instead of an unhandled 500.
 */
export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed JSON: the caller answers 400.
  }
  return null;
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;

/**
 * The 400 answer for a first or last name a client sent, or `null` when it is acceptable: a
 * string, non-blank once trimmed, at most {@link MAX_NAME_LENGTH} characters and free of control
 * characters. Callers store the TRIMMED value, so the bound applies to what is stored.
 */
export function nameError(
  value: unknown,
  required = m.api_target_or_new_required()
): Response | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return Response.json({ error: required }, { status: 400 });
  }
  if (value.trim().length > MAX_NAME_LENGTH) {
    return Response.json({ error: m.api_name_too_long({ max: MAX_NAME_LENGTH }) }, { status: 400 });
  }
  if (CONTROL_CHARS.test(value)) {
    return Response.json({ error: m.api_invalid_body() }, { status: 400 });
  }
  return null;
}

/** True for a plain JSON object (not null, not an array). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
