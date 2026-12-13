import { describe, expect, it } from 'vitest';
import { runCli, USAGE } from '../src/cli.js';
import { accepts, type SchemaObject } from '../src/index.js';

const schema: SchemaObject = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['fast', 'thorough'] },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  },
  required: ['mode'],
  additionalProperties: false,
};
const anthropicTools = [
  { name: 'search_orders', description: 'Find orders.', input_schema: schema, cache_control: { type: 'ephemeral' } },
  { type: 'web_search_20250305', name: 'web_search' },
];
const recursive = {
  name: 'walk_tree',
  inputSchema: {
    type: 'object',
    properties: { root: { $ref: '#/$defs/Node' } },
    $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } },
  },
};

function io(files: Record<string, unknown>) {
  return {
    read: (path: string): string => {
      if (!(path in files)) throw new Error(`ENOENT: no such file, open '${path}'`);
      const value = files[path];
      return typeof value === 'string' ? value : JSON.stringify(value);
    },
  };
}

describe('the command a CI job runs', () => {
  it('exits 1 and prints the degraded tools in their own shape when a contract was widened', () => {
    const outcome = runCli(['--dialect', 'structure-only', 'tools.json'], io({ 'tools.json': anthropicTools }));
    expect(outcome.exitCode).toBe(1);
    const payload = JSON.parse(outcome.stdout);
    expect(payload.safe).toBe(false);
    expect(payload.dialect).toBe('structure-only');
    expect(payload.tools).toHaveLength(2);
    expect(payload.tools[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(payload.tools[0].input_schema.additionalProperties).toBeUndefined();
    expect(payload.tools[1]).toEqual(anthropicTools[1]);
    expect(payload.passedThrough).toEqual([{ name: 'web_search', reason: expect.stringContaining('web_search_20250305') }]);
    expect(payload.report[0].shape).toBe('anthropic');
    // The witnesses survive serialisation and still prove the gap.
    const enumLoss = payload.report[0].losses.find((loss: { keyword: string }) => loss.keyword === 'enum');
    expect(accepts(payload.tools[0].input_schema, enumLoss.witness.value)).toBe(true);
    expect(accepts(schema, enumLoss.witness.value)).toBe(false);
    expect(outcome.stderr).toContain('1 tool(s) widened');
  });

  it('exits 0 when the dialect keeps every constraint', () => {
    const outcome = runCli(['--dialect=no-combinators', '-'], io({ '-': { tools: anthropicTools } }));
    expect(outcome.exitCode).toBe(0);
    const payload = JSON.parse(outcome.stdout);
    expect(payload.safe).toBe(true);
    expect(payload.tools[0]).toEqual(anthropicTools[0]);
  });

  it('reads standard input when no file is named', () => {
    const outcome = runCli(['--dialect', 'no-combinators'], io({ '-': anthropicTools }));
    expect(outcome.exitCode).toBe(0);
  });

  it('lets --fail-on choose what counts as a failure', () => {
    const files = io({ 'tools.json': anthropicTools });
    expect(runCli(['--dialect', 'structure-only', '--fail-on', 'never', 'tools.json'], files).exitCode).toBe(0);
    expect(runCli(['--dialect', 'structure-only', '--fail-on', 'any', 'tools.json'], files).exitCode).toBe(1);
    // A narrowing is a loss but not a widening.
    const union = [{ name: 'pick', parameters: { type: 'object', properties: { v: { anyOf: [{ type: 'string' }, { type: 'integer' }] } } } }];
    const narrowed = ['--dialect', 'openapi-subset', '--combinators', 'first-branch', 'u.json'];
    expect(runCli(narrowed, io({ 'u.json': union })).exitCode).toBe(0);
    expect(runCli([...narrowed, '--fail-on', 'any'], io({ 'u.json': union })).exitCode).toBe(1);
  });

  it('prints the human report with --format text', () => {
    const outcome = runCli(['--dialect', 'structure-only', '--format', 'text', 'tools.json'], io({ 'tools.json': anthropicTools }));
    expect(outcome.stdout).toContain('[widening] enum at /mode');
    expect(outcome.stdout).toContain('Witness: ');
    expect(outcome.stdout).toContain('web_search: passed through');
  });

  it('accepts a dialect described in a JSON file', () => {
    const dialect = { name: 'my-provider-2026-12', keywords: ['type', 'properties', 'required', 'enum', 'description'], maxEnumSize: 10 };
    const outcome = runCli(['--dialect', 'dialect.json', 'tools.json'], io({ 'dialect.json': dialect, 'tools.json': anthropicTools }));
    const payload = JSON.parse(outcome.stdout);
    expect(payload.dialect).toBe('my-provider-2026-12');
    const lost = payload.report[0].losses.map((loss: { keyword: string }) => loss.keyword).sort();
    expect(lost).toEqual(['additionalProperties', 'maximum', 'minimum']);
    expect(outcome.exitCode).toBe(1);
  });

  it('reports a refused tool without hiding the others, and exits 2', () => {
    const outcome = runCli(['--dialect', 'structure-only', 'tools.json'], io({ 'tools.json': [recursive, ...anthropicTools] }));
    expect(outcome.exitCode).toBe(2);
    const payload = JSON.parse(outcome.stdout);
    expect(payload.refused).toHaveLength(1);
    expect(payload.refused[0]).toMatchObject({ name: 'walk_tree', code: 'RECURSIVE_REF' });
    expect(payload.report).toHaveLength(1);
    expect(payload.tools).toHaveLength(2);
    expect(outcome.stderr).toContain('refused walk_tree [RECURSIVE_REF]');
  });

  it('exits 2 with a message, not a stack trace, on bad usage', () => {
    const files = io({ 'tools.json': anthropicTools, 'broken.json': '{"tools": [', 'bad-dialect.json': { name: 'x', keywords: ['type'] } });
    const cases: string[][] = [
      [],
      ['tools.json'],
      ['--dialect'],
      ['--dialect', 'nope', 'tools.json'],
      ['--dialect', 'structure-only', 'missing.json'],
      ['--dialect', 'structure-only', 'broken.json'],
      ['--dialect', 'bad-dialect.json', 'tools.json'],
      ['--dialect', 'structure-only', '--format', 'yaml', 'tools.json'],
      ['--dialect', 'structure-only', '--dialects', 'tools.json'],
      ['--dialect', 'structure-only', 'tools.json', 'more.json'],
      ['--dialect', 'toString', 'tools.json'],
    ];
    for (const argv of cases) {
      const outcome = runCli(argv, files);
      expect(outcome.exitCode, argv.join(' ')).toBe(2);
      expect(outcome.stdout).toBe('');
      expect(outcome.stderr.startsWith('toolspec-downgrade: ')).toBe(true);
    }
  });

  it('prints usage with --help', () => {
    const outcome = runCli(['--help'], io({}));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(`${USAGE}\n`);
  });
});
