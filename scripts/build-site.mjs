// Build browser-safe riglint Playground bundle & strictly verify CSP hash in site/index.html

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const siteDir = path.join(root, 'site');
const coreOut = path.join(siteDir, 'riglint.bundle.js');
const appOut = path.join(siteDir, 'app.js');
const indexPath = path.join(siteDir, 'index.html');

await build({
  entryPoints: [path.join(root, 'src', 'index.ts')],
  outfile: coreOut,
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: ['es2022'],
  sourcemap: false,
  minify: true,
  external: [],
});

await build({
  entryPoints: [path.join(siteDir, 'app.ts')],
  outfile: appOut,
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: ['es2022'],
  sourcemap: false,
  minify: false,
  external: ['./riglint.bundle.js'],
});

const bundleMod = await import(pathToFileURL(coreOut).href);
const expectedHash = bundleMod.REPORT_SCRIPT_CSP_HASH;
if (typeof expectedHash !== 'string' || expectedHash.length < 20) {
  throw new Error('riglint.bundle.js did not export a valid REPORT_SCRIPT_CSP_HASH');
}

const html = fs.readFileSync(indexPath, 'utf8');
const cspMatch =
  html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i) ||
  html.match(/<meta\s+http-equiv='Content-Security-Policy'\s+content='([^']+)'/i);
if (!cspMatch) {
  throw new Error('site/index.html is missing Content-Security-Policy <meta> tag');
}
const csp = cspMatch[1];
const scriptSrcMatch = csp.match(/script-src\s+([^;]+)/i);
if (!scriptSrcMatch) {
  throw new Error('site/index.html CSP is missing script-src directive');
}
const scriptSrc = scriptSrcMatch[1];
if (scriptSrc.includes("'unsafe-inline'")) {
  throw new Error(`site/index.html CSP script-src must NOT contain 'unsafe-inline': ${scriptSrc}`);
}
const expectedToken = `'sha256-${expectedHash}'`;
if (!scriptSrc.includes(expectedToken)) {
  throw new Error(
    `site/index.html CSP script-src mismatch!\nExpected to contain: ${expectedToken}\nActual script-src:   ${scriptSrc}`,
  );
}

const coreBytes = fs.statSync(coreOut).size;
const appBytes = fs.statSync(appOut).size;
console.log(
  `build:site ok — riglint.bundle.js (${coreBytes} B), app.js (${appBytes} B), CSP hash verified (${expectedToken})`,
);
