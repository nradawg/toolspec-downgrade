/**
 * A target dialect is described by what it ACCEPTS, never by what it rejects.
 *
 * Describing a provider by its reject list is how the silent widening starts: a
 * reject list is written from whatever the integration happened to trip over, so
 * every keyword nobody has tried yet is treated as supported and passes through
 * unexamined. An accept list makes the unknown case loud instead of quiet.
 */

import { ASSERTION_KEYWORDS } from './validate.js';

export interface Dialect {
  readonly name: string;
  /** Every schema keyword the target provider is known to honour. */
  readonly keywords: ReadonlySet<string>;
  /** Largest enum the target will accept, or null when there is no published cap. */
  readonly maxEnumSize: number | null;
  /**
   * Deepest schema nesting the target will accept, counted with the tool's parameter
   * object at depth 0, or null when there is no published cap.
   */
  readonly maxDepth: number | null;
}

export interface DialectInit {
  readonly keywords: readonly string[];
  readonly maxEnumSize?: number | null;
  readonly maxDepth?: number | null;
}

export class DialectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DialectError';
  }
}

/**
 * Build a dialect, rejecting descriptions that cannot express a tool at all.
 *
 * A dialect without `type` and `properties` cannot describe an argument object, so
 * every tool downgraded into it would collapse to "any JSON object" while the report
 * cheerfully listed the individual keywords lost. That report would be true and
 * useless, and the caller is better served by finding out here.
 */
export function createDialect(name: string, init: DialectInit): Dialect {
  if (name.trim() === '') {
    throw new DialectError(
      'A dialect needs a non-empty name because the name is what every loss record and error message uses to ' +
        'identify the target provider. Pass something a reader would recognise, for example the provider and the ' +
        'API version you tested against.',
    );
  }
  const keywords = new Set(init.keywords);
  for (const keyword of keywords) {
    if (!ASSERTION_KEYWORDS.has(keyword) && keyword !== 'description') {
      throw new DialectError(
        `The dialect ${JSON.stringify(name)} lists ${JSON.stringify(keyword)} as supported, but this module does not ` +
          'model that keyword and therefore cannot tell whether keeping it preserves, widens, or narrows the accepted ' +
          'set. Remove it from the dialect, or open an issue asking for the keyword to be modelled. The modelled ' +
          `keywords are: ${[...ASSERTION_KEYWORDS].sort().join(', ')}, description.`,
      );
    }
  }
  for (const required of ['type', 'properties'] as const) {
    if (!keywords.has(required)) {
      throw new DialectError(
        `The dialect ${JSON.stringify(name)} does not accept ${JSON.stringify(required)}, so it cannot describe a tool ` +
          'argument object at all. Downgrading into it would produce a schema meaning "any JSON object whatsoever" and ' +
          'a loss report listing every constraint in the tool, which is accurate and worthless. Use a dialect that ' +
          'accepts at least type and properties, or send this tool to a different provider.',
      );
    }
  }
  const maxEnumSize = init.maxEnumSize ?? null;
  if (maxEnumSize !== null && (!Number.isInteger(maxEnumSize) || maxEnumSize < 1)) {
    throw new DialectError(
      `The dialect ${JSON.stringify(name)} declares maxEnumSize ${maxEnumSize}, which is not a positive integer. A cap ` +
        'below one would forbid every enum, which is a statement that the dialect has no enum support at all: drop ' +
        '"enum" from the keyword list instead.',
    );
  }
  const maxDepth = init.maxDepth ?? null;
  if (maxDepth !== null && (!Number.isInteger(maxDepth) || maxDepth < 1)) {
    throw new DialectError(
      `The dialect ${JSON.stringify(name)} declares maxDepth ${maxDepth}, which is not a positive integer. The tool ` +
        'argument object itself sits at depth 0, so a cap below one leaves no room for a single property schema.',
    );
  }
  return { name, keywords, maxEnumSize, maxDepth };
}

/**
 * Three reference points along the capability gradient. They are shapes commonly
 * met in the wild, not claims about any particular vendor's current API: describe
 * your own target with `createDialect` once you have tested what it accepts.
 */
export const DIALECTS: {
  readonly 'structure-only': Dialect;
  readonly 'openapi-subset': Dialect;
  readonly 'no-combinators': Dialect;
} = {
  /** Structure and nothing else: the shape survives, every value constraint dies. */
  'structure-only': createDialect('structure-only', {
    keywords: ['type', 'properties', 'items', 'description'],
    maxDepth: 5,
  }),

  /** A common OpenAPI-flavoured subset: enums and ranges survive, combinators and refs do not. */
  'openapi-subset': createDialect('openapi-subset', {
    keywords: [
      'type',
      'properties',
      'required',
      'items',
      'enum',
      'description',
      'format',
      'minimum',
      'maximum',
    ],
    maxEnumSize: 64,
    maxDepth: 5,
  }),

  /** Nearly complete: only combinators, references, and negation are missing. */
  'no-combinators': createDialect('no-combinators', {
    keywords: [
      'type',
      'properties',
      'required',
      'additionalProperties',
      'items',
      'enum',
      'const',
      'description',
      'format',
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'multipleOf',
      'minLength',
      'maxLength',
      'pattern',
      'minItems',
      'maxItems',
      'uniqueItems',
      'dependentRequired',
    ],
    maxEnumSize: 500,
    maxDepth: 8,
  }),
};
