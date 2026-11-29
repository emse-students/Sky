/**
 * The content security policy, read by `vite.config.ts` (SvelteKit's `csp` option, which adds a
 * hash for each inline script it writes) and by the tests.
 *
 * TWO STAGES. `directives` is ENFORCED now. `reportOnly` is OBSERVED for one release: nothing in
 * it blocks anything, and every violation a browser sees is posted to `CSP_REPORT_PATH` and logged
 * (`noteCspReport`). Once the log of a release is quiet, its entries move to `directives`.
 */

import { canariOrigin } from './src/lib/server/canari-url.ts';

/** Where a browser posts what the report-only policy would have blocked. */
export const CSP_REPORT_PATH = '/api/csp-report';

export const CSP = {
  mode: 'auto',
  directives: {
    // No other site may display this one in a frame (the modern form of X-Frame-Options).
    'frame-ancestors': ['self'],
  },
  reportOnly: {
    'default-src': ['self'],
    'script-src': ['self'],
    // Svelte writes `style` attributes (transitions, computed positions): inline styles stay.
    'style-src': ['self', 'unsafe-inline'],
    // `data:` and `blob:` are the cropped avatar previews; the generated-initials avatar is
    // fetched from ui-avatars.com; the club logos of a Canari profile come from the Canari media
    // route (`/api/media/public/...`), so Canari's own origin - the one the profile proxy calls,
    // read from the same `CANARI_API_URL` - is allowed too. Nothing else is loaded cross-origin:
    // fonts are bundled, `connect-src` is only this site's API, and avatars go through `/api/avatar`.
    'img-src': ['self', 'data:', 'blob:', 'https://ui-avatars.com', canariOrigin()],
    'font-src': ['self', 'data:'],
    'connect-src': ['self'],
    'object-src': ['none'],
    'base-uri': ['self'],
    'form-action': ['self'],
    'report-uri': [CSP_REPORT_PATH],
  },
} as const;
