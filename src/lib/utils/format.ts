/**
 * Utility functions for formatting and displaying data
 */

import type { Person } from '#lib/types/graph.js';

/**
 * Generate full name from first_name and last_name
 * Format: "LAST_NAME First_name"
 */
export function getPersonName(person: Person): string {
  const nom = (person.nom ?? '').trim();
  const prenom = (person.prenom ?? '').trim();
  if (nom && prenom) {
    return `${nom.toUpperCase()} ${prenom}`;
  }
  // Never a raw id on screen: show whatever we have, else a neutral label.
  return nom.toUpperCase() || prenom || 'Sans nom';
}

/**
 * Short EMSE promotion label: "E" followed by the year. Promotions from 2000 on
 * keep the full year ("E2023"); earlier ones use the two-digit form ("E99").
 * A missing promo yields "E?".
 */
export function formatPromoShort(level: number | null | undefined): string {
  if (level === null || level === undefined) {
    return 'E?';
  }
  if (level >= 2000) {
    return `E${level}`;
  }
  return `E${String(level % 100).padStart(2, '0')}`;
}

/**
 * Generate initials from person's name
 */
export function getPersonInitials(person: Person): string {
  if (!person.nom || !person.prenom) {
    return '?';
  }
  return `${person.prenom.charAt(0)}${person.nom.charAt(0)}`.toUpperCase();
}

/**
 * Normalize a last/first name for tolerant comparison: lowercase, accent-free,
 * hyphens/underscores turned into spaces, whitespace collapsed.
 *
 * Used to link an Authentik identity to an existing `people` record via the
 * quasi-unique key (last name, first name, promotion) despite case/accent
 * variations between the SSO and the database.
 */
export function normalizeName(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[-_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Stable 32-bit hash of a string (FNV-1a), for deterministic scatter placement. */
export function hashString(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Levenshtein edit distance between two strings: the minimum number of
 * single-character insertions, deletions or substitutions to turn `a` into `b`.
 * Iterative two-row implementation (O(a*b) time, O(min) space).
 *
 * This one is for IDENTITY, not for search: `nameDistance` and the duplicate
 * scan in `src/lib/server/database.ts` are the callers. It stays strict on
 * purpose - a transposition costs two edits here - because merging two people
 * who are not the same person is destructive and cannot be undone, whereas a
 * search row that should not be in the list costs a glance. Search uses
 * `editDistance` below; see the ecosystem search contract (canari,
 * `docs/wiki/search-contract.md`).
 */
export function levenshtein(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (a.length === 0) {
    return b.length;
  }
  if (b.length === 0) {
    return a.length;
  }

  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let curr = Array.from({ length: b.length + 1 }, () => 0);

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        curr[j - 1] + 1, // insertion
        prev[j] + 1, // suppression
        prev[j - 1] + cost // substitution
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

/**
 * `levenshtein(a, b)` when it is <= `max`, else any number > `max`. Same answer as the full
 * distance wherever the caller only asks "is it within `max`", at a fraction of the cost: only the
 * diagonal band of width `2 * max + 1` is computed, and the scan stops as soon as a whole row
 * exceeds `max` (the distance never decreases along a path). The duplicate scan compares millions
 * of pairs that are nowhere near each other, which is exactly the case that ends after a few rows.
 */
export function levenshteinWithin(a: string, b: string, max: number): number {
  if (a === b) {
    return 0;
  }
  const over = max + 1;
  if (Math.abs(a.length - b.length) > max) {
    return over;
  }
  // Two rows, reused across calls (this is the inner loop of a pairwise scan: allocating here
  // was most of its cost). The function never yields, so the rows are never shared.
  if (rowA.length < b.length + 1) {
    rowA = new Int32Array(b.length + 1);
    rowB = new Int32Array(b.length + 1);
  }
  let prev = rowA;
  let curr = rowB;
  for (let j = 0; j <= b.length; j++) {
    prev[j] = j < over ? j : over;
  }
  for (let i = 1; i <= a.length; i++) {
    curr.fill(over, 0, b.length + 1);
    const from = Math.max(1, i - max);
    const to = Math.min(b.length, i + max);
    if (from === 1) {
      curr[0] = i < over ? i : over;
    }
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = from; j <= to; j++) {
      let v = prev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      if (curr[j - 1] + 1 < v) {
        v = curr[j - 1] + 1;
      }
      if (prev[j] + 1 < v) {
        v = prev[j] + 1;
      }
      if (v > over) {
        v = over;
      }
      curr[j] = v;
      if (v < rowMin) {
        rowMin = v;
      }
    }
    if (rowMin > max) {
      return over;
    }
    const t = prev;
    prev = curr;
    curr = t;
  }
  return prev[b.length];
}

let rowA = new Int32Array(64);
let rowB = new Int32Array(64);

/**
 * Optimal string alignment distance: Levenshtein with the swap of two ADJACENT
 * characters charged as one edit rather than two.
 *
 * That single difference is what makes "jaen" find "jean", and a transposition
 * is the commonest typo there is. Measured against a real roster it is free:
 * the same recall as spending a tolerance of 2, for a twentieth of the wrong
 * names offered. Used by `personMatchScore` only.
 */
export function editDistance(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (a.length === 0) {
    return b.length;
  }
  if (b.length === 0) {
    return a.length;
  }

  // Three rows, because a transposition looks two rows and two columns back.
  let two = Array.from({ length: b.length + 1 }, () => 0);
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let curr = Array.from({ length: b.length + 1 }, () => 0);

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        curr[j - 1] + 1, // insertion
        prev[j] + 1, // suppression
        prev[j - 1] + cost // substitution
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, two[j - 2] + 1); // adjacent transposition
      }
      curr[j] = best;
    }
    [two, prev, curr] = [prev, curr, two];
  }
  return prev[b.length];
}

/**
 * How many edits a token may be wrong by, taken from the SHORTER of the two
 * tokens compared.
 *
 * The ecosystem's ladder, measured rather than chosen (canari,
 * `docs/wiki/search-contract.md`): a single wrong keystroke is one edit by
 * construction, so a tolerance of 2 below eight characters recovers nothing a
 * tolerance of 1 does not - it only puts a wrong person in the list, on roughly
 * half of all queries. Three characters carry no information at all, so they
 * tolerate none; a three-letter query is almost always a prefix, and prefixes
 * are matched by the substring branch before this one is reached.
 */
export function tokenTolerance(shorter: number): number {
  if (shorter <= 3) {
    return 0;
  }
  return shorter <= 7 ? 1 : 2;
}

/**
 * Fuzzy distance between two identities (last + first name), tolerant to typos
 * AND to last/first-name inversion. Both identities are normalized (lowercase,
 * accent-free) and their tokens sorted, so "Jean Dupont" and "Dupont Jean" yield
 * a zero distance. Lower means more similar; 0 = identical (up to accents/case).
 */
export function nameDistance(
  lastA: string | null | undefined,
  firstA: string | null | undefined,
  lastB: string | null | undefined,
  firstB: string | null | undefined
): number {
  return levenshtein(nameKey(lastA, firstA), nameKey(lastB, firstB));
}

/**
 * The order-independent identity string `nameDistance` compares: normalized tokens, sorted. A scan
 * over many pairs computes it ONCE per person and compares the keys, instead of once per pair.
 */
export function nameKey(last: string | null | undefined, first: string | null | undefined): string {
  return [normalizeName(last), normalizeName(first)]
    .filter((t) => t.length > 0)
    .sort()
    .join(' ');
}

/**
 * Maximum edit distance still tolerated to treat two identities as the same
 * person despite a typo (e.g. "Dupont"/"Dupond"; a missing accent is already
 * neutralized by normalization). Deliberately small so distinct homonyms are not
 * merged together.
 */
export const NAME_MATCH_MAX_DISTANCE = 2;

/**
 * Tolerant person-search ranking used across Sky (nav search, self-service
 * relink, admin). Matches a free-text query against a person on:
 *   - a normalized substring of "nom prenom" (and the reversed order, so word
 *     inversion still hits),
 *   - the promotion year,
 *   - a per-token edit-distance fallback, on the ecosystem's tolerance ladder
 *     (`tokenTolerance` + `editDistance`, so a transposition costs one edit).
 * Returns a rank score where LOWER is a better match, or null when it does not
 * match at all. An empty query returns 0 (matches everything, neutral rank).
 */
export function personMatchScore(
  nom: string | null | undefined,
  prenom: string | null | undefined,
  level: number | null | undefined,
  query: string
): number | null {
  const q = normalizeName(query);
  if (!q) {
    return 0;
  }
  const name = normalizeName(`${nom ?? ''} ${prenom ?? ''}`);
  const nameReversed = normalizeName(`${prenom ?? ''} ${nom ?? ''}`);

  const idx = name.indexOf(q);
  if (idx >= 0) {
    return idx; // earlier substring position ranks higher
  }
  if (nameReversed.includes(q)) {
    return 2;
  }
  const lvl = level !== null && level !== undefined ? String(level) : '';
  if (lvl && lvl.includes(q)) {
    return 5;
  }

  // Token fuzzy: every query token must match some name token (substring or a
  // small edit distance), which tolerates typos and word inversion.
  const nameTokens = name.split(' ').filter((t) => t.length > 0);
  const queryTokens = q.split(' ').filter((t) => t.length > 0);
  let total = 0;
  for (const qt of queryTokens) {
    let best = Infinity;
    for (const nt of nameTokens) {
      if (nt.includes(qt)) {
        best = 0;
        break;
      }
      // Tolerance from the SHORTER token: a three-letter query must not buy
      // itself two edits against a nine-letter surname, which at that ratio
      // matches most of a roster and is the same as not filtering.
      const tolerance = tokenTolerance(Math.min(qt.length, nt.length));
      if (tolerance === 0) {
        continue;
      }
      const d = editDistance(qt, nt);
      if (d <= tolerance && d < best) {
        best = d;
      }
    }
    if (best === Infinity) {
      return null; // a query token matched nothing -> reject this person
    }
    total += 10 + best;
  }
  return total;
}

/**
 * Format a last name for display as "NOM" (uppercase, accents kept, whitespace
 * collapsed).
 */
export function formatLastName(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
}

/**
 * Format a first name for display as "Prenom": each part separated by a space or
 * hyphen gets an initial capital, the rest lowercased.
 */
export function formatFirstName(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(
      /(^|[\s-])([\p{L}])/gu,
      (_m: string, sep: string, ch: string) => sep + ch.toUpperCase()
    );
}
