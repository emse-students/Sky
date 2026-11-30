import { describe, it, expect } from 'vitest';
import {
  escapeXml,
  initialsFromId,
  placeholderSvg,
  servableImageType,
} from './avatar-placeholder.js';

describe('avatar placeholder helpers', () => {
  it('escapes XML metacharacters', () => {
    expect(escapeXml(`<a href="x">&'`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&apos;');
  });

  it('only accepts raster image types, ignoring parameters and case', () => {
    expect(servableImageType('image/JPEG; charset=binary')).toBe('image/jpeg');
    expect(servableImageType('image/svg+xml')).toBeNull();
    expect(servableImageType('text/html')).toBeNull();
    expect(servableImageType(null)).toBeNull();
  });

  it('derives at most two initials from a prenom.nom id', () => {
    expect(initialsFromId('ada.lovelace.2020')).toBe('AL');
  });

  it('never lets initials break out of the text element', () => {
    expect(placeholderSvg('</text><script>')).not.toContain('<script>');
  });
});
