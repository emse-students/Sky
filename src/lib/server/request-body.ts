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

/** True when the string holds a C0 or C1 control character (or DEL). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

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
  if (hasControlChar(value)) {
    return Response.json({ error: m.api_invalid_body() }, { status: 400 });
  }
  return null;
}

/** True for a plain JSON object (not null, not an array). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
