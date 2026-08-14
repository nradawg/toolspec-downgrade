import { describe, expect, it } from 'vitest';
import {
  accepts,
  DIALECTS,
  downgradeTool,
  type SchemaObject,
  synthesize,
  type ToolSpec,
  validate,
} from '../src/index.js';

const bookingTool: ToolSpec = {
  name: 'book_room',
  parameters: {
    type: 'object',
    properties: {
      room: { type: 'string', enum: ['standard', 'suite'] },
      nights: { type: 'integer', minimum: 1, maximum: 14 },
      guest: { type: 'string', minLength: 2 },
    },
    required: ['room', 'nights'],
    additionalProperties: false,
  },
};

describe('the residual validator tells the two failures apart', () => {
  const result = downgradeTool(bookingTool, { dialect: DIALECTS['structure-only'] });

  it('passes arguments that satisfy the original contract', () => {
    expect(result.residual.check({ room: 'suite', nights: 3 })).toEqual({ ok: true });
  });

  it('blames the schema when the degraded copy never stated the rule', () => {
    const verdict = result.residual.check({ room: 'sweet', nights: 3 });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.violations).toHaveLength(1);
    expect(verdict.violations[0]?.keyword).toBe('enum');
    expect(verdict.violations[0]?.attribution).toBe('unenforced-by-degraded');
  });

  it('blames the model when the degraded copy did state the rule', () => {
    const verdict = result.residual.check({ room: 'suite', nights: 'three' });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.violations[0]?.keyword).toBe('type');
    expect(verdict.violations[0]?.attribution).toBe('shown-and-ignored');
  });

  it('attributes each violation separately within one call', () => {
    const verdict = result.residual.check({ room: 'sweet', nights: 'three' });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    const byKeyword = Object.fromEntries(
      verdict.violations.map((item) => [item.keyword, item.attribution]),
    );
    expect(byKeyword['enum']).toBe('unenforced-by-degraded');
    expect(byKeyword['type']).toBe('shown-and-ignored');
  });

  it('catches an invented property that survived the downgrade', () => {
    const verdict = result.residual.check({ room: 'suite', nights: 3, urgency: 'high' });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.violations[0]?.keyword).toBe('additionalProperties');
    expect(verdict.violations[0]?.instancePath).toBe('/urgency');
    expect(verdict.violations[0]?.attribution).toBe('unenforced-by-degraded');
  });

  it('catches a missing required property that the degraded copy stopped requiring', () => {
    const verdict = result.residual.check({ room: 'suite' });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.violations[0]?.attribution).toBe('unenforced-by-degraded');
  });

  it('blames the model when the dialect kept the enum', () => {
    const richer = downgradeTool(bookingTool, { dialect: DIALECTS['openapi-subset'] });
    const verdict = richer.residual.check({ room: 'sweet', nights: 3 });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.violations[0]?.attribution).toBe('shown-and-ignored');
  });

  it('writes violation messages as full sentences naming the value seen', () => {
    const verdict = result.residual.check({ room: 'sweet', nights: 3 });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.violations[0]?.message).toContain('"sweet"');
    expect(verdict.violations[0]?.message.endsWith('.')).toBe(true);
  });
});

describe('witnesses are built for constraints on properties a minimal call omits', () => {
  it('materialises the whole path down to an optional nested property', () => {
    const result = downgradeTool(
      {
        name: 'deep',
        parameters: {
          type: 'object',
          properties: {
            filter: {
              type: 'object',
              properties: {
                window: {
                  type: 'object',
                  properties: { unit: { type: 'string', enum: ['day', 'week'] } },
                },
              },
            },
          },
        },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    const loss = result.losses[0];
    expect(loss?.instancePath).toBe('/filter/window/unit');
    expect(loss?.witness.kind).toBe('widening');
    if (loss?.witness.kind !== 'widening') return;
    expect(loss.witness.value).toEqual({ filter: { window: { unit: '__not_in_enum__' } } });
  });

  it('materialises an array element for a constraint on items', () => {
    const result = downgradeTool(
      {
        name: 'deep',
        parameters: {
          type: 'object',
          properties: {
            rows: { type: 'array', items: { type: 'object', properties: { code: { type: 'string', minLength: 3 } } } },
          },
        },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    const loss = result.losses[0];
    expect(loss?.instancePath).toBe('/rows/[]/code');
    expect(loss?.witness.kind).toBe('widening');
    if (loss?.witness.kind !== 'widening') return;
    expect(loss.witness.value).toEqual({ rows: [{ code: 'xx' }] });
  });

  it('breaks an additionalProperties subschema with a value of the wrong type', () => {
    const result = downgradeTool(
      {
        name: 'bag',
        parameters: { type: 'object', properties: {}, additionalProperties: { type: 'string' } },
      },
      { dialect: DIALECTS['structure-only'] },
    );
    const loss = result.losses[0];
    expect(loss?.keyword).toBe('additionalProperties');
    expect(loss?.witness.kind).toBe('widening');
    if (loss?.witness.kind !== 'widening') return;
    expect(loss.witness.value).toEqual({ unexpected_property: 12345 });
  });

  it('says so, rather than inventing one, when it cannot build a witness', () => {
    const result = downgradeTool(
      { name: 'blob', parameters: { type: 'object', properties: { data: { type: 'string', format: 'byte' } } } },
      { dialect: DIALECTS['structure-only'] },
    );
    const loss = result.losses[0];
    expect(loss?.keyword).toBe('format');
    expect(loss?.residualEnforced).toBe(false);
    expect(loss?.witness.kind).toBe('unavailable');
    if (loss?.witness.kind !== 'unavailable') return;
    expect(loss.witness.reason).toContain('by hand');
  });

  it('never returns a widening witness the degraded schema rejects', () => {
    const corpus: ToolSpec[] = [
      bookingTool,
      {
        name: 'complex',
        parameters: {
          type: 'object',
          properties: {
            code: { type: 'string', pattern: '^[A-Z]{3}$', default: 'ABC' },
            when: { type: 'string', format: 'date-time' },
            score: { type: 'number', minimum: 0, maximum: 1, multipleOf: 0.25 },
            labels: { type: 'array', items: { type: 'string', enum: ['a', 'b', 'c'] }, minItems: 1, maxItems: 2 },
            never: { type: 'string', not: { const: 'nope' } },
          },
          required: ['code'],
          additionalProperties: false,
        },
      },
    ];
    for (const tool of corpus) {
      const result = downgradeTool(tool, { dialect: DIALECTS['structure-only'] });
      expect(result.losses.length).toBeGreaterThan(0);
      for (const loss of result.losses) {
        if (loss.witness.kind === 'unavailable') continue;
        expect(accepts(result.tool.parameters, loss.witness.value)).toBe(true);
        expect(accepts(result.original.parameters, loss.witness.value)).toBe(false);
      }
    }
  });

  it('respects a surviving constraint when it grows an array past maxItems', () => {
    const result = downgradeTool(
      {
        name: 'tags',
        parameters: {
          type: 'object',
          properties: {
            tags: { type: 'array', items: { type: 'string' }, maxItems: 2, uniqueItems: true },
          },
        },
      },
      { dialect: DIALECTS['openapi-subset'] },
    );
    const loss = result.losses.find((entry) => entry.keyword === 'maxItems');
    expect(loss?.witness.kind).toBe('widening');
    if (loss?.witness.kind !== 'widening') return;
    const tags = (loss.witness.value as { tags: string[] }).tags;
    expect(tags).toHaveLength(3);
    expect(new Set(tags).size).toBe(3);
  });
});

describe('instance synthesis', () => {
  it('builds an object holding exactly its required properties', () => {
    const made = synthesize({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'integer' } },
      required: ['b'],
    });
    expect(made).toEqual({ ok: true, value: { b: 0 } });
  });

  it('pulls in properties that a required property drags along', () => {
    const made = synthesize({
      type: 'object',
      properties: { amount: { type: 'integer' }, currency: { type: 'string' } },
      required: ['amount'],
      dependentRequired: { amount: ['currency'] },
    });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(Object.keys(made.value as SchemaObject).sort()).toEqual(['amount', 'currency']);
  });

  it('honours a numeric floor and a step at the same time', () => {
    const made = synthesize({ type: 'integer', minimum: 7, multipleOf: 5 });
    expect(made).toEqual({ ok: true, value: 10 });
  });

  it('honours a modelled format', () => {
    const made = synthesize({ type: 'string', format: 'uuid' });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(accepts({ type: 'string', format: 'uuid' }, made.value)).toBe(true);
  });

  it('refuses to invent a string for a pattern it cannot invert', () => {
    const made = synthesize({ type: 'string', pattern: '^ORD-[0-9]{6}$' });
    expect(made.ok).toBe(false);
    if (made.ok) return;
    expect(made.reason).toContain('no default or example');
  });

  it('uses the author-supplied default when it satisfies the pattern', () => {
    const made = synthesize({ type: 'string', pattern: '^ORD-[0-9]{6}$', default: 'ORD-000123' });
    expect(made).toEqual({ ok: true, value: 'ORD-000123' });
  });

  it('uses an example when there is no default', () => {
    const made = synthesize({ type: 'string', pattern: '^ORD-[0-9]{6}$', examples: ['ORD-999999'] });
    expect(made).toEqual({ ok: true, value: 'ORD-999999' });
  });

  it('draws distinct array members from an element enum', () => {
    const made = synthesize({
      type: 'array',
      items: { enum: ['a', 'b', 'c'] },
      minItems: 3,
      uniqueItems: true,
    });
    expect(made).toEqual({ ok: true, value: ['a', 'b', 'c'] });
  });

  it('refuses when distinct members are required and none can be varied', () => {
    const made = synthesize({
      type: 'array',
      items: { type: 'object', properties: { a: { type: 'string' } } },
      minItems: 2,
      uniqueItems: true,
    });
    expect(made.ok).toBe(false);
  });

  it('refuses an object that requires a property it also forbids', () => {
    const made = synthesize({ type: 'object', properties: {}, required: ['ghost'], additionalProperties: false });
    expect(made.ok).toBe(false);
    if (made.ok) return;
    expect(made.reason).toContain('no instance of it exists');
  });

  it('picks a branch of a union that satisfies the whole subschema', () => {
    const schema: SchemaObject = {
      oneOf: [
        { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
        { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] },
      ],
    };
    const made = synthesize(schema);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(accepts(schema, made.value)).toBe(true);
  });

  it('avoids a value the schema forbids outright', () => {
    const made = synthesize({ type: 'string', not: { const: 'x' } });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.value).not.toBe('x');
  });
});

describe('the validator underneath', () => {
  it('accepts any member of a type union', () => {
    expect(accepts({ type: ['string', 'null'] }, null)).toBe(true);
    expect(accepts({ type: ['string', 'null'] }, 'x')).toBe(true);
    expect(accepts({ type: ['string', 'null'] }, 3)).toBe(false);
  });

  it('separates integer from number', () => {
    expect(accepts({ type: 'integer' }, 3.5)).toBe(false);
    expect(accepts({ type: 'number' }, 3.5)).toBe(true);
  });

  it('stops after a type mismatch instead of piling on derived complaints', () => {
    const failures = validate({ type: 'string', minLength: 5, pattern: '^a' }, 42);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.keyword).toBe('type');
  });

  it('compares enum members structurally', () => {
    expect(accepts({ enum: [{ a: [1, 2] }] }, { a: [1, 2] })).toBe(true);
    expect(accepts({ enum: [{ a: [1, 2] }] }, { a: [2, 1] })).toBe(false);
  });

  it('finds duplicate array members by value', () => {
    const failures = validate({ type: 'array', uniqueItems: true }, [{ a: 1 }, { a: 1 }]);
    expect(failures[0]?.keyword).toBe('uniqueItems');
  });

  it('requires exactly one match under oneOf', () => {
    const schema: SchemaObject = { oneOf: [{ type: 'string' }, { type: 'string', minLength: 1 }] };
    const failures = validate(schema, 'x');
    expect(failures[0]?.keyword).toBe('oneOf');
    expect(failures[0]?.message).toContain('exactly one');
  });

  it('checks the formats it models and ignores the ones it does not', () => {
    expect(accepts({ type: 'string', format: 'uuid' }, 'not-a-uuid')).toBe(false);
    expect(accepts({ type: 'string', format: 'date-time' }, '2020-01-02T03:04:05Z')).toBe(true);
    expect(accepts({ type: 'string', format: 'byte' }, 'anything at all')).toBe(true);
  });

  it('reports a dependent property by the name that triggered it', () => {
    const failures = validate({ dependentRequired: { amount: ['currency'] } }, { amount: 1 });
    expect(failures[0]?.message).toContain('"amount"');
    expect(failures[0]?.message).toContain('currency');
  });

  it('refuses to run against a schema that still holds a reference', () => {
    expect(() => validate({ $ref: '#/$defs/X' }, {})).toThrow(/inlined before any analysis/);
  });

  it('escapes JSON Pointer tokens in the paths it reports', () => {
    const failures = validate(
      { type: 'object', properties: { 'a/b': { type: 'string' } } },
      { 'a/b': 1 },
    );
    expect(failures[0]?.instancePath).toBe('/a~1b');
  });
});
