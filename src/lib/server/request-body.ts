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

/** True when `value` is a string with content once trimmed and at most {@link MAX_NAME_LENGTH}. */
export function isValidName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_NAME_LENGTH;
}
