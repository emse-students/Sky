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

  it('accepts avif and image/jpg', () => {
    expect(servableImageType('image/avif')).toBe('image/avif');
    expect(servableImageType('image/jpg')).toBe('image/jpg');
  });

  it('strips illegal XML characters and lone surrogates but keeps an emoji', () => {
    const emoji = String.fromCodePoint(0x1f600);
    expect(escapeXml('a' + String.fromCharCode(1) + 'b' + String.fromCharCode(0xd800) + 'c')).toBe(
      'abc'
    );
    expect(escapeXml(emoji)).toBe(emoji);
  });

  it('takes a whole code point as initial', () => {
    const emoji = String.fromCodePoint(0x1f600);
    expect(initialsFromId(emoji + 'x.y')).toBe(emoji + 'Y');
  });

  it('derives at most two initials from a prenom.nom id', () => {
    expect(initialsFromId('ada.lovelace.2020')).toBe('AL');
  });

  it('never lets initials break out of the text element', () => {
    expect(placeholderSvg('</text><script>')).not.toContain('<script>');
  });
});
