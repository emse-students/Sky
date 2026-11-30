import { describe, it, expect } from 'vitest';
import { isValidName, MAX_NAME_LENGTH, readJsonObject } from './request-body.js';

const req = (body: string) => new Request('http://x/', { method: 'POST', body });

describe('readJsonObject', () => {
  it('returns an object body', async () => {
    expect(await readJsonObject(req('{"a":1}'))).toEqual({ a: 1 });
  });
  it('returns null for malformed JSON and non-objects', async () => {
    expect(await readJsonObject(req('{oops'))).toBeNull();
    expect(await readJsonObject(req('[1]'))).toBeNull();
    expect(await readJsonObject(req('null'))).toBeNull();
  });
});

describe('isValidName', () => {
  it('accepts a normal name and rejects blank, long and non-string values', () => {
    expect(isValidName('Ada')).toBe(true);
    expect(isValidName('   ')).toBe(false);
    expect(isValidName('x'.repeat(MAX_NAME_LENGTH + 1))).toBe(false);
    expect(isValidName(42)).toBe(false);
    expect(isValidName({ toString: () => 'x' })).toBe(false);
  });
});
