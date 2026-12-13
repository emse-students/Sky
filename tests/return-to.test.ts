/**
 * The return path of the step-up sign-in: a valid local path is restored, anything that could make
 * the callback an open redirect falls back to `/`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  RETURN_TO_COOKIE,
  isSafeLocalPath,
  loginUrlReturningTo,
  safeReturnTo,
} from '../src/lib/return-to';
import { refusedFrom, stepUpResponse } from '../src/lib/server/handoff/step-up';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

const OPEN_REDIRECTS = [
  '//evil.example',
  '//evil.example/tree',
  'https://evil.example/',
  'http://evil.example',
  'javascript:alert(1)',
  '/\\evil.example',
  '\\\\evil.example',
  'tree',
  '/tree\nSet-Cookie: x=1',
  '/tree\u0000',
  '/auth',
  '/auth?x=1',
  '/auth/login',
  '/\t/evil',
  '/auth/handoff',
  '',
];

describe('safeReturnTo', () => {
  it('restores a valid path, query included', () => {
    expect(safeReturnTo('/tree')).toBe('/tree');
    expect(safeReturnTo('/tree?id=p42')).toBe('/tree?id=p42');
    expect(safeReturnTo('/admin/people')).toBe('/admin/people');
  });

  it('refuses an open redirect and falls back to /', () => {
    for (const bad of OPEN_REDIRECTS) expect(safeReturnTo(bad), bad).toBe('/');
    expect(safeReturnTo(null)).toBe('/');
    expect(safeReturnTo(undefined)).toBe('/');
  });

  it('accepts the root', () => {
    expect(isSafeLocalPath('/')).toBe(true);
  });

  it('keeps encoded and odd variants that stay on this origin as inert paths', () => {
    // Percent-encoding is NOT decoded by a redirect Location, so these stay on this origin.
    expect(safeReturnTo('/..//evil')).toBe('/..//evil');
    expect(safeReturnTo('/%2F%2Fevil')).toBe('/%2F%2Fevil');
  });

  it('refuses a fullwidth slash lookalike as a first character', () => {
    // U+FF0F FULLWIDTH SOLIDUS is not a slash to the validator, so it cannot open a path.
    expect(safeReturnTo('／evil.example')).toBe('/');
    expect(safeReturnTo('/／evil.example')).toBe('/／evil.example');
  });
});

describe('loginUrlReturningTo', () => {
  it('encodes a valid destination and adds nothing for the root or a refused one', () => {
    expect(loginUrlReturningTo('/auth/login', '/tree?id=p42')).toBe(
      '/auth/login?returnTo=%2Ftree%3Fid%3Dp42'
    );
    expect(loginUrlReturningTo('/auth/login', '/')).toBe('/auth/login');
    expect(loginUrlReturningTo('/auth/login', '//evil.example')).toBe('/auth/login');
  });

  it('names the cookie the callback reads', () => {
    expect(RETURN_TO_COOKIE).toBe('__login_return_to');
  });
});

describe('the server refusal carries where the user was', () => {
  const post = (referer?: string, extra: Record<string, string> = {}) =>
    new Request('https://sky.example/tree?/delete', {
      method: 'POST',
      headers: { ...(referer ? { referer } : {}), ...extra },
    });

  it('refusedFrom keeps a same-origin referer path and drops a foreign one', () => {
    expect(refusedFrom(post('https://sky.example/tree?id=p42'))).toBe('/tree?id=p42');
    expect(refusedFrom(post('https://evil.example/tree'))).toBeNull();
    expect(refusedFrom(post('not a url'))).toBeNull();
    expect(refusedFrom(post())).toBeNull();
  });

  it('a plain form gets a 303 to the sign-in returning to its page', () => {
    const res = stepUpResponse(
      post('https://sky.example/tree?id=p42', { accept: 'text/html,application/xhtml+xml' })
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/login?returnTo=%2Ftree%3Fid%3Dp42');
  });

  it('an enhanced action gets the same location in its redirect ActionResult', async () => {
    const res = stepUpResponse(
      post('https://sky.example/account', { 'x-sveltekit-action': 'true' })
    );
    expect(await res.json()).toEqual({
      type: 'redirect',
      status: 303,
      location: '/auth/login?returnTo=%2Faccount',
    });
  });

  it('a sign-in page as referer cannot become a loop: no returnTo is carried', () => {
    const res = stepUpResponse(post('https://sky.example/auth/handoff', { accept: 'text/html' }));
    expect(res.headers.get('location')).toBe('/auth/login');
  });
});
