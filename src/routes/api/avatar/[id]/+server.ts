import type { RequestHandler } from './$types';
import { getPersonById, getPersonAuthSub } from '#lib/server/database.js';
import { getPersonInitials } from '#lib/utils/format.js';
import { OUTBOUND_BUDGET_MS } from '#lib/server/outbound.js';
import { errorDetail, ficheRef } from '#lib/server/log-ref.js';
import {
  initialsFromId,
  placeholderSvg,
  servableImageType,
} from '#lib/server/avatar-placeholder.js';

// Environment variable - loaded by Bun or SvelteKit
const MIGALLERY_API_KEY = process.env.MIGALLERY_API_KEY;
const MIGALLERY_API_URL = process.env.MIGALLERY_API_URL || 'https://gallery.mitv.fr';

// A key that IS configured is the normal state and says nothing; only its absence is an event, and
// it is fatal to every face on the map, so it is an error and not a debug line.
if (!MIGALLERY_API_KEY) {
  console.error('[Avatar API] MIGALLERY_API_KEY is not set in environment variables');
}

export const GET: RequestHandler = async ({ params }) => {
  const { id } = params;

  if (!MIGALLERY_API_KEY) {
    console.error('[Avatar API] API key not configured');
    return new Response(null, { status: 500 });
  }

  try {
    // MiGallery via the Authentik sub (photo key) is the ONLY source of a real photo. A
    // per-person image column used to be read first and redirected to; the column was deleted with
    // the SSO migration and `getPersonById` has not selected it since, so the branch could only
    // ever test `undefined` - it is gone rather than resurrected, because reinstating it would mean
    // a second, unmanaged avatar origin alongside MiGallery. A placeholder record
    // (no linked account) has no MiGallery photo -> initials directly.
    const sub = getPersonAuthSub(id);

    // An upstream that cannot be reached is NOT an upstream saying "no photo", and the two may not
    // share a log level: one is this person having no picture, the other is MiGallery being down
    // or refusing OUR key. Both degrade to initials - a decoration never costs the caller an error
    // - but only the first is silent. `response` stays null for either, so the branch below reads
    // "we have no image to serve", whatever the reason.
    let response: Response | null = null;
    if (sub) {
      try {
        response = await fetch(`${MIGALLERY_API_URL}/api/users/${sub}/avatar`, {
          headers: { 'x-api-key': MIGALLERY_API_KEY },
          signal: AbortSignal.timeout(OUTBOUND_BUDGET_MS),
        });
      } catch (error) {
        console.error(
          `[Avatar API] MiGallery unreachable within ${OUTBOUND_BUDGET_MS}ms (${MIGALLERY_API_URL}):`,
          errorDetail(error, sub, id)
        );
      }
    }

    if (response && !response.ok && response.status !== 404) {
      // 401/403 here is OUR key being refused, and it would otherwise be indistinguishable from a
      // faceless account: every avatar in the tree would quietly turn into initials and nothing
      // would say why. Named loudly, with the destination, because the fix is a deployment one.
      console.error(
        `[Avatar API] MiGallery answered ${response.status} for a photo lookup - key refused or upstream broken`
      );
      response = null;
    }

    // Only a raster image is forwarded: a scriptable type (SVG, HTML) from upstream would run on
    // this origin, so it is treated like no photo - and said, because upstream should never send one.
    let imageType: string | null = null;
    if (response?.ok) {
      const declared = response.headers.get('content-type');
      imageType = servableImageType(declared);
      if (!imageType) {
        console.error(
          `[Avatar API] MiGallery answered ${declared ?? 'no content-type'} instead of an image - not forwarded`
        );
        // The body is never read: release the connection.
        await response.body?.cancel();
        response = null;
      }
    }

    if (!response || !response.ok || imageType === null) {
      // Not logged, at any level: a placeholder record and a linked account with no photo are the
      // ordinary state of most of the tree, and one line per faceless star is one line per star.
      // Get person from database for proper initials (every branch below assigns).
      let initials: string;
      try {
        const person = getPersonById(id);
        if (person) {
          initials = getPersonInitials(person);
        } else {
          // Fallback: extract from ID format (prenom.nom)
          initials = initialsFromId(id);
        }
      } catch (e) {
        console.warn(
          `[Avatar API] initials lookup failed for ${ficheRef(id)}, using the id: ${errorDetail(e, id)}`
        );
        initials = initialsFromId(id);
      }
      const svg = placeholderSvg(initials);
      return new Response(svg, {
        headers: {
          'Content-Type': 'image/svg+xml',
          'X-Content-Type-Options': 'nosniff',
          // Defence in depth: even opened directly, the SVG may run nothing and load nothing.
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          // Placeholder (no photo): do not cache, otherwise the real photo only
          // appears after expiry (a hard refresh would be required).
          'Cache-Control': 'no-store',
        },
      });
    }

    // Forward the image with appropriate headers
    const imageBuffer = await response.arrayBuffer();

    return new Response(imageBuffer, {
      headers: {
        'Content-Type': imageType,
        'X-Content-Type-Options': 'nosniff',
        // Short cache + revalidation: a new photo appears quickly without a hard
        // refresh, while avoiding a re-download on every view.
        'Cache-Control': 'public, max-age=600, stale-while-revalidate=60',
      },
    });
  } catch (error) {
    console.error(
      `[Avatar API] Error fetching avatar for ${ficheRef(id)}: ${errorDetail(error, id)}`
    );
    return new Response(null, { status: 500 });
  }
};
