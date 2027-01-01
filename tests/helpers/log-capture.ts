/**
 * The console as a log reader sees it, for the tests that keep personal data out of it. Used by
 * both runners (vitest and `bun test`), so it imports neither.
 */
import { inspect } from 'node:util';

export const LOG_LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const;

/** One console call as one string, objects written out: `String(obj)` would hide what it holds. */
export function logLine(args: unknown[]): string {
  return args
    .map((a) =>
      typeof a === 'string'
        ? a
        : inspect(a, { depth: 10, breakLength: Infinity, maxStringLength: Infinity })
    )
    .join(' ');
}

/** The secrets that reached a line. */
export function leaks(lines: string[], secrets: string[]): string[] {
  const out = lines.join('\n');
  return secrets.filter((secret) => out.includes(secret));
}
