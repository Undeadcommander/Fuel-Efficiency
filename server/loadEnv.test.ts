import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ENV_KEYS = ['TOMTOM_QPS_LIMIT', 'PHOTON_BASE_URL', 'OSRM_BASE_URL'] as const;

describe('server/loadEnv', () => {
  const origCwd = process.cwd();
  const saved = new Map<string, string | undefined>();
  let dir: string | undefined;

  afterEach(() => {
    process.chdir(origCwd);
    for (const k of ENV_KEYS) {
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

  it('is imported first in server/index.ts so import-time env reads see .env', () => {
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    const firstImport = src.match(/^\s*import\s+.+;$/m)?.[0]?.trim();
    expect(firstImport).toBe("import './loadEnv';");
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
