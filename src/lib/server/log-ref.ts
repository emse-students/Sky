/**
 * How a log line may name someone. No log carries a full subject, a name, an email, a promo or a
 * formation: a short prefix is enough to follow one account across the lines of a sign-in.
 */

/** An opaque subject or id. A fiche claimed or imported is keyed `prenom.nom` instead. */
const OPAQUE_ID = /^[0-9a-f-]{16,}$/i;

/** The longest error message a line carries. */
const MESSAGE_MAX_LENGTH = 200;

/**
 * A MiConnect subject as a log line may show it: its first 8 characters, and `named` when it is not
 * opaque (an email-style or name-style subject is never printed).
 */
export function subRef(sub: string): string {
  return OPAQUE_ID.test(sub) ? sub.slice(0, 8) : 'named';
}

/** A fiche id as a log line may show it: the same rule, since an id may be built from a name. */
export function ficheRef(id: string): string {
  return subRef(id);
}

/** What failed, without the message or the object: both may quote a response body or a URL. */
export function errorLabel(e: unknown): string {
  if (!(e instanceof Error)) {
    return typeof e;
  }
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? `${e.name} code=${code}` : e.name;
}

/**
 * {@link errorLabel} plus the message, for a branch that catches anything and needs it to find the
 * bug. `secrets` (the subject or fiche id of the request), URLs, emails and opaque ids are replaced.
 * A `SyntaxError` keeps no message: a parser quotes the text it refused.
 */
export function errorDetail(e: unknown, ...secrets: Array<string | null | undefined>): string {
  if (!(e instanceof Error) || e instanceof SyntaxError) {
    return errorLabel(e);
  }
  let message = e.message;
  for (const secret of secrets) {
    if (secret) {
      message = message.replaceAll(secret, '<id>');
    }
  }
  message = message
    .replace(/https?:\/\/[^\s'"]+/gi, '<url>')
    .replace(/[^\s'"<>/]+@[^\s'"<>/]+/g, '<email>')
    .replace(/[0-9a-f-]{16,}/gi, '<id>');
  return `${errorLabel(e)} message=${message.slice(0, MESSAGE_MAX_LENGTH)}`;
}
