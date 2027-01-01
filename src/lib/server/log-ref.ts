/**
 * How a log line may name someone. No log carries a full subject, a name, an email, a promo or a
 * formation: a short prefix is enough to follow one account across the lines of a sign-in.
 */

/** A fiche id that is an opaque subject. A fiche claimed or imported is keyed `prenom.nom`. */
const OPAQUE_ID = /^[0-9a-f-]{16,}$/i;

/** A MiConnect subject as a log line may show it: its first 8 characters. */
export function subRef(sub: string): string {
  return sub.slice(0, 8);
}

/** A fiche id as a log line may show it: an id built from a person's name is never printed. */
export function ficheRef(id: string): string {
  return OPAQUE_ID.test(id) ? subRef(id) : 'named';
}

/** What failed, without the message or the object: both may quote a response body or a URL. */
export function errorLabel(e: unknown): string {
  if (!(e instanceof Error)) {
    return typeof e;
  }
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? `${e.name} code=${code}` : e.name;
}
