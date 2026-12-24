import { describe, expect, it } from 'vitest';
import { checkFirstScreenSize, checkStartupSize, firstScreenLinks, startupFiles, type Bundle } from '../../scripts/startupSize';

const chunk = (code: string, imports: string[] = [], isEntry = false) => ({ type: 'chunk' as const, code, imports, isEntry });
/** Text that gzip can't shrink much. */
const noise = (length: number) => {
  let seed = 1;
  return Array.from({ length }, () => String.fromCharCode(35 + ((seed = (seed * 48271) % 2147483647) % 57))).join('');
};
const bundle = (): Bundle => ({
  'index.html': { type: 'asset', source: '<link rel="stylesheet" crossorigin href="/base/assets/index-1.css">' },
  'assets/index-1.css': { type: 'asset', source: new TextEncoder().encode('.a{}') },
  'assets/index-1.js': chunk('entry', ['assets/vendor-1.js'], true),
  'assets/vendor-1.js': chunk('vendor', ['assets/shared-1.js', 'assets/index-1.js']),
  'assets/shared-1.js': chunk('shared'),
  'assets/later-1.js': chunk(noise(50_000)),
  'assets/later-1.css': { type: 'asset', source: noise(50_000) },
});

it('counts the page, its styles and every statically imported script once, but nothing loaded later', () => {
  expect(startupFiles(bundle()).map((f) => f.file).sort()).toEqual([
    'assets/index-1.css',
    'assets/index-1.js',
    'assets/shared-1.js',
    'assets/vendor-1.js',
    'index.html',
  ]);
});

it('passes under the limit and fails above it, naming the files', () => {
  expect(checkStartupSize(bundle(), 1)).toContain('limit 1 kB');
  const big = bundle();
  big['assets/shared-1.js'] = chunk(noise(20_000));
  expect(() => checkStartupSize(big, 1)).toThrow(/over the 1 kB limit:[\s\S]*assets\/shared-1\.js/);
});

it('fails when the build has no entry script, instead of passing without checking anything', () => {
  expect(() => checkStartupSize({ 'index.html': { type: 'asset', source: '' } }, 100)).toThrow('no entry script');
});

describe('the first screen', () => {
  const css = (...files: string[]) => ({ importedCss: new Set(files) });
  const withScreens = (): Bundle => ({
    ...bundle(),
    'assets/Form-1.js': { ...chunk('form', ['assets/index-1.js', 'assets/parts-1.js']), moduleIds: ['C:\\app\\src\\Form.tsx'], viteMetadata: css('assets/Form-1.css') },
    'assets/Form-1.css': { type: 'asset', source: '.f{}' },
    'assets/parts-1.js': chunk('parts'),
    'assets/Map-1.js': { ...chunk('map', ['assets/parts-1.js']), moduleIds: ['/app/src/Map.tsx'], viteMetadata: css('assets/Map-1.css') },
    'assets/Map-1.css': { type: 'asset', source: '.m{}' },
  });
  const SCREEN = ['src/Form.tsx', 'src/Map.tsx'];

  it('links what screens add to the startup files, each once', () => {
    const links = firstScreenLinks(withScreens(), '/base/', SCREEN).map((l) => l.attrs!);
    expect(links).toEqual([
      { rel: 'modulepreload', crossorigin: '', href: '/base/assets/Form-1.js' },
      { rel: 'modulepreload', crossorigin: '', href: '/base/assets/parts-1.js' },
      { rel: 'preload', as: 'style', crossorigin: '', href: '/base/assets/Form-1.css' },
      { rel: 'modulepreload', crossorigin: '', href: '/base/assets/Map-1.js' },
      { rel: 'preload', as: 'style', crossorigin: '', href: '/base/assets/Map-1.css' },
    ]);
  });

  it('has its own limit, and fails when a screen is no longer in the build', () => {
    const b = withScreens();
    expect(checkFirstScreenSize(b, 1, SCREEN)).toContain('First screen');
    b['assets/parts-1.js'] = chunk(noise(20_000));
    expect(checkStartupSize(b, 1)).toContain('limit 1 kB');
    expect(() => checkFirstScreenSize(b, 1, SCREEN)).toThrow(/parts-1\.js/);
    expect(() => firstScreenLinks(b, '/', ['src/Gone.tsx'])).toThrow('src/Gone.tsx');
  });
});
