/**
 * Fails the production build when the startup download grows past a limit, so size creeps back only on purpose.
 * Counted, gzipped: index.html, the scripts it loads and everything they import statically, and its stylesheets; a
 * second limit adds what the first screen's own chunks bring. Other chunks loaded later with import() don't count.
 * (Cloudflare serves Brotli, so visitors download a little less.)
 *
 * It also lists the form's chunks in index.html, so they download beside the entry script instead of after it has run:
 * one round trip less before the page can be used. Not the map's: on a slow connection they would hold up the form.
 */
import { gzipSync } from 'node:zlib';
import type { HtmlTagDescriptor, Plugin } from 'vite';

/** The parts of a Rolldown output bundle this reads. */
type BundleItem =
  | { type: 'chunk'; code: string; isEntry: boolean; imports: string[]; moduleIds?: string[]; viteMetadata?: { importedCss?: Set<string> } }
  | { type: 'asset'; source: string | Uint8Array };
export type Bundle = Record<string, BundleItem>;

/** What the first screen loads with import(): its form, then its map. */
export const FIRST_SCREEN = ['src/features/route/RoutePlanner.tsx', 'src/features/map/RouteMap.tsx'] as const;

const text = (item: BundleItem) =>
  item.type === 'chunk' ? item.code : typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');

/** Adds `file` and everything it imports statically. */
function addWithImports(bundle: Bundle, file: string, files: Set<string>): void {
  const item = bundle[file];
  if (!item || files.has(file)) return;
  files.add(file);
  if (item.type === 'chunk') for (const i of item.imports) addWithImports(bundle, i, files);
}

/** Adds the stylesheets that the chunks among `files` import. */
function addStyles(bundle: Bundle, files: Set<string>): void {
  for (const file of [...files]) {
    const item = bundle[file];
    if (item?.type === 'chunk') for (const css of item.viteMetadata?.importedCss ?? []) if (bundle[css]) files.add(css);
  }
}

function entryFiles(bundle: Bundle): Set<string> {
  const files = new Set<string>();
  addWithImports(bundle, 'index.html', files);
  const html = bundle['index.html'];
  if (html) {
    for (const [, file] of text(html).matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="[^"]*?(assets\/[^"]+\.css)"/g)) addWithImports(bundle, file!, files);
  }
  for (const [file, item] of Object.entries(bundle)) if (item.type === 'chunk' && item.isEntry) addWithImports(bundle, file, files);
  // Also from the chunks themselves: the links are written before index.html is part of the bundle.
  addStyles(bundle, files);
  return files;
}

/** The files each of the `modules` needs that nothing before it brought: its chunk, what that imports, and their styles. */
export function screenFiles(bundle: Bundle, modules: readonly string[]): string[][] {
  const seen = entryFiles(bundle);
  return modules.map((module) => {
    const root = Object.entries(bundle).find(([, item]) => item.type === 'chunk' && item.moduleIds?.some((id) => id.replaceAll('\\', '/').endsWith(module)));
    if (!root) throw new Error(`Startup size check: ${module} is not in the build.`);
    const all = new Set<string>();
    addWithImports(bundle, root[0], all);
    addStyles(bundle, all);
    const added = [...all].filter((file) => !seen.has(file));
    for (const file of added) seen.add(file);
    return added;
  });
}

const sizes = (bundle: Bundle, files: Iterable<string>) =>
  [...files].map((file) => ({ file, gzip: gzipSync(text(bundle[file]!)).length })).sort((a, b) => b.gzip - a.gzip);

/** The startup files with their gzipped size in bytes, largest first. */
export const startupFiles = (bundle: Bundle) => sizes(bundle, entryFiles(bundle));

const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} kB`;

function check(what: string, files: Array<{ file: string; gzip: number }>, limitKb: number): string {
  const total = files.reduce((sum, { gzip }) => sum + gzip, 0);
  if (total <= limitKb * 1000) return `${what}: ${kb(total)} gzipped (limit ${limitKb} kB)`;
  throw new Error(
    [
      `${what} is ${kb(total)} gzipped, over the ${limitKb} kB limit:`,
      ...files.map(({ file, gzip }) => `  ${kb(gzip).padStart(9)}  ${file}`),
      'Load new code with import() if the first screen does not need it, or raise the limit in vite.config.ts on purpose.',
    ].join('\n'),
  );
}

/** Throws when the startup files add up to more than `limitKb` (gzipped, 1 kB = 1000 bytes); otherwise returns a summary. */
export function checkStartupSize(bundle: Bundle, limitKb: number): string {
  const files = startupFiles(bundle);
  if (!files.some(({ file }) => file.endsWith('.js'))) throw new Error('Startup size check: no entry script in the build.');
  return check('Startup download', files, limitKb);
}

/** The same for the first screen: the startup files plus what its form and map load. */
export function checkFirstScreenSize(bundle: Bundle, limitKb: number, modules: readonly string[] = FIRST_SCREEN): string {
  return check('First screen', sizes(bundle, [...entryFiles(bundle), ...screenFiles(bundle, modules).flat()]), limitKb);
}

export function startupSizeLimit(limitKb: number, firstScreenKb: number): Plugin {
  return {
    name: 'startup-size-limit',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      this.info(checkStartupSize(bundle as unknown as Bundle, limitKb));
      this.info(checkFirstScreenSize(bundle as unknown as Bundle, firstScreenKb));
    },
  };
}

/** Links that download the chunks of `modules` early. */
export function firstScreenLinks(bundle: Bundle, base: string, modules: readonly string[] = [FIRST_SCREEN[0]]): HtmlTagDescriptor[] {
  return screenFiles(bundle, modules).flatMap((files) =>
    files.map((file) => ({
      tag: 'link',
      attrs: {
        // Not rel="stylesheet": that would hold back the first paint. import() adds the real one, from this download.
        ...(file.endsWith('.css') ? { rel: 'preload', as: 'style' } : { rel: 'modulepreload' }),
        crossorigin: '',
        href: `${base}${file}`,
      },
      injectTo: 'head' as const,
    })),
  );
}

/**
 * Moves skip.js behind the page's own stylesheet, which Vite adds at the end of the head: after a reload the script adds
 * the styles of the screen the page was left with, and those have to come after it, as they do when the app loads them.
 */
export function skipScriptLast(html: string): string {
  const script = /[ \t]*<script src="[^"]*opening-map\/skip\.js[^"]*"><\/script>\n?/.exec(html.replaceAll('\r\n', '\n'));
  if (!script) throw new Error('skip.js is not in index.html.');
  const moved = html.replaceAll('\r\n', '\n').replace(script[0], '').replace('</head>', () => `${script[0].trimEnd()}\n  </head>`);
  if (moved.lastIndexOf('rel="stylesheet"') > moved.indexOf(script[0].trim())) throw new Error('A stylesheet comes after skip.js in index.html.');
  return moved;
}

export function firstScreenPreload(): Plugin {
  let base = '/';
  return {
    name: 'first-screen-preload',
    apply: 'build',
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: 'post',
      handler: (html, ctx) => (ctx.bundle ? { html: skipScriptLast(html), tags: firstScreenLinks(ctx.bundle as unknown as Bundle, base) } : undefined),
    },
  };
}
