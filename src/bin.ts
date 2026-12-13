#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runCli } from './cli.js';

const outcome = runCli(process.argv.slice(2), {
  read: (path) => readFileSync(path === '-' ? 0 : path, 'utf8'),
});
if (outcome.stderr !== '') process.stderr.write(outcome.stderr);
if (outcome.stdout !== '') process.stdout.write(outcome.stdout);
process.exitCode = outcome.exitCode;
