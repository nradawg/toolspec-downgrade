import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import {
  accepts,
  createDialect,
  detectToolShape,
  DIALECTS,
  DowngradeError,
  downgradeProviderTool,
  downgradeProviderTools,
  downgradeTool,
  formatLossReport,
  readProviderTool,
  type SchemaObject,
  unwrapToolList,
  writeProviderTool,
} from '../src/index.js';

const schema: SchemaObject = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['fast', 'thorough'] },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  },
  required: ['mode'],
  additionalProperties: false,
};

const anthropic = {
  name: 'search_orders',
  description: 'Find orders.',
  input_schema: schema,
  cache_control: { type: 'ephemeral' },
};
const openaiChat = {
  type: 'function',
  function: { name: 'search_orders', description: 'Find orders.', parameters: schema, strict: true },
};
const openaiResponses = { type: 'function', name: 'search_orders', description: 'Find orders.', parameters: schema, strict: true };
const mcp = {
  name: 'search_orders',
  title: 'Search orders',
  description: 'Find orders.',
  inputSchema: schema,
  annotations: { readOnlyHint: true },
};
const own = { name: 'search_orders', description: 'Find orders.', parameters: schema };

const every = [
  ['anthropic', anthropic],
  ['openai-chat', openaiChat],
  ['openai-responses', openaiResponses],
  ['mcp', mcp],
  ['toolspec', own],
] as const;

describe('reading the shapes people actually have', () => {
  it.each(every)('recognises the %s shape and finds the same contract inside it', (shape, tool) => {
    expect(detectToolShape(tool)).toBe(shape);
    const read = readProviderTool(tool);
    expect(read.shape).toBe(shape);
    expect(read.spec).toEqual(own);
  });

  it.each(every)('reports the same losses for %s as for the bare ToolSpec', (_shape, tool) => {
    const viaAdapter = downgradeProviderTool(tool, { dialect: DIALECTS['structure-only'] });
    const direct = downgradeTool(own, { dialect: DIALECTS['structure-only'] });
    expect(viaAdapter.losses).toEqual(direct.losses);
    expect(viaAdapter.losses.length).toBeGreaterThan(0);
    expect(viaAdapter.safe).toBe(false);
    // The witness is a real gap in the tool that would be sent, whatever shape it is sent in.
    const witness = viaAdapter.losses.find((loss) => loss.keyword === 'enum')?.witness;
    expect(witness?.kind).not.toBe('unavailable');
    if (witness !== undefined && witness.kind !== 'unavailable') {
      expect(accepts(viaAdapter.tool.parameters, witness.value)).toBe(true);
      expect(accepts(schema, witness.value)).toBe(false);
    }
  });

  it('treats an OpenAI function tool without parameters as a tool that takes no arguments', () => {
    const read = readProviderTool({ type: 'function', function: { name: 'ping' } });
    expect(read.spec.parameters).toEqual({ type: 'object', properties: {} });
    expect(downgradeProviderTool({ type: 'function', name: 'ping' }, { dialect: DIALECTS['structure-only'] }).safe).toBe(true);
  });

  it('refuses a value that is not a tool definition, and says which shapes it reads', () => {
    for (const bad of [null, 'search', 42, {}, { name: 'x' }, { input_schema: schema }]) {
      try {
        readProviderTool(bad);
        throw new Error('expected a refusal');
      } catch (error) {
        expect(error).toBeInstanceOf(DowngradeError);
        expect((error as DowngradeError).code).toBe('BAD_TOOL');
        expect((error as DowngradeError).message).toContain('input_schema');
      }
    }
  });
});

describe('writing the degraded tool back where it came from', () => {
  it('keeps every field it does not own', () => {
    const options = { dialect: DIALECTS['structure-only'] };
    const a = downgradeProviderTool(anthropic, options).providerTool;
    expect(a['cache_control']).toEqual({ type: 'ephemeral' });
    expect(Object.keys(a).sort()).toEqual(['cache_control', 'description', 'input_schema', 'name']);

    const c = downgradeProviderTool(openaiChat, options).providerTool;
    expect(c['type']).toBe('function');
    expect((c['function'] as SchemaObject)['strict']).toBe(true);
    expect((c['function'] as SchemaObject)['name']).toBe('search_orders');

    const r = downgradeProviderTool(openaiResponses, options).providerTool;
    expect(r['strict']).toBe(true);
    expect(r['type']).toBe('function');

    const m = downgradeProviderTool(mcp, options).providerTool;
    expect(m['annotations']).toEqual({ readOnlyHint: true });
    expect(m['title']).toBe('Search orders');
    expect(m['parameters']).toBeUndefined();
  });

  it.each(every)('puts the degraded schema, not the original, into the %s definition', (shape, tool) => {
    const result = downgradeProviderTool(tool, { dialect: DIALECTS['structure-only'] });
    const reread = readProviderTool(result.providerTool);
    expect(reread.shape).toBe(shape);
    expect(reread.spec.parameters).toEqual(result.tool.parameters);
    expect(JSON.stringify(result.providerTool)).not.toContain('"enum"');
    expect(JSON.stringify(result.providerTool)).not.toContain('additionalProperties');
  });

  it('never mutates the definition it was given', () => {
    const before = JSON.stringify(openaiChat);
    downgradeProviderTool(openaiChat, { dialect: DIALECTS['structure-only'] });
    expect(JSON.stringify(openaiChat)).toBe(before);
  });

  it('converts between shapes when no source is given', () => {
    const { spec } = readProviderTool(mcp);
    expect(writeProviderTool(spec, 'anthropic')).toEqual({
      name: 'search_orders',
      description: 'Find orders.',
      input_schema: schema,
    });
    expect(writeProviderTool(spec, 'openai-chat')).toEqual({
      type: 'function',
      function: { name: 'search_orders', description: 'Find orders.', parameters: schema },
    });
  });
});

describe('whole tool lists', () => {
  const hosted = { type: 'web_search_20250305', name: 'web_search', max_uses: 3 };

  it('unwraps the containers lists arrive in', () => {
    expect(unwrapToolList([anthropic, mcp])).toHaveLength(2);
    expect(unwrapToolList(anthropic)).toEqual([anthropic]);
    expect(unwrapToolList({ tools: [mcp], nextCursor: 'abc' })).toEqual([mcp]);
    expect(unwrapToolList({ jsonrpc: '2.0', id: 1, result: { tools: [mcp] } })).toEqual([mcp]);
    expect(unwrapToolList({ model: 'm', messages: [], tools: [openaiChat] })).toEqual([openaiChat]);
    expect(unwrapToolList([{ functionDeclarations: [own, own] }])).toHaveLength(2);
    expect(() => unwrapToolList('tools.json')).toThrow(DowngradeError);
  });

  it('passes a hosted tool through untouched and says so, in input order', () => {
    const batch = downgradeProviderTools([hosted, anthropic], { dialect: DIALECTS['structure-only'] });
    expect(batch.results).toHaveLength(1);
    expect(batch.passedThrough).toHaveLength(1);
    expect(batch.passedThrough[0]?.name).toBe('web_search');
    expect(batch.passedThrough[0]?.reason).toContain('web_search_20250305');
    expect(batch.tools[0]).toBe(hosted);
    expect(batch.tools[1]).toEqual(batch.results[0]?.providerTool);
    expect(batch.safe).toBe(false);
  });

  it('is safe when the dialect keeps everything the tools use', () => {
    const batch = downgradeProviderTools({ tools: [mcp, openaiChat] }, { dialect: DIALECTS['no-combinators'] });
    expect(batch.safe).toBe(true);
    expect(batch.results.every((result) => result.losses.length === 0)).toBe(true);
    expect((batch.tools[0] as SchemaObject)['inputSchema']).toEqual(schema);
  });

  it('still refuses an entry that is neither a tool nor a hosted tool', () => {
    expect(() => downgradeProviderTools([anthropic, { name: 'typo', input_shcema: schema }], { dialect: DIALECTS['structure-only'] })).toThrow(DowngradeError);
    expect(() => downgradeProviderTools([{ type: 'function' }], { dialect: DIALECTS['structure-only'] })).toThrow(DowngradeError);
  });

  it('keeps the residual validator attached to each adapted tool', () => {
    const [result] = downgradeProviderTools([mcp], { dialect: DIALECTS['structure-only'] }).results;
    const verdict = result?.residual.check({ mode: 'fastest' });
    expect(verdict?.ok).toBe(false);
    if (verdict !== undefined && !verdict.ok) {
      expect(verdict.violations[0]?.attribution).toBe('unenforced-by-degraded');
    }
  });
});

describe('strict is a claim about the schema, so it does not outlive the schema', () => {
  const strictChat = { type: 'function', function: { name: 'search_orders', parameters: { ...schema, required: ['mode', 'limit'] }, strict: true } };
  const strictFlat = { type: 'function', name: 'search_orders', parameters: { ...schema, required: ['mode', 'limit'] }, strict: true };

  it.each([
    ['openai-chat', strictChat],
    ['openai-responses', strictFlat],
  ] as const)('turns strict off for %s when the rewrite dropped what strict mode requires, and reports it', (shape, tool) => {
    const result = downgradeProviderTool(tool, { dialect: DIALECTS['structure-only'] });
    const holder = (shape === 'openai-chat' ? result.providerTool['function'] : result.providerTool) as SchemaObject;
    expect(holder['strict']).toBe(false);
    const loss = result.losses.find((item) => item.keyword === 'strict');
    expect(loss?.direction).toBe('widening');
    expect(loss?.instancePath).toBe('');
    expect(loss?.reason).toContain('structure-only');
    expect(loss?.residualEnforced).toBe(true);
    expect(loss?.witness.kind).toBe('unavailable');
    expect(result.safe).toBe(false);
    expect(formatLossReport(result)).toContain('[widening] strict at (the argument object)');
    // The source definition still says what its author wrote.
    expect(((shape === 'openai-chat' ? tool.function : tool) as SchemaObject)['strict']).toBe(true);
  });

  it('keeps strict when the degraded schema still meets the requirements', () => {
    const kept = downgradeProviderTool(strictChat, { dialect: DIALECTS['no-combinators'] });
    expect((kept.providerTool['function'] as SchemaObject)['strict']).toBe(true);
    expect(kept.losses).toEqual([]);

    // minimum and maximum go, but required and additionalProperties survive: still strict.
    const closed = createDialect('closed-objects', { keywords: ['type', 'properties', 'required', 'additionalProperties', 'enum', 'items', 'description'] });
    const partial = downgradeProviderTool(strictFlat, { dialect: closed });
    expect(partial.providerTool['strict']).toBe(true);
    expect(partial.losses.map((item) => item.keyword).sort()).toEqual(['maximum', 'minimum']);
  });

  it('catches a nested object that lost its closure', () => {
    const nested = {
      type: 'function',
      name: 'file_report',
      strict: true,
      parameters: {
        type: 'object',
        properties: {
          rows: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
        },
        required: ['rows'],
        additionalProperties: false,
      },
    };
    expect(downgradeProviderTool(nested, { dialect: DIALECTS['no-combinators'] }).providerTool['strict']).toBe(true);
    const result = downgradeProviderTool(nested, { dialect: DIALECTS['openapi-subset'] });
    expect(result.providerTool['strict']).toBe(false);
    expect(result.losses.filter((item) => item.keyword === 'strict')).toHaveLength(1);
  });

  it('leaves strict alone when it was never true, or was already unmet before the rewrite', () => {
    const options = { dialect: DIALECTS['structure-only'] };
    const off = downgradeProviderTool({ ...strictFlat, strict: false }, options);
    expect(off.providerTool['strict']).toBe(false);
    expect(off.losses.some((item) => item.keyword === 'strict')).toBe(false);
    expect(downgradeProviderTool(anthropic, options).losses.some((item) => item.keyword === 'strict')).toBe(false);
    // `limit` is optional here, so this definition did not meet strict mode as written.
    const alreadyUnmet = downgradeProviderTool(openaiResponses, options);
    expect(alreadyUnmet.providerTool['strict']).toBe(true);
    expect(alreadyUnmet.losses.some((item) => item.keyword === 'strict')).toBe(false);
  });

  it('carries the cleared flag and its loss through the batch and the command line', () => {
    const batch = downgradeProviderTools([strictChat], { dialect: DIALECTS['structure-only'] });
    expect(((batch.tools[0] as SchemaObject)['function'] as SchemaObject)['strict']).toBe(false);
    const outcome = runCli(['--dialect', 'structure-only', 't.json'], { read: () => JSON.stringify([strictFlat]) });
    const payload = JSON.parse(outcome.stdout);
    expect(payload.tools[0].strict).toBe(false);
    expect(payload.report[0].losses.some((item: { keyword: string }) => item.keyword === 'strict')).toBe(true);
    expect(outcome.exitCode).toBe(1);
  });
});
