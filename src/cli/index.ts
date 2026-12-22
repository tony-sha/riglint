#!/usr/bin/env node
// Executable entry point for the riglint CLI

import { runCli } from './commands.js';

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`riglint fatal: ${message}\n`);
    process.exitCode = 1;
  },
);
