import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ENV_KEYS = ['TOMTOM_QPS_LIMIT', 'PHOTON_BASE_URL', 'OSRM_BASE_URL'] as const;

/** Strips leading whitespace and JS/TS comments to return the first statement in a source file. */
function stripLeadingComments(src: string): string {
  let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i]!)) {
      i++;
    } else if (src.startsWith('//', i)) {
      const nl = src.indexOf('\n', i + 2);
      i = nl === -1 ? src.length : nl + 1;
    } else if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
    } else {
      break;
    }
  }
  return src.slice(i);
}

describe('server/loadEnv', () => {
  const origCwd = process.cwd();
  const saved = new Map<string, string | undefined>();
  let dir: string | undefined;

  afterEach(() => {
    process.chdir(origCwd);
    for (const k of ENV_KEYS) {
      if (!saved.has(k)) continue;
      const prev = saved.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    saved.clear();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
    vi.resetModules();
  });

  it('is the very first statement in server/index.ts so import-time env reads see .env', () => {
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    // Catches single-line, multiline, and semicolon-less imports placed ahead of ./loadEnv.
    expect(stripLeadingComments(src)).toMatch(/^import\s+['"]\.\/loadEnv['"]\s*(?:;|\r?\n|$)/);
  });

  it('loads TOMTOM_QPS_LIMIT, PHOTON_BASE_URL, and OSRM_BASE_URL from .env when imported', async () => {
    for (const k of ENV_KEYS) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
    dir = mkdtempSync(path.join(tmpdir(), 'tc-loadenv-'));
    writeFileSync(
      path.join(dir, '.env'),
      'TOMTOM_QPS_LIMIT=7\nPHOTON_BASE_URL=http://127.0.0.1:2322\nOSRM_BASE_URL=http://127.0.0.1:5000\n',
    );
    process.chdir(dir);
    vi.resetModules();
    await import('./loadEnv');
    expect(process.env.TOMTOM_QPS_LIMIT).toBe('7');
    expect(process.env.PHOTON_BASE_URL).toBe('http://127.0.0.1:2322');
    expect(process.env.OSRM_BASE_URL).toBe('http://127.0.0.1:5000');
  });

  it('does not throw when no .env file exists', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'tc-loadenv-empty-'));
    process.chdir(dir);
    vi.resetModules();
    await expect(import('./loadEnv')).resolves.toBeDefined();
  });
});
