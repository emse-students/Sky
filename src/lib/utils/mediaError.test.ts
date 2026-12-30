import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Svelte 5 server-renders `onerror` / `onload` on a media element as `onerror="this.__e=event"`,
 * an inline event-handler attribute our CSP (`script-src-attr`) reports. Such handlers go through
 * `onMediaError` (an attachment, browser only). This fails the day a `.svelte` file puts one back.
 */
const ROOT = path.resolve(__dirname, '../..');

function svelteFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'paraglide' ? [] : svelteFiles(full);
    return entry.name.endsWith('.svelte') ? [full] : [];
  });
}

describe('no inline event-handler attribute reaches the server HTML', () => {
  it('uses no onerror / onload prop on an element in any .svelte file', () => {
    const offenders: string[] = [];
    for (const file of svelteFiles(ROOT)) {
      const source = fs.readFileSync(file, 'utf-8');
      // Raw HTML built on purpose with the handlers stripped (BioMarkdown) only MENTIONS them.
      for (const match of source.matchAll(
        /<(img|iframe|video|audio|source|link|script)\b[^>]*?\son(error|load)=\{/gs
      )) {
        offenders.push(`${path.relative(ROOT, file)}: <${match[1]} on${match[2]}>`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
