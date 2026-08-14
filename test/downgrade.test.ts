import { describe, expect, it } from 'vitest';
import {
  accepts,
  type ConstraintLoss,
  createDialect,
  type Dialect,
  DIALECTS,
  type DowngradeResult,
  downgradeTool,
  downgradeTools,
  formatLossReport,
  type SchemaObject,
  type ToolSpec,
  validate,
} from '../src/index.js';

function findLoss(result: DowngradeResult, keyword: string, instancePath = ''): ConstraintLoss {
  const hit = result.losses.find(
    (loss) => loss.keyword === keyword && loss.instancePath === instancePath,
  );
  if (hit === undefined) {
    throw new Error(
      `expected a ${keyword} loss at ${JSON.stringify(instancePath)}, saw ${JSON.stringify(
        result.losses.map((loss) => `${loss.keyword}@${loss.instancePath}`),
      )}`,
    );
  }
  return hit;
}

const searchTool: ToolSpec = {
  name: 'search_orders',
  description: 'Find orders.',
  parameters: {
    type: 'object',
    properties: {
      mode: { $ref: '#/$defs/Mode' },
      fallback: { $ref: '#/$defs/Mode' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      tags: {
        type: 'array',
        items: { type: 'string', minLength: 2 },
        maxItems: 3,
        uniqueItems: true,
      },
    },
    required: ['mode', 'limit'],
    additionalProperties: false,
    $defs: { Mode: { type: 'string', enum: ['fast', 'thorough'] } },
  },
};

/**
 * The implementation this repository exists to argue with: walk the schema and delete
 * whatever the target rejects. It is short, it produces a schema the provider accepts,
 * and it is silently permissive.
 */
function naiveDowngrade(schema: SchemaObject, dialect: Dialect): SchemaObject {
  const out: SchemaObject = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (keyword === '$defs' || keyword === 'definitions') continue;
    if (!dialect.keywords.has(keyword)) continue;
    if (keyword === 'properties' && value !== null && typeof value === 'object') {
      const properties: SchemaObject = {};
      for (const [name, sub] of Object.entries(value as SchemaObject)) {
        properties[name] =
          sub !== null && typeof sub === 'object' ? naiveDowngrade(sub as SchemaObject, dialect) : sub;
      }
      out['properties'] = properties;
      continue;
    }
    if (keyword === 'items' && value !== null && typeof value === 'object') {
      out['items'] = naiveDowngrade(value as SchemaObject, dialect);
      continue;
    }
    out[keyword] = value;
  }
  return out;
}

describe('the gap the obvious rewriter leaves behind', () => {
  const result = downgradeTool(searchTool, { dialect: DIALECTS['structure-only'] });

  it('passes the check a naive test suite performs', () => {
    // A naive suite drives the model, gets back arguments, and validates them against
    // the ORIGINAL schema. Well formed arguments pass, which proves nothing at all.
    expect(validate(result.original.parameters, { mode: 'fast', limit: 5 })).toEqual([]);
  });

  it('proves the degraded schema accepts arguments the original rejects', () => {
    const loss = findLoss(result, 'enum', '/mode');
    expect(loss.witness.kind).toBe('widening');
    if (loss.witness.kind !== 'widening') return;
    expect(accepts(result.tool.parameters, loss.witness.value)).toBe(true);
    expect(accepts(result.original.parameters, loss.witness.value)).toBe(false);
  });

  it('produces a witness that the naive rewriter also accepts', () => {
    const naive = naiveDowngrade(result.original.parameters, DIALECTS['structure-only']);
    for (const loss of result.losses) {
      if (loss.witness.kind !== 'widening') continue;
      expect(accepts(naive, loss.witness.value)).toBe(true);
      expect(accepts(result.original.parameters, loss.witness.value)).toBe(false);
    }
  });

  it('marks the downgrade unsafe', () => {
    expect(result.safe).toBe(false);
  });
});

describe('losses land on the argument path, not the definition path', () => {
  const result = downgradeTool(searchTool, { dialect: DIALECTS['structure-only'] });

  it('reports one loss per use site of a shared definition', () => {
    const enumLosses = result.losses.filter((loss) => loss.keyword === 'enum');
    expect(enumLosses.map((loss) => loss.instancePath).sort()).toEqual(['/fallback', '/mode']);
  });

  it('still names the definition that has to be edited', () => {
    expect(findLoss(result, 'enum', '/mode').schemaPath).toBe('#/$defs/Mode');
    expect(findLoss(result, 'enum', '/fallback').schemaPath).toBe('#/$defs/Mode');
  });

  it('gives each use site its own witness keyed on the arguments that arrive', () => {
    const first = findLoss(result, 'enum', '/mode').witness;
    const second = findLoss(result, 'enum', '/fallback').witness;
    expect(first.kind).toBe('widening');
    expect(second.kind).toBe('widening');
    if (first.kind !== 'widening' || second.kind !== 'widening') return;
    expect(first.value).not.toEqual(second.value);
  });

  it('writes array traversal as [] because the constraint covers every element', () => {
    expect(findLoss(result, 'minLength', '/tags/[]').instancePath).toBe('/tags/[]');
  });

  it('reports the root object with an empty instance path', () => {
    expect(findLoss(result, 'required', '').instancePath).toBe('');
  });
});

describe('every dropped assertion is recorded with a direction', () => {
  const cases: Array<[string, SchemaObject]> = [
    ['minimum', { type: 'integer', minimum: 3 }],
    ['maximum', { type: 'integer', maximum: 3 }],
    ['exclusiveMinimum', { type: 'number', exclusiveMinimum: 3 }],
    ['exclusiveMaximum', { type: 'number', exclusiveMaximum: 3 }],
    ['multipleOf', { type: 'integer', multipleOf: 5 }],
    ['minLength', { type: 'string', minLength: 4 }],
    ['maxLength', { type: 'string', maxLength: 4 }],
    ['pattern', { type: 'string', pattern: '^[a-z]+$', default: 'abc' }],
    ['format', { type: 'string', format: 'email' }],
    ['minItems', { type: 'array', items: { type: 'string' }, minItems: 2 }],
    ['maxItems', { type: 'array', items: { type: 'string' }, maxItems: 2 }],
    ['uniqueItems', { type: 'array', items: { type: 'string' }, uniqueItems: true }],
    ['enum', { type: 'string', enum: ['a', 'b'] }],
    ['const', { type: 'string', const: 'fixed' }],
    ['not', { type: 'string', not: { const: 'forbidden' } }],
  ];

  for (const [keyword, sub] of cases) {
    it(`reports ${keyword} as widening with a proof`, () => {
      const result = downgradeTool(
        { name: 'probe', parameters: { type: 'object', properties: { field: sub } } },
        { dialect: DIALECTS['structure-only'] },
      );
      const loss = findLoss(result, keyword, '/field');
      expect(loss.direction).toBe('widening');
      expect(loss.witness.kind).toBe('widening');
      if (loss.witness.kind !== 'widening') return;
      expect(accepts(result.tool.parameters, loss.witness.value)).toBe(true);
      expect(accepts(result.original.parameters, loss.witness.value)).toBe(false);
    });
  }

  it('reports required and additionalProperties on the object itself', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: {
          type: 'object',
          properties: { field: { type: 'string' } },
          required: ['field'],
          additionalProperties: false,
        },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    expect(findLoss(result, 'required', '').direction).toBe('widening');
    expect(findLoss(result, 'additionalProperties', '').direction).toBe('widening');
  });

  it('reports dependentRequired with a witness that omits the dependent property', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: {
          type: 'object',
          properties: { currency: { type: 'string' }, amount: { type: 'number' } },
          dependentRequired: { amount: ['currency'] },
        },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    const loss = findLoss(result, 'dependentRequired', '');
    expect(loss.witness.kind).toBe('widening');
    if (loss.witness.kind !== 'widening') return;
    expect(Object.prototype.hasOwnProperty.call(loss.witness.value, 'amount')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(loss.witness.value, 'currency')).toBe(false);
  });
});

describe('constraints that constrain nothing are not losses', () => {
  const noise: SchemaObject = {
    type: 'object',
    properties: {
      note: { type: 'string', minLength: 0 },
      items: { type: 'array', items: { type: 'string' }, minItems: 0, uniqueItems: false },
      count: { type: 'integer', multipleOf: 1 },
      flag: { type: 'boolean', enum: [true, false] },
      spare: { type: 'integer', minimum: 10, exclusiveMinimum: 2 },
    },
    required: [],
    additionalProperties: true,
  };

  const result = downgradeTool({ name: 'quiet', parameters: noise }, { dialect: DIALECTS['structure-only'] });

  it('reports only the constraints that actually bind', () => {
    expect(result.losses.map((loss) => `${loss.keyword}@${loss.instancePath}`)).toEqual([
      'minimum@/spare',
    ]);
  });

  it('does not report an empty required list', () => {
    expect(result.losses.some((loss) => loss.keyword === 'required')).toBe(false);
  });

  it('does not report additionalProperties: true', () => {
    expect(result.losses.some((loss) => loss.keyword === 'additionalProperties')).toBe(false);
  });

  it('does not report a boolean enum that lists both booleans', () => {
    expect(result.losses.some((loss) => loss.instancePath === '/flag')).toBe(false);
  });

  it('does not report an exclusive bound that an inclusive bound already dominates', () => {
    expect(result.losses.some((loss) => loss.keyword === 'exclusiveMinimum')).toBe(false);
  });
});

describe('equivalent rewrites are taken instead of reported', () => {
  it('turns const into a one-member enum when the dialect has enum but not const', () => {
    const result = downgradeTool(
      { name: 'probe', parameters: { type: 'object', properties: { kind: { type: 'string', const: 'a' } } } },
      { dialect: DIALECTS['openapi-subset'] },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect(properties['kind']).toEqual({ type: 'string', enum: ['a'] });
    expect(result.losses).toEqual([]);
  });

  it('turns a one-member enum into const when the dialect has const but not enum', () => {
    const dialect = createDialect('const-only', { keywords: ['type', 'properties', 'const'] });
    const result = downgradeTool(
      { name: 'probe', parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['a'] } } } },
      { dialect },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect(properties['kind']).toEqual({ type: 'string', const: 'a' });
    expect(result.losses).toEqual([]);
  });

  it('turns an integer exclusiveMinimum into the equivalent minimum', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: { type: 'object', properties: { page: { type: 'integer', exclusiveMinimum: 0 } } },
      },
      { dialect: DIALECTS['openapi-subset'] },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect(properties['page']).toEqual({ type: 'integer', minimum: 1 });
    expect(result.safe).toBe(true);
  });

  it('turns an integer exclusiveMaximum into the equivalent maximum', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: { type: 'object', properties: { page: { type: 'integer', exclusiveMaximum: 10 } } },
      },
      { dialect: DIALECTS['openapi-subset'] },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect(properties['page']).toEqual({ type: 'integer', maximum: 9 });
  });

  it('does not apply the exclusive rewrite to a plain number, where it is not equivalent', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: { type: 'object', properties: { ratio: { type: 'number', exclusiveMinimum: 0 } } },
      },
      { dialect: DIALECTS['openapi-subset'] },
    );
    expect(findLoss(result, 'exclusiveMinimum', '/ratio').direction).toBe('widening');
  });

  it('merges allOf into a single schema without reporting a loss', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: {
          type: 'object',
          allOf: [
            { properties: { a: { type: 'string' } }, required: ['a'] },
            { properties: { b: { type: 'integer' } }, required: ['b'] },
          ],
        },
      },
      { dialect: DIALECTS['no-combinators'] },
    );
    expect(result.losses).toEqual([]);
    expect(result.tool.parameters['required']).toEqual(['a', 'b']);
  });

  it('inlines a $ref that carries sibling keywords', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: {
          type: 'object',
          properties: { mode: { $ref: '#/$defs/Mode', description: 'how hard to look' } },
          $defs: { Mode: { type: 'string', enum: ['fast'] } },
        },
      },
      { dialect: DIALECTS['no-combinators'] },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect(properties['mode']).toEqual({
      type: 'string',
      enum: ['fast'],
      description: 'how hard to look',
    });
  });
});

describe('the lost constraints are restated in prose, and prose is not enforcement', () => {
  it('carries the lost constraint into the surviving description', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    const mode = properties['mode'] as SchemaObject;
    expect(String(mode['description'])).toContain('one of ["a","b"]');
  });

  it('changes nothing about what the degraded schema accepts', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    expect(accepts(result.tool.parameters, { mode: 'anything at all' })).toBe(true);
  });

  it('can be switched off', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } },
      },
      { dialect: DIALECTS['structure-only'], carryLostConstraintsInDescription: false },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect((properties['mode'] as SchemaObject)['description']).toBeUndefined();
  });

  it('keeps an author-written description alongside the notice', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: {
          type: 'object',
          properties: { mode: { type: 'string', enum: ['a'], description: 'Search mode.' } },
        },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect(String((properties['mode'] as SchemaObject)['description'])).toContain('Search mode.');
  });

  it('emits no description at all for a dialect that has none', () => {
    const dialect = createDialect('no-prose', { keywords: ['type', 'properties'] });
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['a'], description: 'x' } } },
      },
      { dialect },
    );
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect((properties['mode'] as SchemaObject)['description']).toBeUndefined();
  });
});

describe('reporting', () => {
  it('says so plainly when nothing was lost', () => {
    const result = downgradeTool(
      { name: 'ping', parameters: { type: 'object', properties: {} } },
      { dialect: DIALECTS['structure-only'] },
    );
    expect(result.losses).toEqual([]);
    expect(result.safe).toBe(true);
    expect(formatLossReport(result)).toContain('no constraint was lost');
  });

  it('lists widenings before narrowings', () => {
    const result = downgradeTool(searchTool, { dialect: DIALECTS['structure-only'] });
    const report = formatLossReport(result);
    expect(report).toContain('[widening] enum at /mode');
    expect(report).toContain('Witness:');
    expect(report).toContain('written at #/$defs/Mode');
  });

  it('downgrades a list of tools independently', () => {
    const results = downgradeTools(
      [
        searchTool,
        { name: 'ping', parameters: { type: 'object', properties: {} } },
      ],
      { dialect: DIALECTS['structure-only'] },
    );
    expect(results).toHaveLength(2);
    expect(results[0]?.safe).toBe(false);
    expect(results[1]?.safe).toBe(true);
  });

  it('keeps the tool name and description on both copies', () => {
    const result = downgradeTool(searchTool, { dialect: DIALECTS['structure-only'] });
    expect(result.tool.name).toBe('search_orders');
    expect(result.tool.description).toBe('Find orders.');
    expect(result.original.description).toBe('Find orders.');
  });

  it('a richer dialect loses strictly less than a poorer one', () => {
    const poor = downgradeTool(searchTool, { dialect: DIALECTS['structure-only'] });
    const rich = downgradeTool(searchTool, { dialect: DIALECTS['no-combinators'] });
    expect(rich.losses).toEqual([]);
    expect(rich.safe).toBe(true);
    expect(poor.losses.length).toBeGreaterThan(rich.losses.length);
  });
});
