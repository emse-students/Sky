/**
 * Pure helpers of the avatar proxy (`/api/avatar/[id]`), kept out of the route file so they can be
 * tested and so the route exports nothing but its handler.
 */

/** Image types the proxy forwards from the photo service; anything else falls back to initials. */
// MiGallery answers `image/webp` for every avatar (its avatar route), so a missing type is NOT
// defaulted to jpeg any more: it is treated as not an image. `image/jpg` and avif are tolerated.
const SERVABLE_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
]);

/**
 * Drops what XML 1.0 forbids (control characters except tab/LF/CR, lone surrogates, U+FFFE and
 * U+FFFF): one such character makes a browser refuse the whole SVG.
 */
function stripIllegalXml(value: string): string {
  let out = '';
  // Iterating by code point: a well-formed pair arrives whole, a lone surrogate alone.
  for (const ch of value) {
    const code = ch.codePointAt(0) as number;
    const lone = code >= 0xd800 && code <= 0xdfff;
    const control = code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
    if (!lone && !control && code !== 0xfffe && code !== 0xffff) {
      out += ch;
    }
  }
  return out;
}

/**
 * Escapes the five XML-significant characters. The route is public and the initials fallback is
 * derived from the URL when no record exists, so the text is attacker-controlled and is served as
 * `image/svg+xml` on the site's own origin.
 */
export function escapeXml(value: string): string {
  return stripIllegalXml(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Returns the bare media type when it is a raster image the proxy may forward, else `null`.
 * An SVG (or HTML) answer from upstream must never be re-served from this origin as-is: it can
 * carry script.
 */
export function servableImageType(contentType: string | null): string | null {
  const bare = (contentType ?? '').split(';')[0].trim().toLowerCase();
  return SERVABLE_IMAGE_TYPES.has(bare) ? bare : null;
}

/** Initials guessed from a `prenom.nom` id when the record is unknown: at most two letters. */
export function initialsFromId(id: string): string {
  return id
    .split('.')
    .slice(0, 2)
    .map((part) => [...part][0]?.toUpperCase() ?? '')
    .join('');
}

/** The placeholder SVG shown for a person without a photo; `initials` is escaped here. */
export function placeholderSvg(initials: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200">
				<defs>
					<linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%">
						<stop offset="0%" style="stop-color:#667eea;stop-opacity:1" />
						<stop offset="100%" style="stop-color:#764ba2;stop-opacity:1" />
					</linearGradient>
				</defs>
				<rect width="200" height="200" fill="url(#grad)"/>
				<text x="100" y="120" font-family="Arial, sans-serif" font-size="80" fill="white" text-anchor="middle" font-weight="bold">${escapeXml(initials)}</text>
			</svg>`;
}
