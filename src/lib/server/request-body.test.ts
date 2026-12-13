import { describe, it, expect } from 'vitest';
import { MAX_NAME_LENGTH, nameError, readJsonObject } from './request-body.js';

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

describe('nameError', () => {
  it('accepts a normal name, also with surrounding blanks', () => {
    expect(nameError('Ada')).toBeNull();
    expect(nameError('  Ada  ')).toBeNull();
  });
  it('refuses blank, long (after trimming), control-character and non-string values', async () => {
    expect((nameError('   ') as Response).status).toBe(400);
    expect((nameError('x'.repeat(MAX_NAME_LENGTH + 1)) as Response).status).toBe(400);
    expect(nameError('x'.repeat(MAX_NAME_LENGTH) + '   ')).toBeNull();
    expect((nameError('a' + String.fromCharCode(7)) as Response).status).toBe(400);
    expect((nameError(42) as Response).status).toBe(400);
    expect((nameError({ toString: () => 'x' }) as Response).status).toBe(400);
  });
});
