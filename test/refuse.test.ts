import { describe, expect, it } from 'vitest';
import {
  accepts,
  createDialect,
  DialectError,
  DIALECTS,
  DowngradeError,
  downgradeTool,
  mergeSchemas,
  type SchemaObject,
  type ToolSpec,
} from '../src/index.js';

function expectRefusal(run: () => unknown, code: string): DowngradeError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(DowngradeError);
    const failure = error as DowngradeError;
    expect(failure.code).toBe(code);
    // Every refusal has to say what to do next, not just that something went wrong.
    expect(failure.message.length).toBeGreaterThan(120);
    return failure;
  }
  throw new Error(`expected a refusal with code ${code}`);
}

describe('references it cannot honestly inline', () => {
  it('refuses a recursive definition rather than picking an unrolling depth', () => {
    const tool: ToolSpec = {
      name: 'walk_tree',
      parameters: {
        type: 'object',
        properties: { root: { $ref: '#/$defs/Node' } },
        $defs: {
          Node: {
            type: 'object',
            properties: { children: { type: 'array', items: { $ref: '#/$defs/Node' } } },
          },
        },
      },
    };
    const failure = expectRefusal(
      () => downgradeTool(tool, { dialect: DIALECTS['no-combinators'] }),
      'RECURSIVE_REF',
    );
    expect(failure.message).toContain('#/$defs/Node');
  });

  it('refuses a reference into another document', () => {
    expectRefusal(
      () =>
        downgradeTool(
          {
            name: 'probe',
            parameters: { type: 'object', properties: { a: { $ref: 'https://example.com/s.json#/X' } } },
          },
          { dialect: DIALECTS['no-combinators'] },
        ),
      'UNRESOLVABLE_REF',
    );
  });

  it('refuses a dangling local reference', () => {
    expectRefusal(
      () =>
        downgradeTool(
          {
            name: 'probe',
            parameters: { type: 'object', properties: { a: { $ref: '#/$defs/Missing' } }, $defs: {} },
          },
          { dialect: DIALECTS['no-combinators'] },
        ),
      'UNRESOLVABLE_REF',
    );
  });

  it('refuses a plain-name anchor', () => {
    expectRefusal(
      () =>
        downgradeTool(
          { name: 'probe', parameters: { type: 'object', properties: { a: { $ref: '#Mode' } } } },
          { dialect: DIALECTS['no-combinators'] },
        ),
      'UNRESOLVABLE_REF',
    );
  });

  it('refuses a non-string $ref', () => {
    expectRefusal(
      () =>
        downgradeTool(
          { name: 'probe', parameters: { type: 'object', properties: { a: { $ref: 7 } } } },
          { dialect: DIALECTS['no-combinators'] },
        ),
      'UNRESOLVABLE_REF',
    );
  });
});

describe('shapes it does not model', () => {
  it('refuses a keyword it cannot classify instead of dropping it', () => {
    const failure = expectRefusal(
      () =>
        downgradeTool(
          {
            name: 'probe',
            parameters: {
              type: 'object',
              properties: { bag: { type: 'object', patternProperties: { '^x-': { type: 'string' } } } },
            },
          },
          { dialect: DIALECTS['structure-only'] },
        ),
      'UNKNOWN_KEYWORD',
    );
    expect(failure.message).toContain('patternProperties');
  });

  it('refuses an unmodelled keyword even at the root', () => {
    expectRefusal(
      () =>
        downgradeTool(
          { name: 'probe', parameters: { type: 'object', properties: {}, minProperties: 1 } },
          { dialect: DIALECTS['structure-only'] },
        ),
      'UNKNOWN_KEYWORD',
    );
  });

  it('refuses the tuple form of items', () => {
    expectRefusal(
      () =>
        downgradeTool(
          {
            name: 'probe',
            parameters: {
              type: 'object',
              properties: { pair: { type: 'array', items: [{ type: 'string' }, { type: 'integer' }] } },
            },
          },
          { dialect: DIALECTS['structure-only'] },
        ),
      'TUPLE_ITEMS',
    );
  });

  it('refuses a boolean subschema', () => {
    expectRefusal(
      () =>
        downgradeTool(
          { name: 'probe', parameters: { type: 'object', properties: { anything: true } } },
          { dialect: DIALECTS['structure-only'] },
        ),
      'BOOLEAN_SUBSCHEMA',
    );
  });

  it('accepts annotation keywords without complaint', () => {
    const result = downgradeTool(
      {
        name: 'probe',
        parameters: {
          type: 'object',
          title: 'Probe',
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          properties: { a: { type: 'string', default: 'x', examples: ['x'], deprecated: false } },
        },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    expect(result.losses).toEqual([]);
  });
});

describe('tool shapes it refuses', () => {
  it('refuses an unnamed tool', () => {
    expectRefusal(
      () => downgradeTool({ name: '  ', parameters: { type: 'object' } }, { dialect: DIALECTS['structure-only'] }),
      'BAD_TOOL',
    );
  });

  it('refuses parameters that are not a schema object', () => {
    expectRefusal(
      () =>
        downgradeTool(
          { name: 'probe', parameters: null as unknown as SchemaObject },
          { dialect: DIALECTS['structure-only'] },
        ),
      'BAD_TOOL',
    );
  });

  it('refuses a non-object argument schema', () => {
    expectRefusal(
      () => downgradeTool({ name: 'probe', parameters: { type: 'string' } }, { dialect: DIALECTS['structure-only'] }),
      'BAD_TOOL',
    );
  });

  it('accepts an argument schema that omits type but declares properties', () => {
    const result = downgradeTool(
      { name: 'probe', parameters: { properties: { a: { type: 'string' } } } },
      { dialect: DIALECTS['structure-only'] },
    );
    expect(result.safe).toBe(true);
  });
});

describe('unions, where both repairs are wrong in opposite directions', () => {
  const shipTool: ToolSpec = {
    name: 'ship',
    parameters: {
      type: 'object',
      properties: {
        destination: {
          oneOf: [
            {
              type: 'object',
              properties: { kind: { type: 'string', const: 'address' }, street: { type: 'string' } },
              required: ['kind', 'street'],
            },
            {
              type: 'object',
              properties: { kind: { type: 'string', const: 'locker' }, lockerId: { type: 'string' } },
              required: ['kind', 'lockerId'],
            },
          ],
        },
      },
      required: ['destination'],
    },
  };

  it('refuses by default', () => {
    const failure = expectRefusal(
      () => downgradeTool(shipTool, { dialect: DIALECTS['no-combinators'] }),
      'COMBINATOR_AMBIGUOUS',
    );
    expect(failure.message).toContain('widen-union');
    expect(failure.message).toContain('first-branch');
  });

  it('merges the branches under widen-union and proves the widening', () => {
    const result = downgradeTool(shipTool, {
      dialect: DIALECTS['no-combinators'],
      combinators: 'widen-union',
    });
    const loss = result.losses.find((entry) => entry.keyword === 'oneOf');
    expect(loss?.direction).toBe('widening');
    expect(loss?.witness.kind).toBe('widening');
    if (loss?.witness.kind !== 'widening') return;
    expect(accepts(result.tool.parameters, loss.witness.value)).toBe(true);
    expect(accepts(result.original.parameters, loss.witness.value)).toBe(false);
  });

  it('keeps branch 0 under first-branch and proves the narrowing', () => {
    const result = downgradeTool(shipTool, {
      dialect: DIALECTS['no-combinators'],
      combinators: 'first-branch',
    });
    const loss = result.losses.find((entry) => entry.keyword === 'oneOf');
    expect(loss?.direction).toBe('narrowing');
    expect(loss?.residualEnforced).toBe(false);
    expect(loss?.witness.kind).toBe('narrowing');
    if (loss?.witness.kind !== 'narrowing') return;
    // The call was legal and is now unrepresentable, which no runtime check can undo.
    expect(accepts(result.original.parameters, loss.witness.value)).toBe(true);
    expect(accepts(result.tool.parameters, loss.witness.value)).toBe(false);
  });

  it('calls a first-branch-only downgrade safe, because nothing was widened', () => {
    const result = downgradeTool(shipTool, {
      dialect: DIALECTS['no-combinators'],
      combinators: 'first-branch',
    });
    expect(result.safe).toBe(true);
    expect(result.losses.length).toBeGreaterThan(0);
  });

  it('handles anyOf the same way', () => {
    const tool: ToolSpec = {
      name: 'probe',
      parameters: {
        type: 'object',
        properties: {
          target: {
            anyOf: [
              { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
              { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
            ],
          },
        },
        required: ['target'],
      },
    };
    expectRefusal(() => downgradeTool(tool, { dialect: DIALECTS['no-combinators'] }), 'COMBINATOR_AMBIGUOUS');
    const widened = downgradeTool(tool, {
      dialect: DIALECTS['no-combinators'],
      combinators: 'widen-union',
    });
    const loss = widened.losses.find((entry) => entry.keyword === 'anyOf');
    expect(loss?.witness.kind).toBe('widening');
  });

  it('keeps a union untouched when the dialect can express it', () => {
    const dialect = createDialect('with-oneof', {
      keywords: ['type', 'properties', 'required', 'const', 'oneOf'],
    });
    const result = downgradeTool(shipTool, { dialect });
    expect(result.losses).toEqual([]);
  });
});

describe('enums larger than the target accepts', () => {
  const many = Array.from({ length: 70 }, (_unused, index) => `region_${index}`);
  const tool: ToolSpec = {
    name: 'probe',
    parameters: { type: 'object', properties: { region: { type: 'string', enum: many } } },
  };

  it('refuses to truncate by default', () => {
    const failure = expectRefusal(
      () => downgradeTool(tool, { dialect: DIALECTS['openapi-subset'] }),
      'ENUM_OVERFLOW',
    );
    expect(failure.message).toContain('70');
  });

  it('truncates on request and records a narrowing', () => {
    const result = downgradeTool(tool, { dialect: DIALECTS['openapi-subset'], enumOverflow: 'truncate' });
    const loss = result.losses.find((entry) => entry.keyword === 'enum');
    expect(loss?.direction).toBe('narrowing');
    expect(loss?.residualEnforced).toBe(false);
    const properties = result.tool.parameters['properties'] as SchemaObject;
    expect((properties['region'] as SchemaObject)['enum']).toHaveLength(64);
  });

  it('proves the truncation with a value that was legal before', () => {
    const result = downgradeTool(tool, { dialect: DIALECTS['openapi-subset'], enumOverflow: 'truncate' });
    const loss = result.losses.find((entry) => entry.keyword === 'enum');
    expect(loss?.witness.kind).toBe('narrowing');
    if (loss?.witness.kind !== 'narrowing') return;
    expect(accepts(result.original.parameters, loss.witness.value)).toBe(true);
    expect(accepts(result.tool.parameters, loss.witness.value)).toBe(false);
  });

  it('leaves an enum at exactly the cap alone', () => {
    const exact = Array.from({ length: 64 }, (_unused, index) => `r${index}`);
    const result = downgradeTool(
      { name: 'probe', parameters: { type: 'object', properties: { region: { type: 'string', enum: exact } } } },
      { dialect: DIALECTS['openapi-subset'] },
    );
    expect(result.losses).toEqual([]);
  });
});

describe('schemas deeper than the target accepts', () => {
  function nest(levels: number): SchemaObject {
    let node: SchemaObject = {
      type: 'object',
      properties: { secret: { type: 'string' } },
      required: ['secret'],
      additionalProperties: false,
    };
    for (let i = 0; i < levels; i += 1) {
      node = { type: 'object', properties: { child: node } };
    }
    return node;
  }

  it('refuses to delete a subtree by default', () => {
    const failure = expectRefusal(
      () => downgradeTool({ name: 'deep', parameters: nest(6) }, { dialect: DIALECTS['structure-only'] }),
      'DEPTH_OVERFLOW',
    );
    expect(failure.message).toContain('collapse');
  });

  it('collapses on request and records the whole subtree as widened', () => {
    const result = downgradeTool(
      { name: 'deep', parameters: nest(6) },
      { dialect: DIALECTS['structure-only'], depthOverflow: 'collapse' },
    );
    const loss = result.losses.find((entry) => entry.keyword === '$depth');
    expect(loss?.direction).toBe('widening');
    expect(loss?.instancePath).toBe('/child/child/child/child/child/child');
    expect(loss?.witness.kind).toBe('widening');
  });

  it('leaves a schema inside the cap alone', () => {
    const result = downgradeTool(
      { name: 'shallow', parameters: nest(3) },
      { dialect: DIALECTS['structure-only'] },
    );
    expect(result.losses.some((entry) => entry.keyword === '$depth')).toBe(false);
  });
});

describe('conjunctions that cannot be merged', () => {
  it('tightens numeric bounds to the stricter side', () => {
    expect(mergeSchemas([{ minimum: 1 }, { minimum: 5 }], 'here')).toEqual({ minimum: 5 });
    expect(mergeSchemas([{ maximum: 10 }, { maximum: 3 }], 'here')).toEqual({ maximum: 3 });
  });

  it('unions required lists', () => {
    expect(mergeSchemas([{ required: ['a'] }, { required: ['b', 'a'] }], 'here')).toEqual({
      required: ['a', 'b'],
    });
  });

  it('intersects enums', () => {
    expect(mergeSchemas([{ enum: ['a', 'b'] }, { enum: ['b', 'c'] }], 'here')).toEqual({ enum: ['b'] });
  });

  it('refuses an enum intersection that is empty', () => {
    expectRefusal(() => mergeSchemas([{ enum: ['a'] }, { enum: ['b'] }], 'here'), 'MERGE_CONFLICT');
  });

  it('refuses two different patterns rather than choosing one', () => {
    expectRefusal(() => mergeSchemas([{ pattern: '^a' }, { pattern: '^b' }], 'here'), 'MERGE_CONFLICT');
  });

  it('refuses two different types', () => {
    expectRefusal(() => mergeSchemas([{ type: 'string' }, { type: 'number' }], 'here'), 'MERGE_CONFLICT');
  });

  it('refuses a closed branch combined with a branch that adds properties', () => {
    expectRefusal(
      () =>
        mergeSchemas(
          [
            { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false },
            { type: 'object', properties: { b: { type: 'string' } } },
          ],
          'here',
        ),
      'MERGE_CONFLICT',
    );
  });

  it('surfaces an unsatisfiable allOf as a refusal, not as a downgrade', () => {
    expectRefusal(
      () =>
        downgradeTool(
          {
            name: 'probe',
            parameters: {
              type: 'object',
              properties: {
                code: { allOf: [{ type: 'string', enum: ['a'] }, { type: 'string', enum: ['b'] }] },
              },
            },
          },
          { dialect: DIALECTS['structure-only'] },
        ),
      'MERGE_CONFLICT',
    );
  });
});

describe('dialect descriptions it refuses to build', () => {
  it('refuses a dialect with no name', () => {
    expect(() => createDialect('', { keywords: ['type', 'properties'] })).toThrow(DialectError);
  });

  it('refuses a dialect that cannot describe an object', () => {
    expect(() => createDialect('broken', { keywords: ['type', 'enum'] })).toThrow(DialectError);
  });

  it('refuses a dialect listing a keyword this module does not model', () => {
    expect(() => createDialect('broken', { keywords: ['type', 'properties', 'contains'] })).toThrow(
      DialectError,
    );
  });

  it('refuses a nonsensical enum cap', () => {
    expect(() => createDialect('broken', { keywords: ['type', 'properties'], maxEnumSize: 0 })).toThrow(
      DialectError,
    );
  });

  it('refuses a nonsensical depth cap', () => {
    expect(() => createDialect('broken', { keywords: ['type', 'properties'], maxDepth: 0 })).toThrow(
      DialectError,
    );
  });
});
