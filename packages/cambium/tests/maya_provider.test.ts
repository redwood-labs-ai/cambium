import { afterEach, describe, expect, it } from 'vitest';
import { resolveMayaBaseUrl } from '../app/providers/maya';

const saved = process.env.CAMBIUM_MAYA_BASEURL;
afterEach(() => {
  if (saved === undefined) delete process.env.CAMBIUM_MAYA_BASEURL;
  else process.env.CAMBIUM_MAYA_BASEURL = saved;
});

describe('maya app provider baseUrl (#361, #362 review)', () => {
  it('strips a trailing /v1 — the factory appends the path itself, a /v1-suffixed secret would double it', () => {
    process.env.CAMBIUM_MAYA_BASEURL = 'http://127.0.0.1:8085/v1';
    expect(resolveMayaBaseUrl()).toBe('http://127.0.0.1:8085');
  });

  it('trims trailing slashes before matching the /v1 suffix', () => {
    process.env.CAMBIUM_MAYA_BASEURL = 'http://127.0.0.1:8085/v1/';
    expect(resolveMayaBaseUrl()).toBe('http://127.0.0.1:8085');
  });

  it('leaves a bare host root (and real path components) alone', () => {
    process.env.CAMBIUM_MAYA_BASEURL = 'http://127.0.0.1:8085';
    expect(resolveMayaBaseUrl()).toBe('http://127.0.0.1:8085');
    process.env.CAMBIUM_MAYA_BASEURL = 'http://127.0.0.1:8085/llm-proxy';
    expect(resolveMayaBaseUrl()).toBe('http://127.0.0.1:8085/llm-proxy');
  });

  it('throws a pointed error when unset', () => {
    delete process.env.CAMBIUM_MAYA_BASEURL;
    expect(() => resolveMayaBaseUrl()).toThrow(/CAMBIUM_MAYA_BASEURL is not set/);
  });
});
