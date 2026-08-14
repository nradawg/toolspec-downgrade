/**
 * The rewriter, the loss ledger, and the residual validator.
 *
 * The whole file is organised around one fact: removing a keyword from a schema can
 * only grow the set of arguments the schema accepts. A rewriter that "makes the
 * schema fit the provider" is therefore a machine for widening contracts, and the
 * only defensible version of it is one that measures the widening, proves it, and
 * refuses whenever the correct rewrite is a matter of opinion.
 */

import { type Dialect } from './dialect.js';
import {
  ANNOTATION_KEYWORDS,
  ASSERTION_KEYWORDS,
  CONTAINER_KEYWORDS,
  cloneJson,
  deepEqual,
  isSchemaObject,
  MODELLED_FORMATS,
  type SchemaObject,
  validate,
  type Violation,
} from './validate.js';
import { buildWitness, type LossSeed, type PathSeg, renderPath, type Witness } from './witness.js';

export type DowngradeErrorCode =
  | 'BAD_TOOL'
  | 'RECURSIVE_REF'
  | 'UNRESOLVABLE_REF'
  | 'UNKNOWN_KEYWORD'
  | 'BOOLEAN_SUBSCHEMA'
  | 'TUPLE_ITEMS'
  | 'COMBINATOR_AMBIGUOUS'
  | 'MERGE_CONFLICT'
  | 'ENUM_OVERFLOW'
  | 'DEPTH_OVERFLOW';

export class DowngradeError extends Error {
  readonly code: DowngradeErrorCode;

  constructor(code: DowngradeErrorCode, message: string) {
    super(message);
    this.name = 'DowngradeError';
    this.code = code;
  }
}

export interface ToolSpec {
  readonly name: string;
  readonly description?: string;
  /** A JSON Schema describing the argument object. */
  readonly parameters: SchemaObject;
}

export interface DowngradeOptions {
  readonly dialect: Dialect;
  /**
   * What to do when the source uses oneOf or anyOf and the dialect cannot express it.
   * Defaults to 'refuse' because both repairs change behaviour in opposite directions.
   */
  readonly combinators?: 'refuse' | 'widen-union' | 'first-branch';
  /** What to do when an enum has more members than the dialect accepts. Defaults to 'refuse'. */
  readonly enumOverflow?: 'refuse' | 'truncate';
  /** What to do when the schema nests deeper than the dialect accepts. Defaults to 'refuse'. */
  readonly depthOverflow?: 'refuse' | 'collapse';
  /**
   * Restate each lost constraint in the surviving `description` so the model at least
   * reads it. Prose is not enforcement, and this never changes what the schema accepts.
   * Defaults to true when the dialect accepts descriptions.
   */
  readonly carryLostConstraintsInDescription?: boolean;
}

export interface ConstraintLoss {
  /** Where the constraint applied, in the argument object. Array traversal is written `[]`. */
  readonly instancePath: string;
  /** Where the constraint was written, in the original schema document. */
  readonly schemaPath: string;
  readonly keyword: string;
  /** 'widening' means the degraded schema accepts more; 'narrowing' means it accepts less. */
  readonly direction: 'widening' | 'narrowing';
  readonly reason: string;
  readonly consequence: string;
  /** Whether the residual validator can re-enforce this constraint on incoming arguments. */
  readonly residualEnforced: boolean;
  readonly witness: Witness;
}

export type ViolationAttribution = 'unenforced-by-degraded' | 'shown-and-ignored';

export interface AttributedViolation extends Violation {
  readonly attribution: ViolationAttribution;
}

export type ResidualVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly violations: readonly AttributedViolation[] };

export interface Residual {
  /**
   * Validate arguments against the original contract and say, for each failure,
   * whether the degraded schema also forbade it.
   */
  check(args: unknown): ResidualVerdict;
}

export interface DowngradeResult {
  /** The tool as rewritten for the target dialect. */
  readonly tool: ToolSpec;
  /** The tool as written, with references inlined. This is the contract the handler expects. */
  readonly original: ToolSpec;
  readonly losses: readonly ConstraintLoss[];
  /** True when nothing was silently widened. Narrowing losses may still be present. */
  readonly safe: boolean;
  readonly residual: Residual;
}

interface ResolvedOptions {
  readonly combinators: 'refuse' | 'widen-union' | 'first-branch';
  readonly enumOverflow: 'refuse' | 'truncate';
  readonly depthOverflow: 'refuse' | 'collapse';
  readonly carryDescription: boolean;
}

interface Ctx {
  readonly dialect: Dialect;
  readonly options: ResolvedOptions;
  readonly seeds: LossSeed[];
  readonly origins: WeakMap<object, string>;
}

// ---------------------------------------------------------------------------
// Reference inlining
// ---------------------------------------------------------------------------

function escapeToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapeToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolvePointer(root: SchemaObject, ref: string): SchemaObject {
  if (!ref.startsWith('#')) {
    throw new DowngradeError(
      'UNRESOLVABLE_REF',
      `The reference ${JSON.stringify(ref)} points outside this schema document. This module never fetches remote ` +
        'schemas, because a downgrade computed against a document that can change underneath it is a loss report with ' +
        'an expiry date nobody tracks. Bundle the referenced schema into $defs and point the reference at it.',
    );
  }
  const body = ref.slice(1);
  if (body === '' || body === '/') return root;
  if (!body.startsWith('/')) {
    throw new DowngradeError(
      'UNRESOLVABLE_REF',
      `The reference ${JSON.stringify(ref)} uses a plain-name anchor, which this module does not resolve. Rewrite it ` +
        'as a JSON Pointer such as "#/$defs/Name".',
    );
  }
  let node: unknown = root;
  for (const raw of body.slice(1).split('/')) {
    const token = unescapeToken(raw);
    if (!isSchemaObject(node) || !Object.prototype.hasOwnProperty.call(node, token)) {
      throw new DowngradeError(
        'UNRESOLVABLE_REF',
        `The reference ${JSON.stringify(ref)} does not resolve: no value exists at the segment ${JSON.stringify(token)}. ` +
          'A dangling reference means the schema you are downgrading is not the schema the provider would have seen, ' +
          'so every loss computed from it would be wrong. Fix the reference or remove it.',
      );
    }
    node = node[token];
  }
  if (!isSchemaObject(node)) {
    throw new DowngradeError(
      'UNRESOLVABLE_REF',
      `The reference ${JSON.stringify(ref)} resolves to a value that is not a schema object. Only object-form ` +
        'subschemas are supported.',
    );
  }
  return node;
}

const CHILD_SCHEMA_KEYWORDS = ['additionalProperties', 'items', 'not'] as const;
const CHILD_SCHEMA_LISTS = ['oneOf', 'anyOf', 'allOf'] as const;

/**
 * Inline every reference so that each use site owns its own copy of the subschema.
 *
 * Inlining happens even when the target dialect supports $ref, and that is the point.
 * A shared definition cannot record a per-use-site loss: if `#/$defs/Mode` carries an
 * enum used by three properties, a report that says "enum lost at #/$defs/Mode" gives
 * the reader one entry, one path, and no way to key a runtime check on the arguments
 * that actually arrive. Three copies give three instance paths and three witnesses.
 */
function inlineNode(
  node: SchemaObject,
  root: SchemaObject,
  pointer: string,
  stack: readonly string[],
  origins: WeakMap<object, string>,
): SchemaObject {
  const ref = node['$ref'];
  if (ref !== undefined) {
    if (typeof ref !== 'string') {
      throw new DowngradeError(
        'UNRESOLVABLE_REF',
        `The value of $ref at ${pointer} is not a string, so it names nothing. Remove it or replace it with a JSON ` +
          'Pointer such as "#/$defs/Name".',
      );
    }
    if (stack.includes(ref)) {
      throw new DowngradeError(
        'RECURSIVE_REF',
        `The reference chain ${[...stack, ref].join(' -> ')} is recursive, so it cannot be inlined. Unrolling it ` +
          'would mean picking a nesting depth, and every finite choice rejects legal arguments that nest one level ' +
          'deeper, which is a narrowing this module will not perform behind your back. Give the tool a bounded, ' +
          'non-recursive argument shape, or keep it on a provider whose dialect accepts $ref.',
      );
    }
    const target = resolvePointer(root, ref);
    const expanded = inlineNode(target, root, ref, [...stack, ref], origins);
    const siblings: SchemaObject = { ...node };
    delete siblings['$ref'];
    if (Object.keys(siblings).length === 0) {
      origins.set(expanded, ref);
      return expanded;
    }
    const rest = inlineChildren(siblings, root, pointer, stack, origins);
    const merged = mergeSchemas(
      [expanded, rest],
      `the reference ${JSON.stringify(ref)} at ${pointer}, which carries sibling keywords`,
    );
    origins.set(merged, ref);
    return merged;
  }
  const out = inlineChildren(node, root, pointer, stack, origins);
  origins.set(out, pointer);
  return out;
}

function inlineChildren(
  node: SchemaObject,
  root: SchemaObject,
  pointer: string,
  stack: readonly string[],
  origins: WeakMap<object, string>,
): SchemaObject {
  const out: SchemaObject = {};
  for (const [keyword, value] of Object.entries(node)) {
    if (CONTAINER_KEYWORDS.has(keyword)) continue;
    if (keyword === 'properties' && isSchemaObject(value)) {
      const properties: SchemaObject = {};
      for (const [name, sub] of Object.entries(value)) {
        properties[name] = isSchemaObject(sub)
          ? inlineNode(sub, root, `${pointer}/properties/${escapeToken(name)}`, stack, origins)
          : sub;
      }
      out['properties'] = properties;
      continue;
    }
    if ((CHILD_SCHEMA_KEYWORDS as readonly string[]).includes(keyword) && isSchemaObject(value)) {
      out[keyword] = inlineNode(value, root, `${pointer}/${keyword}`, stack, origins);
      continue;
    }
    if ((CHILD_SCHEMA_LISTS as readonly string[]).includes(keyword) && Array.isArray(value)) {
      out[keyword] = value.map((branch, index) =>
        isSchemaObject(branch) ? inlineNode(branch, root, `${pointer}/${keyword}/${index}`, stack, origins) : branch,
      );
      continue;
    }
    out[keyword] = cloneJson(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Conjunction merging, used for allOf and for $ref siblings
// ---------------------------------------------------------------------------

const NUMERIC_MAX_WINS: readonly string[] = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems'];
const NUMERIC_MIN_WINS: readonly string[] = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems'];

/**
 * Merge subschemas that all have to hold at once.
 *
 * Where the conjunction has one obvious answer this computes it exactly: bounds take
 * the tighter side, required lists union, enums intersect. Where it does not, it
 * refuses. Picking a winner between two different patterns is not a merge, it is a
 * coin flip recorded as a fact.
 */
export function mergeSchemas(branches: readonly SchemaObject[], where: string): SchemaObject {
  assertNoClosedBranch(branches, where);
  const out: SchemaObject = {};
  const seen = new Map<string, unknown[]>();
  for (const branch of branches) {
    for (const [keyword, value] of Object.entries(branch)) {
      const bucket = seen.get(keyword);
      if (bucket === undefined) seen.set(keyword, [value]);
      else bucket.push(value);
    }
  }

  for (const [keyword, values] of seen) {
    const first = values[0];
    if (values.length === 1) {
      out[keyword] = first;
      continue;
    }
    if (ANNOTATION_KEYWORDS.has(keyword)) {
      out[keyword] = first;
      continue;
    }
    if (keyword === 'required') {
      const union = new Set<string>();
      for (const value of values) {
        if (Array.isArray(value)) for (const name of value) if (typeof name === 'string') union.add(name);
      }
      out['required'] = [...union];
      continue;
    }
    if (keyword === 'properties') {
      const merged: SchemaObject = {};
      for (const value of values) {
        if (!isSchemaObject(value)) continue;
        for (const [name, sub] of Object.entries(value)) {
          const existing = merged[name];
          if (existing === undefined) {
            merged[name] = sub;
            continue;
          }
          if (deepEqual(existing, sub)) continue;
          if (isSchemaObject(existing) && isSchemaObject(sub)) {
            merged[name] = mergeSchemas([existing, sub], `${where}, property ${JSON.stringify(name)}`);
            continue;
          }
          throw new DowngradeError(
            'MERGE_CONFLICT',
            `Two subschemas that must both hold at ${where} declare the property ${JSON.stringify(name)} in ` +
              'incompatible forms, so there is no single schema that means the same thing. Rewrite the source so the ' +
              'property is declared once.',
          );
        }
      }
      out['properties'] = merged;
      continue;
    }
    if (keyword === 'enum') {
      let intersection: unknown[] | undefined;
      for (const value of values) {
        if (!Array.isArray(value)) continue;
        intersection =
          intersection === undefined
            ? [...value]
            : intersection.filter((member) => value.some((other) => deepEqual(member, other)));
      }
      if (intersection === undefined || intersection.length === 0) {
        throw new DowngradeError(
          'MERGE_CONFLICT',
          `Two subschemas that must both hold at ${where} declare enums with no value in common, so no argument can ` +
            'satisfy them and every call to this tool would fail. Fix the source schema rather than downgrading it.',
        );
      }
      out['enum'] = intersection;
      continue;
    }
    if (NUMERIC_MAX_WINS.includes(keyword) || NUMERIC_MIN_WINS.includes(keyword)) {
      const numbers = values.filter((value): value is number => typeof value === 'number');
      if (numbers.length === values.length && numbers.length > 0) {
        out[keyword] = NUMERIC_MAX_WINS.includes(keyword) ? Math.max(...numbers) : Math.min(...numbers);
        continue;
      }
    }
    if (keyword === 'uniqueItems') {
      out['uniqueItems'] = values.some((value) => value === true);
      continue;
    }
    if (keyword === 'additionalProperties' && values.some((value) => value === false)) {
      out['additionalProperties'] = false;
      continue;
    }
    if (values.every((value) => deepEqual(value, first))) {
      out[keyword] = first;
      continue;
    }
    throw new DowngradeError(
      'MERGE_CONFLICT',
      `Two subschemas that must both hold at ${where} give different values for ${JSON.stringify(keyword)} ` +
        `(${values.map((value) => JSON.stringify(value)).join(' and ')}). This module will not choose between them, ` +
        'because the choice changes which arguments are legal and nothing in the schema says which one you meant. ' +
        'Express the intended constraint once, on the combined schema.',
    );
  }
  return out;
}

/**
 * A conjunction where one side closes the object and another side adds properties to
 * it accepts nothing at all.
 *
 * This is the single most common broken schema in the wild, because additionalProperties
 * is scoped to the properties written beside it and has never heard of the other
 * branch. Merging it produces a schema that rejects every call, and since the merge is
 * meant to be the lossless step, the failure would surface later as a tool that simply
 * never works. It is caught here instead, and the reader is told where to move the
 * keyword.
 */
function assertNoClosedBranch(branches: readonly SchemaObject[], where: string): void {
  const closed = branches.filter((branch) => branch['additionalProperties'] === false);
  if (closed.length === 0) return;
  const knownToClosed = new Set<string>();
  for (const branch of closed) {
    const properties = branch['properties'];
    if (isSchemaObject(properties)) for (const name of Object.keys(properties)) knownToClosed.add(name);
  }
  for (const branch of branches) {
    if (closed.includes(branch)) continue;
    const properties = branch['properties'];
    if (!isSchemaObject(properties)) continue;
    const unreachable = Object.keys(properties).filter((name) => !knownToClosed.has(name));
    if (unreachable.length === 0) continue;
    throw new DowngradeError(
      'MERGE_CONFLICT',
      `At ${where}, one subschema forbids properties beyond the ones it declares while another declares ` +
        `${unreachable.join(', ')}. The conjunction rejects every one of those properties, so no argument object ` +
        'satisfies it and the tool could never be called successfully. Move additionalProperties onto the combined ' +
        'object, where it can see all of the declared properties at once.',
    );
  }
}

/**
 * Build the widest schema that still accepts every branch of a union.
 *
 * Every step here loses something on purpose. A property that two branches describe
 * differently becomes unconstrained rather than taking one branch's description,
 * because taking a side would reject arguments that the other branch made legal, and
 * a rewrite that both widens and narrows is impossible to reason about afterwards.
 */
function unionBranches(branches: readonly SchemaObject[]): SchemaObject {
  const out: SchemaObject = {};
  const types = new Set<string>();
  for (const branch of branches) {
    const declared = branch['type'];
    if (typeof declared === 'string') types.add(declared);
    else if (Array.isArray(declared)) for (const entry of declared) if (typeof entry === 'string') types.add(entry);
    else types.add('*');
  }
  if (!types.has('*') && types.size === 1) {
    const only = [...types][0];
    if (only !== undefined) out['type'] = only;
  } else if (!types.has('*') && types.size > 1) {
    out['type'] = [...types];
  }

  const properties: SchemaObject = {};
  for (const branch of branches) {
    const branchProperties = branch['properties'];
    if (!isSchemaObject(branchProperties)) continue;
    for (const [name, sub] of Object.entries(branchProperties)) {
      const existing = properties[name];
      if (existing === undefined) properties[name] = sub;
      else if (!deepEqual(existing, sub)) properties[name] = {};
    }
  }
  if (Object.keys(properties).length > 0) out['properties'] = properties;

  let required: string[] | undefined;
  for (const branch of branches) {
    const branchRequired = Array.isArray(branch['required'])
      ? branch['required'].filter((name): name is string => typeof name === 'string')
      : [];
    required =
      required === undefined ? branchRequired : required.filter((name) => branchRequired.includes(name));
  }
  if (required !== undefined && required.length > 0) out['required'] = required;

  return out;
}

// ---------------------------------------------------------------------------
// The rewrite
// ---------------------------------------------------------------------------

const SCALAR_ASSERTIONS: readonly string[] = [
  'minItems',
  'maxItems',
  'uniqueItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'dependentRequired',
];

/**
 * A constraint that already permits everything its type allows is not a loss when it
 * disappears. Reporting it anyway is how a loss report becomes forty entries long and
 * stops being read, which buries the three entries that mattered.
 */
function isVacuous(keyword: string, value: unknown, node: SchemaObject): boolean {
  if (keyword === 'minItems' || keyword === 'minLength') return value === 0;
  if (keyword === 'uniqueItems') return value === false;
  if (keyword === 'multipleOf') return value === 1 && node['type'] === 'integer';
  // An exclusive bound sitting outside an inclusive one on the same node never rejects
  // anything the inclusive one lets through, so losing it costs nothing and the
  // inclusive bound's own record already covers the interesting half.
  if (keyword === 'exclusiveMinimum') {
    const inclusive = node['minimum'];
    return typeof inclusive === 'number' && typeof value === 'number' && inclusive > value;
  }
  if (keyword === 'exclusiveMaximum') {
    const inclusive = node['maximum'];
    return typeof inclusive === 'number' && typeof value === 'number' && inclusive < value;
  }
  if (keyword === 'dependentRequired') {
    if (!isSchemaObject(value)) return true;
    return Object.values(value).every((names) => !Array.isArray(names) || names.length === 0);
  }
  return false;
}

/** An enum listing every value its type can take constrains nothing. */
function coversWholeDomain(values: readonly unknown[], node: SchemaObject): boolean {
  const declared = node['type'];
  if (declared === 'boolean') {
    return values.some((value) => value === true) && values.some((value) => value === false);
  }
  if (declared === 'null') return values.some((value) => value === null);
  return false;
}

function describeConstraint(keyword: string, node: SchemaObject): string {
  const value = node[keyword];
  if (keyword === 'required' && Array.isArray(value)) return `required properties ${value.join(', ')}`;
  if (keyword === 'additionalProperties') return 'no properties beyond those declared';
  if (keyword === 'enum' && Array.isArray(value)) {
    const listed = JSON.stringify(value);
    // A carried description is read by the model, and a thousand-character enum dump
    // costs more attention than the constraint is worth restating.
    return listed.length <= 200 ? `one of ${listed}` : `one of the ${value.length} documented values`;
  }
  if (keyword === 'not') return 'a shape the schema forbids';
  if (keyword === 'items') return 'the declared shape of every array element';
  if (keyword === '$depth') return 'the entire declared shape of this value, which nesting limits forced out';
  if (value === undefined) return keyword;
  return `${keyword} ${JSON.stringify(value)}`;
}

function rewriteNode(node: SchemaObject, path: readonly PathSeg[], depth: number, ctx: Ctx): SchemaObject {
  const schemaPath = ctx.origins.get(node) ?? '#';
  const supports = (keyword: string): boolean => ctx.dialect.keywords.has(keyword);
  const carried: string[] = [];

  const lose = (
    keyword: string,
    direction: 'widening' | 'narrowing',
    reason: string,
    consequence: string,
    residualEnforced: boolean,
    detail?: Readonly<Record<string, unknown>>,
  ): void => {
    const seed: LossSeed = {
      path: [...path],
      schemaPath,
      keyword,
      direction,
      reason,
      consequence,
      residualEnforced,
      node,
      ...(detail === undefined ? {} : { detail }),
    };
    ctx.seeds.push(seed);
    if (direction === 'widening') carried.push(describeConstraint(keyword, node));
  };

  assertKnownKeywords(node, schemaPath, ctx);

  const maxDepth = ctx.dialect.maxDepth;
  if (maxDepth !== null && depth > maxDepth) {
    if (ctx.options.depthOverflow === 'refuse') {
      throw new DowngradeError(
        'DEPTH_OVERFLOW',
        `The schema at ${schemaPath} nests ${depth} level(s) deep and the dialect ${JSON.stringify(ctx.dialect.name)} ` +
          `accepts at most ${maxDepth}. The only rewrite available is to replace the whole subtree with an ` +
          'unconstrained value, which does not downgrade the contract so much as delete it. Flatten the argument ' +
          'shape, or pass depthOverflow: \'collapse\' to accept the deletion and receive it as a reported widening.',
      );
    }
    lose(
      '$depth',
      'widening',
      `the subtree sits at depth ${depth} and the dialect accepts at most ${maxDepth}`,
      'Every constraint below this point is gone, including the shape of the object itself, so the handler can be ' +
        'called with arbitrary content here.',
      true,
    );
    const collapsed: SchemaObject = {};
    const declared = node['type'];
    if (typeof declared === 'string') collapsed['type'] = declared;
    return finish(collapsed, node, carried, ctx, supports);
  }

  // allOf is a conjunction, so merging it is the one rewrite that is exactly
  // equivalent when it succeeds at all.
  const allOf = node['allOf'];
  if (Array.isArray(allOf) && !supports('allOf')) {
    const siblings: SchemaObject = { ...node };
    delete siblings['allOf'];
    const merged = mergeSchemas(
      [...allOf.filter(isSchemaObject), siblings],
      `the allOf at ${schemaPath}`,
    );
    ctx.origins.set(merged, schemaPath);
    return rewriteNode(merged, path, depth, ctx);
  }

  const unionKeyword = Array.isArray(node['oneOf'])
    ? 'oneOf'
    : Array.isArray(node['anyOf'])
      ? 'anyOf'
      : undefined;
  if (unionKeyword !== undefined && !supports(unionKeyword)) {
    const raw = node[unionKeyword];
    const branches = Array.isArray(raw) ? raw.filter(isSchemaObject) : [];
    const siblings: SchemaObject = { ...node };
    delete siblings[unionKeyword];

    if (ctx.options.combinators === 'refuse') {
      throw new DowngradeError(
        'COMBINATOR_AMBIGUOUS',
        `The schema at ${schemaPath} uses ${JSON.stringify(unionKeyword)} and the dialect ` +
          `${JSON.stringify(ctx.dialect.name)} cannot express it. The two available repairs move the accepted set in ` +
          'opposite directions and neither is a downgrade: merging the branches accepts objects that match no branch ' +
          'at all, and keeping one branch rejects arguments that were legal before. Pass combinators: ' +
          "'widen-union' to merge and receive the widening as a reported loss with a witness, or combinators: " +
          "'first-branch' to keep branch 0 and receive the narrowing as a reported loss.",
      );
    }

    if (ctx.options.combinators === 'first-branch') {
      const kept = branches[0];
      if (kept === undefined) {
        throw new DowngradeError(
          'COMBINATOR_AMBIGUOUS',
          `The ${unionKeyword} at ${schemaPath} has no object-form branches, so there is no branch 0 to keep. Fix the ` +
            'source schema.',
        );
      }
      lose(
        unionKeyword,
        'narrowing',
        `the dialect cannot express ${unionKeyword} and the first-branch policy kept branch 0 of ${branches.length}`,
        `Arguments matching any of the other ${branches.length - 1} branch(es) are now unrepresentable, so the model ` +
          'cannot make a call that was legal before and no runtime check can give the capability back.',
        false,
        { droppedBranches: branches.slice(1) },
      );
      const merged = mergeSchemas([kept, siblings], `the ${unionKeyword} at ${schemaPath}`);
      ctx.origins.set(merged, schemaPath);
      return rewriteNode(merged, path, depth, ctx);
    }

    const union = mergeSchemas([unionBranches(branches), siblings], `the ${unionKeyword} at ${schemaPath}`);
    lose(
      unionKeyword,
      'widening',
      `the dialect cannot express ${unionKeyword} and the widen-union policy merged ${branches.length} branches`,
      'The merged schema accepts objects that match no branch at all, for example one carrying required properties ' +
        'from two branches at once, so the handler can receive a shape that satisfies neither of the cases it ' +
        'switches on.',
      true,
      { merged: union },
    );
    ctx.origins.set(union, schemaPath);
    const rewritten = rewriteNode(union, path, depth, ctx);
    return rewritten;
  }

  const out: SchemaObject = {};

  // type and properties are guaranteed present in every dialect by createDialect.
  if ('type' in node) out['type'] = cloneJson(node['type']);

  rewriteEnumAndConst(node, out, ctx, supports, lose);

  const required = node['required'];
  if (Array.isArray(required) && required.length > 0) {
    if (supports('required')) out['required'] = cloneJson(required);
    else
      lose(
        'required',
        'widening',
        'the dialect has no way to mark a property as mandatory',
        'The model can omit any of these properties, and the handler will read undefined where it expects a value.',
        true,
      );
  }

  const properties = node['properties'];
  if (isSchemaObject(properties)) {
    const rewritten: SchemaObject = {};
    for (const [name, sub] of Object.entries(properties)) {
      assertObjectSubschema(sub, `${schemaPath}/properties/${escapeToken(name)}`);
      rewritten[name] = rewriteNode(sub, [...path, { kind: 'prop', name }], depth + 1, ctx);
    }
    out['properties'] = rewritten;
  }

  rewriteAdditionalProperties(node, out, path, depth, ctx, supports, lose);

  const items = node['items'];
  if (Array.isArray(items)) {
    throw new DowngradeError(
      'TUPLE_ITEMS',
      `The schema at ${schemaPath} uses the array form of "items" to describe a tuple. This module models "items" ` +
        'only as a single schema applied to every element, so it cannot tell you what a tuple downgrade would cost. ' +
        'Rewrite the tuple as an object with named properties, which survives every dialect here and reads better in ' +
        'a tool call anyway.',
    );
  }
  if (isSchemaObject(items)) {
    if (supports('items')) {
      out['items'] = rewriteNode(items, [...path, { kind: 'item' }], depth + 1, ctx);
    } else {
      lose(
        'items',
        'widening',
        'the dialect cannot describe array elements',
        'Every constraint on the elements is gone, so the array can contain values of any type and any shape.',
        true,
      );
    }
  }

  for (const keyword of SCALAR_ASSERTIONS) {
    if (!(keyword in node)) continue;
    const value = node[keyword];
    if (isVacuous(keyword, value, node)) continue;
    if (supports(keyword)) {
      out[keyword] = cloneJson(value);
      continue;
    }
    if (rewriteExclusiveBound(keyword, node, out, supports)) continue;

    const modelledFormat =
      keyword !== 'format' ||
      (typeof value === 'string' && Object.prototype.hasOwnProperty.call(MODELLED_FORMATS, value));
    lose(
      keyword,
      'widening',
      `the dialect ${JSON.stringify(ctx.dialect.name)} does not accept ${JSON.stringify(keyword)}`,
      modelledFormat
        ? `Values that break ${describeConstraint(keyword, node)} are now legal as far as the model can tell, and ` +
          'they will reach the handler unless something re-checks them.'
        : `Values that break ${describeConstraint(keyword, node)} are now legal as far as the model can tell, and ` +
          'this module does not model that format, so the residual validator cannot re-check them either.',
      modelledFormat,
    );
  }

  const not = node['not'];
  if (isSchemaObject(not)) {
    if (supports('not')) out['not'] = rewriteNode(not, path, depth + 1, ctx);
    else
      lose(
        'not',
        'widening',
        'the dialect cannot express a negated subschema',
        'The shape this schema was written to exclude is now acceptable, which usually means the exact case the ' +
          'handler treats as impossible.',
        true,
      );
  }

  for (const keyword of CHILD_SCHEMA_LISTS) {
    const list = node[keyword];
    if (!Array.isArray(list) || !supports(keyword)) continue;
    out[keyword] = list
      .filter(isSchemaObject)
      .map((branch) => rewriteNode(branch, path, depth + 1, ctx));
  }

  return finish(out, node, carried, ctx, supports);
}

function finish(
  out: SchemaObject,
  node: SchemaObject,
  carried: readonly string[],
  ctx: Ctx,
  supports: (keyword: string) => boolean,
): SchemaObject {
  if (!supports('description')) return out;
  const existing = typeof node['description'] === 'string' ? node['description'] : '';
  if (carried.length === 0) {
    if (existing !== '') out['description'] = existing;
    return out;
  }
  if (!ctx.options.carryDescription) {
    if (existing !== '') out['description'] = existing;
    return out;
  }
  const notice =
    `Not enforced by this schema, but still required: ${carried.join('; ')}. ` +
    'Arguments that break these are rejected before the tool runs.';
  out['description'] = existing === '' ? notice : `${existing} ${notice}`;
  return out;
}

function rewriteEnumAndConst(
  node: SchemaObject,
  out: SchemaObject,
  ctx: Ctx,
  supports: (keyword: string) => boolean,
  lose: (
    keyword: string,
    direction: 'widening' | 'narrowing',
    reason: string,
    consequence: string,
    residualEnforced: boolean,
    detail?: Readonly<Record<string, unknown>>,
  ) => void,
): void {
  const cap = ctx.dialect.maxEnumSize;
  const enumValues = node['enum'];
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    if (coversWholeDomain(enumValues, node)) {
      // Nothing is lost by dropping it, so the report stays quiet either way.
      if (supports('enum') && (cap === null || enumValues.length <= cap)) out['enum'] = cloneJson(enumValues);
    } else if (supports('enum') && cap !== null && enumValues.length > cap) {
      if (ctx.options.enumOverflow === 'refuse') {
        throw new DowngradeError(
          'ENUM_OVERFLOW',
          `An enum with ${enumValues.length} members appears at ${ctx.origins.get(node) ?? '#'}, and the dialect ` +
            `${JSON.stringify(ctx.dialect.name)} accepts at most ${cap}. Truncating it would make ` +
            `${enumValues.length - cap} legal value(s) unrepresentable, so calls that used to work would stop ` +
            'working with no error anywhere near the cause. Split the tool, look the values up at run time instead of ' +
            "listing them, or pass enumOverflow: 'truncate' to accept the loss and receive it as a reported narrowing.",
        );
      }
      const kept = enumValues.slice(0, cap);
      const dropped = enumValues.slice(cap);
      out['enum'] = cloneJson(kept);
      lose(
        'enum',
        'narrowing',
        `the enum has ${enumValues.length} members and the dialect accepts at most ${cap}`,
        `The ${dropped.length} dropped value(s) can no longer be produced by the model, so calls that were legal ` +
          'before are now impossible to express and no runtime check can restore them.',
        false,
        { dropped },
      );
    } else if (supports('enum')) {
      out['enum'] = cloneJson(enumValues);
    } else if (supports('const') && enumValues.length === 1) {
      // A one-member enum and a const say exactly the same thing.
      out['const'] = cloneJson(enumValues[0]);
    } else {
      lose(
        'enum',
        'widening',
        `the dialect ${JSON.stringify(ctx.dialect.name)} does not accept "enum"`,
        'Any value of the right type now looks legal to the model, so a near miss such as a plural, a different case, ' +
          'or a plausible invented member reaches the handler as though it were a real option.',
        true,
      );
    }
  }

  if ('const' in node) {
    if (supports('const')) out['const'] = cloneJson(node['const']);
    else if (supports('enum') && (cap === null || cap >= 1)) out['enum'] = [cloneJson(node['const'])];
    else
      lose(
        'const',
        'widening',
        `the dialect ${JSON.stringify(ctx.dialect.name)} accepts neither "const" nor "enum"`,
        'The single legal value is no longer stated anywhere the model can see, so any value of the right type ' +
          'reaches the handler.',
        true,
      );
  }
}

function rewriteAdditionalProperties(
  node: SchemaObject,
  out: SchemaObject,
  path: readonly PathSeg[],
  depth: number,
  ctx: Ctx,
  supports: (keyword: string) => boolean,
  lose: (
    keyword: string,
    direction: 'widening' | 'narrowing',
    reason: string,
    consequence: string,
    residualEnforced: boolean,
    detail?: Readonly<Record<string, unknown>>,
  ) => void,
): void {
  if (!('additionalProperties' in node)) return;
  const additional = node['additionalProperties'];
  if (additional === true) {
    // Vacuous: it says what the default already says.
    if (supports('additionalProperties')) out['additionalProperties'] = true;
    return;
  }
  if (additional === false) {
    if (supports('additionalProperties')) out['additionalProperties'] = false;
    else
      lose(
        'additionalProperties',
        'widening',
        `the dialect ${JSON.stringify(ctx.dialect.name)} cannot close an object`,
        'A property the schema never declared now survives all the way into the handler, which is how a hallucinated ' +
          'argument becomes a silently ignored one or, worse, a spread into a downstream call.',
        true,
      );
    return;
  }
  if (isSchemaObject(additional)) {
    if (supports('additionalProperties')) {
      out['additionalProperties'] = rewriteNode(
        additional,
        [...path, { kind: 'prop', name: 'additionalProperty' }],
        depth + 1,
        ctx,
      );
    } else {
      lose(
        'additionalProperties',
        'widening',
        `the dialect ${JSON.stringify(ctx.dialect.name)} cannot constrain undeclared properties`,
        'Undeclared properties are no longer checked against anything, so they arrive with arbitrary values.',
        true,
      );
    }
  }
}

/**
 * exclusiveMinimum on an integer is minimum plus one, exactly. Taking the equivalent
 * rewrite where one exists is the difference between a report with three real entries
 * and a report with three real entries buried in avoidable ones.
 */
function rewriteExclusiveBound(
  keyword: string,
  node: SchemaObject,
  out: SchemaObject,
  supports: (keyword: string) => boolean,
): boolean {
  if (node['type'] !== 'integer') return false;
  const value = node[keyword];
  if (typeof value !== 'number' || !Number.isInteger(value)) return false;
  if (keyword === 'exclusiveMinimum' && supports('minimum') && node['minimum'] === undefined) {
    out['minimum'] = value + 1;
    return true;
  }
  if (keyword === 'exclusiveMaximum' && supports('maximum') && node['maximum'] === undefined) {
    out['maximum'] = value - 1;
    return true;
  }
  return false;
}

function assertObjectSubschema(value: unknown, where: string): asserts value is SchemaObject {
  if (isSchemaObject(value)) return;
  throw new DowngradeError(
    'BOOLEAN_SUBSCHEMA',
    `The subschema at ${where} is ${JSON.stringify(value)} rather than an object. This module models only ` +
      'object-form subschemas, because the boolean forms mean "accept anything" and "accept nothing", and a tool ' +
      'argument that accepts nothing is a bug that a downgrade would hide rather than surface. Write it out as an ' +
      'object schema.',
  );
}

function assertKnownKeywords(node: SchemaObject, schemaPath: string, ctx: Ctx): void {
  for (const keyword of Object.keys(node)) {
    if (ASSERTION_KEYWORDS.has(keyword)) continue;
    if (ANNOTATION_KEYWORDS.has(keyword)) continue;
    if (CONTAINER_KEYWORDS.has(keyword)) continue;
    throw new DowngradeError(
      'UNKNOWN_KEYWORD',
      `The schema at ${schemaPath} uses the keyword ${JSON.stringify(keyword)}, which this module does not model. ` +
        'Dropping a keyword it cannot classify would change the accepted set in an unknown direction, so the loss ' +
        'report would be wrong rather than merely incomplete, and the residual validator would let the difference ' +
        `through. Express the constraint with one of the modelled keywords (${[...ASSERTION_KEYWORDS].sort().join(', ')}), ` +
        `or remove it before downgrading for ${JSON.stringify(ctx.dialect.name)}.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function downgradeTool(tool: ToolSpec, options: DowngradeOptions): DowngradeResult {
  assertToolShape(tool);
  const dialect = options.dialect;
  const resolved: ResolvedOptions = {
    combinators: options.combinators ?? 'refuse',
    enumOverflow: options.enumOverflow ?? 'refuse',
    depthOverflow: options.depthOverflow ?? 'refuse',
    carryDescription: options.carryLostConstraintsInDescription ?? dialect.keywords.has('description'),
  };

  const origins = new WeakMap<object, string>();
  const inlined = inlineNode(tool.parameters, tool.parameters, '#', [], origins);
  const ctx: Ctx = { dialect, options: resolved, seeds: [], origins };
  const degraded = rewriteNode(inlined, [], 0, ctx);

  const losses: ConstraintLoss[] = ctx.seeds.map((seed) => ({
    instancePath: renderPath(seed.path),
    schemaPath: seed.schemaPath,
    keyword: seed.keyword,
    direction: seed.direction,
    reason: seed.reason,
    consequence: seed.consequence,
    residualEnforced: seed.residualEnforced,
    witness: buildWitness(seed, inlined, degraded),
  }));

  const degradedTool: ToolSpec = {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    parameters: degraded,
  };
  const originalTool: ToolSpec = {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    parameters: inlined,
  };

  return {
    tool: degradedTool,
    original: originalTool,
    losses,
    safe: losses.every((loss) => loss.direction !== 'widening'),
    residual: createResidual(inlined, degraded),
  };
}

export function downgradeTools(
  tools: readonly ToolSpec[],
  options: DowngradeOptions,
): DowngradeResult[] {
  return tools.map((tool) => downgradeTool(tool, options));
}

function assertToolShape(tool: ToolSpec): void {
  if (typeof tool.name !== 'string' || tool.name.trim() === '') {
    throw new DowngradeError(
      'BAD_TOOL',
      'A tool needs a non-empty name. The name is what every loss record points at, and a report you cannot map back ' +
        'to a tool is not a report.',
    );
  }
  if (!isSchemaObject(tool.parameters)) {
    throw new DowngradeError(
      'BAD_TOOL',
      `The tool ${JSON.stringify(tool.name)} has no parameters schema object. Pass the JSON Schema for its argument ` +
        'object, or an empty object schema such as { type: "object", properties: {} } if the tool takes no arguments.',
    );
  }
  const declared = tool.parameters['type'];
  const hasProperties = isSchemaObject(tool.parameters['properties']);
  if (declared !== 'object' && !(declared === undefined && hasProperties)) {
    throw new DowngradeError(
      'BAD_TOOL',
      `The parameters schema for ${JSON.stringify(tool.name)} declares type ${JSON.stringify(declared)} rather than ` +
        '"object". Every provider that accepts tool definitions requires the top level of the arguments to be an ' +
        'object, so a downgrade of anything else would describe a call the provider will never make.',
    );
  }
}

/**
 * The residual is the check the naive test suite believes it is already performing.
 *
 * Validating incoming arguments against the original schema is necessary but it is
 * not the interesting part. The interesting part is the second validation: if the
 * degraded schema also rejects the arguments, the model was shown the rule and broke
 * it anyway, which is a prompt or model problem. If the degraded schema accepts them,
 * the model was never told, which is a schema problem and no amount of retrying will
 * fix it. Those two failures look identical in a log that only reports "invalid
 * arguments", and they have nothing in common.
 */
function createResidual(original: SchemaObject, degraded: SchemaObject): Residual {
  return {
    check(args: unknown): ResidualVerdict {
      const failures = validate(original, args);
      if (failures.length === 0) return { ok: true };
      const shown = new Set(validate(degraded, args).map((item) => `${item.instancePath}\u0000${item.keyword}`));
      return {
        ok: false,
        violations: failures.map((failure) => ({
          ...failure,
          attribution: shown.has(`${failure.instancePath}\u0000${failure.keyword}`)
            ? ('shown-and-ignored' as const)
            : ('unenforced-by-degraded' as const),
        })),
      };
    },
  };
}

/** Render a loss report as plain text, one block per loss, widenings first. */
export function formatLossReport(result: DowngradeResult): string {
  if (result.losses.length === 0) {
    return `${result.tool.name}: no constraint was lost. The degraded schema accepts exactly what the original accepts.`;
  }
  const ordered = [...result.losses].sort((a, b) =>
    a.direction === b.direction ? 0 : a.direction === 'widening' ? -1 : 1,
  );
  const lines: string[] = [
    `${result.tool.name}: ${result.losses.length} constraint(s) lost ` +
      `(${result.losses.filter((loss) => loss.direction === 'widening').length} widening, ` +
      `${result.losses.filter((loss) => loss.direction === 'narrowing').length} narrowing).`,
  ];
  for (const loss of ordered) {
    lines.push('');
    lines.push(
      `[${loss.direction}] ${loss.keyword} at ${loss.instancePath === '' ? '(the argument object)' : loss.instancePath} ` +
        `(written at ${loss.schemaPath})`,
    );
    lines.push(`  Why: ${loss.reason}.`);
    lines.push(`  Effect: ${loss.consequence}`);
    lines.push(
      loss.residualEnforced
        ? '  The residual validator re-checks this at run time.'
        : '  The residual validator cannot re-check this.',
    );
    if (loss.witness.kind === 'unavailable') {
      lines.push(`  No witness: ${loss.witness.reason}`);
    } else {
      lines.push(`  Witness: ${JSON.stringify(loss.witness.value)}`);
      lines.push(`  ${loss.witness.note}`);
    }
  }
  return lines.join('\n');
}
