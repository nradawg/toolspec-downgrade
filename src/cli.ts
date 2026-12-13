/**
 * JSON in, JSON out, and an exit code a CI job can branch on.
 *
 * The library answers "what did this rewrite give up" for one tool in one process.
 * The place that question actually gets asked is a pipeline: a tools file is checked
 * in, a provider or a model is swapped, and somebody needs the build to go red when
 * the swap silently widens a contract. So the command reads the tools file as it is
 * written for the provider, writes the degraded list in the same shape, and exits 1
 * when a widening was found.
 *
 * Everything here is pure: the caller supplies the file reader and receives the text
 * to print, which is what lets the test suite run the command without a process.
 */

import {
  downgradeProviderTool,
  type PassedThroughTool,
  type ProviderDowngradeResult,
  detectToolShape,
  unwrapToolList,
} from './adapters.js';
import { createDialect, type Dialect, DialectError, DIALECTS } from './dialect.js';
import { DowngradeError, type DowngradeOptions, formatLossReport } from './downgrade.js';
import { isSchemaObject } from './validate.js';

export interface CliIo {
  /** Read a file as UTF-8 text. The path `-` means standard input. */
  readonly read: (path: string) => string;
}

export interface CliOutcome {
  /** 0: nothing to fail on. 1: losses the `--fail-on` policy rejects. 2: bad usage, or a tool was refused. */
  readonly exitCode: 0 | 1 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

export const USAGE = `Usage: toolspec-downgrade --dialect <preset | dialect.json> [options] [tools.json | -]

Reads tool definitions (Anthropic input_schema, OpenAI function tools, MCP tools/list,
or { name, parameters }), rewrites each for the dialect, and reports every constraint lost.

Options:
  --dialect <name|file>      One of: ${Object.keys(DIALECTS).join(', ')},
                             or a JSON file { "name", "keywords", "maxEnumSize"?, "maxDepth"? }.
  --format <json|text>       json (default) prints { safe, tools, report, passedThrough, refused }.
                             text prints the loss report for each tool.
  --fail-on <widening|any|never>
                             Which losses make the exit code 1. Default: widening.
  --combinators <refuse|widen-union|first-branch>
  --enum-overflow <refuse|truncate>
  --depth-overflow <refuse|collapse>
  --no-description           Do not restate lost constraints in the surviving description.
  -h, --help

Exit codes: 0 clean, 1 losses matching --fail-on, 2 bad usage or a refused tool.`;

class UsageError extends Error {}

const VALUE_FLAGS = ['--dialect', '--format', '--fail-on', '--combinators', '--enum-overflow', '--depth-overflow'];

function choose<T extends string>(flag: string, value: string | undefined, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new UsageError(`${flag} takes one of ${allowed.join(', ')}, and was given ${JSON.stringify(value)}.`);
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${what} is not valid JSON: ${(error as Error).message}`);
  }
}

function loadDialect(spec: string, io: CliIo): Dialect {
  const preset = (DIALECTS as Record<string, Dialect>)[spec];
  if (preset !== undefined && Object.prototype.hasOwnProperty.call(DIALECTS, spec)) return preset;
  let text: string;
  try {
    text = io.read(spec);
  } catch {
    throw new UsageError(
      `--dialect ${JSON.stringify(spec)} is neither a preset (${Object.keys(DIALECTS).join(', ')}) nor a readable file.`,
    );
  }
  const raw = parseJson(text, `The dialect file ${spec}`);
  if (!isSchemaObject(raw) || !Array.isArray(raw['keywords']) || typeof raw['name'] !== 'string') {
    throw new UsageError(
      `The dialect file ${spec} must be an object with a string "name" and a "keywords" array listing what the target accepts.`,
    );
  }
  return createDialect(raw['name'], {
    keywords: raw['keywords'] as string[],
    maxEnumSize: (raw['maxEnumSize'] as number | null | undefined) ?? null,
    maxDepth: (raw['maxDepth'] as number | null | undefined) ?? null,
  });
}

export function runCli(argv: readonly string[], io: CliIo): CliOutcome {
  try {
    return run(argv, io);
  } catch (error) {
    if (error instanceof UsageError || error instanceof DialectError || error instanceof DowngradeError) {
      return { exitCode: 2, stdout: '', stderr: `toolspec-downgrade: ${error.message}\n` };
    }
    throw error;
  }
}

function run(argv: readonly string[], io: CliIo): CliOutcome {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  let carryDescription = true;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '-h' || arg === '--help') return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' };
    if (arg === '--no-description') {
      carryDescription = false;
    } else if (VALUE_FLAGS.includes(arg)) {
      const value = argv[index + 1];
      if (value === undefined) throw new UsageError(`${arg} needs a value.\n\n${USAGE}`);
      flags.set(arg, value);
      index += 1;
    } else if (arg.startsWith('--') && arg.includes('=') && VALUE_FLAGS.includes(arg.slice(0, arg.indexOf('=')))) {
      flags.set(arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1));
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new UsageError(`Unknown option ${arg}.\n\n${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  const dialectSpec = flags.get('--dialect');
  if (dialectSpec === undefined) throw new UsageError(`--dialect is required.\n\n${USAGE}`);
  if (positional.length > 1) throw new UsageError(`Expected one tools file, got ${positional.length}.`);

  const format = choose('--format', flags.get('--format'), ['json', 'text'] as const, 'json');
  const failOn = choose('--fail-on', flags.get('--fail-on'), ['widening', 'any', 'never'] as const, 'widening');
  const dialect = loadDialect(dialectSpec, io);
  const options: DowngradeOptions = {
    dialect,
    combinators: choose('--combinators', flags.get('--combinators'), ['refuse', 'widen-union', 'first-branch'] as const, 'refuse'),
    enumOverflow: choose('--enum-overflow', flags.get('--enum-overflow'), ['refuse', 'truncate'] as const, 'refuse'),
    depthOverflow: choose('--depth-overflow', flags.get('--depth-overflow'), ['refuse', 'collapse'] as const, 'refuse'),
    ...(carryDescription ? {} : { carryLostConstraintsInDescription: false }),
  };

  const source = positional[0] ?? '-';
  let text: string;
  try {
    text = io.read(source);
  } catch (error) {
    throw new UsageError(`Could not read ${source === '-' ? 'standard input' : source}: ${(error as Error).message}`);
  }
  const entries = unwrapToolList(parseJson(text, source === '-' ? 'Standard input' : source));

  // One refused tool must not hide the report for the other nineteen, so refusals are
  // collected per tool and the run still fails with exit code 2 at the end.
  const results: ProviderDowngradeResult[] = [];
  const passedThrough: PassedThroughTool[] = [];
  const refused: { name: string | null; code: string; message: string }[] = [];
  const tools: unknown[] = [];
  for (const entry of entries) {
    const name = isSchemaObject(entry) && typeof entry['name'] === 'string' ? entry['name'] : null;
    const kind = isSchemaObject(entry) && typeof entry['type'] === 'string' ? entry['type'] : null;
    if (detectToolShape(entry) === null && kind !== null && kind !== 'function') {
      passedThrough.push({ tool: entry, name, reason: `type ${JSON.stringify(kind)} carries no client-side argument schema` });
      tools.push(entry);
      continue;
    }
    try {
      const result = downgradeProviderTool(entry, options);
      results.push(result);
      tools.push(result.providerTool);
    } catch (error) {
      if (!(error instanceof DowngradeError)) throw error;
      const inner = isSchemaObject(entry) && isSchemaObject(entry['function']) ? entry['function']['name'] : null;
      refused.push({ name: name ?? (typeof inner === 'string' ? inner : null), code: error.code, message: error.message });
    }
  }

  const safe = results.every((result) => result.safe);
  const lossCount = results.reduce((sum, result) => sum + result.losses.length, 0);
  const failed = failOn === 'never' ? false : failOn === 'any' ? lossCount > 0 : !safe;
  const exitCode = refused.length > 0 ? 2 : failed ? 1 : 0;

  const summary =
    `${results.length} tool(s) downgraded for ${JSON.stringify(dialect.name)}: ${lossCount} constraint(s) lost, ` +
    `${results.filter((result) => !result.safe).length} tool(s) widened, ${passedThrough.length} passed through, ` +
    `${refused.length} refused.`;
  const refusals = refused.map((item) => `refused ${item.name ?? '(unnamed)'} [${item.code}]: ${item.message}`);
  const stderr = [summary, ...refusals].join('\n') + '\n';

  if (format === 'text') {
    const blocks = results.map((result) => formatLossReport(result));
    for (const item of passedThrough) blocks.push(`${item.name ?? '(unnamed)'}: passed through, ${item.reason}.`);
    return { exitCode, stdout: blocks.join('\n\n') + '\n', stderr };
  }
  const payload = {
    dialect: dialect.name,
    safe,
    tools,
    report: results.map((result) => ({
      name: result.tool.name,
      shape: result.shape,
      safe: result.safe,
      losses: result.losses,
    })),
    passedThrough: passedThrough.map((item) => ({ name: item.name, reason: item.reason })),
    refused,
  };
  return { exitCode, stdout: `${JSON.stringify(payload, null, 2)}\n`, stderr };
}
