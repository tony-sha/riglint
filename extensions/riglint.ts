// Dual-path Pi 1.10.0 extension loader (dist/pi/extension.js with src/pi/extension.ts fallback)

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type ExtensionFactory = (api: unknown) => unknown;

function resolveExtensionEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, '..');
  const distCandidate = path.join(root, 'dist', 'pi', 'extension.js');
  if (fs.existsSync(distCandidate)) {
    return distCandidate;
  }
  const srcCandidate = path.join(root, 'src', 'pi', 'extension.ts');
  return srcCandidate;
}

export default async function loadRiglintExtension(api: unknown): Promise<unknown> {
  const entryPath = resolveExtensionEntry();
  const mod = (await import(pathToFileURL(entryPath).href)) as {
    default?: ExtensionFactory;
    registerRiglintExtension?: ExtensionFactory;
  };
  const fn = mod.default ?? mod.registerRiglintExtension;
  if (typeof fn !== 'function') {
    throw new Error(`Failed to load riglint Pi extension from ${entryPath}`);
  }
  return fn(api);
}
