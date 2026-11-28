// Build the extension into dist/extension (load-unpacked dir) plus dev helpers.
//   node scripts/build.mjs [--watch] [--minify]
import { build, context } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const p = (...s) => join(root, ...s);
const watch = process.argv.includes('--watch');
const minify = process.argv.includes('--minify');

const common = {
  bundle: true,
  target: 'chrome120',
  platform: 'browser',
  loader: { '.svg': 'text', '.css': 'text', '.woff2': 'binary' },
  minify,
  sourcemap: false,
  logLevel: 'info',
  legalComments: 'none',
};

const targets = [
  { in: p('extension/src/background.js'), out: p('dist/extension/background.js'), format: 'esm' },
  { in: p('extension/src/content.js'), out: p('dist/extension/content.js'), format: 'iife' },
  { in: p('extension/src/yt-main.js'), out: p('dist/extension/yt-main.js'), format: 'iife' },
  { in: p('extension/src/options.js'), out: p('dist/extension/options.js'), format: 'iife' },
  { in: p('extension/src/sidepanel.js'), out: p('dist/extension/sidepanel.js'), format: 'iife' },
  { in: p('dev/chrome-shim.js'), out: p('dist/dev/chrome-shim.js'), format: 'iife' },
];
if (existsSync(p('dev/ui-preview/preview.js'))) {
  targets.push({
    in: p('dev/ui-preview/preview.js'),
    out: p('dist/dev/ui-preview.js'),
    format: 'iife',
  });
}

function copyStatic() {
  mkdirSync(p('dist/extension'), { recursive: true });
  // package.json is the single source of the version; the shipped manifest always matches it.
  const pkg = JSON.parse(readFileSync(p('package.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(p('extension/manifest.json'), 'utf8'));
  manifest.version = pkg.version;
  writeFileSync(p('dist/extension/manifest.json'), `${JSON.stringify(manifest, null, 2)}
`);
  cpSync(p('extension/options.html'), p('dist/extension/options.html'));
  cpSync(p('extension/sidepanel.html'), p('dist/extension/sidepanel.html'));
  cpSync(p('extension/icons'), p('dist/extension/icons'), { recursive: true });
  // Fonts are bundled into content.js (ui/fonts.js); ship their SIL OFL licenses alongside.
  mkdirSync(p('dist/extension/licenses'), { recursive: true });
  for (const [pkg, name] of [
    ['@fontsource-variable/inter', 'Inter'],
    ['@fontsource-variable/newsreader', 'Newsreader'],
    ['@fontsource-variable/jetbrains-mono', 'JetBrainsMono'],
  ]) {
    const lic = p('node_modules', pkg, 'LICENSE');
    if (existsSync(lic)) cpSync(lic, p('dist/extension/licenses', `${name}-OFL.txt`));
  }
}

rmSync(p('dist'), { recursive: true, force: true });
copyStatic();

const opts = targets.map((t) => ({
  ...common,
  entryPoints: [t.in],
  outfile: t.out,
  format: t.format,
}));

if (watch) {
  for (const o of opts) {
    const ctx = await context(o);
    await ctx.watch();
  }
  console.log('Watching for changes (static files are copied once; rerun to refresh them)...');
} else {
  await Promise.all(opts.map((o) => build(o)));
  console.log('Built dist/extension and dist/dev');
}
