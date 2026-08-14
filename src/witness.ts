/**
 * Instance synthesis and witness construction.
 *
 * A loss report that names keywords is not evidence. "enum removed at /mode" reads
 * like paperwork and gets skimmed; `{"mode": "__not_in_enum__", "query": "x"}` with a
 * note saying the degraded schema accepts it and the original does not is a bug
 * report. Everything in this file exists to turn the first thing into the second.
 *
 * Every witness produced here is checked against both schemas before it is handed
 * back. An unchecked witness is worse than no witness, because it is a claim about
 * provider behaviour that nobody verified.
 */

import {
  accepts,
  cloneJson,
  deepEqual,
  isSchemaObject,
  MODELLED_FORMATS,
  type SchemaObject,
  validate,
} from './validate.js';

export type PathSeg = { readonly kind: 'prop'; readonly name: string } | { readonly kind: 'item' };

/**
 * Render a path for humans. Array traversal is written `[]` rather than `0` because
 * the constraint applies to every element, while the witness has to pick one.
 */
export function renderPath(path: readonly PathSeg[]): string {
  if (path.length === 0) return '';
  return path.map((seg) => (seg.kind === 'prop' ? `/${seg.name}` : '/[]')).join('');
}

export type Witness =
  | { readonly kind: 'widening'; readonly value: unknown; readonly note: string }
  | { readonly kind: 'narrowing'; readonly value: unknown; readonly note: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface LossSeed {
  readonly path: readonly PathSeg[];
  readonly schemaPath: string;
  readonly keyword: string;
  readonly direction: 'widening' | 'narrowing';
  readonly reason: string;
  readonly consequence: string;
  readonly residualEnforced: boolean;
  /** The original subschema at `path`, before the dialect touched it. */
  readonly node: SchemaObject;
  readonly detail?: Readonly<Record<string, unknown>>;
}

type Synth = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string };

const GENERIC_FALLBACKS: readonly unknown[] = [null, false, 0, '', [], {}];

/**
 * Produce one instance that satisfies `schema`, or explain why none could be built.
 *
 * The result is validated against the schema that asked for it. Synthesis works from
 * a handful of heuristics, and a heuristic that quietly returns a value violating a
 * keyword it forgot about would poison every witness downstream.
 */
export function synthesize(schema: SchemaObject): Synth {
  const primary = build(schema, 0);
  if (primary.ok && accepts(schema, primary.value)) return primary;
  for (const fallback of GENERIC_FALLBACKS) {
    if (accepts(schema, fallback)) return { ok: true, value: cloneJson(fallback) };
  }
  if (!primary.ok) return primary;
  const failures = validate(schema, primary.value);
  const first = failures[0];
  return {
    ok: false,
    reason:
      'No instance of this subschema could be synthesised. The best candidate was rejected by the schema itself: ' +
      (first === undefined ? 'unknown reason.' : first.message),
  };
}

function build(schema: SchemaObject, depth: number): Synth {
  if (depth > 32) {
    return {
      ok: false,
      reason:
        'Synthesis stopped after 32 levels of nesting. A schema this deep is almost certainly self referential, ' +
        'which the reference inlining pass should have refused earlier.',
    };
  }

  if ('const' in schema) return { ok: true, value: cloneJson(schema['const']) };
  const enumValues = schema['enum'];
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return { ok: true, value: cloneJson(enumValues[0]) };
  }

  const combinator = buildFromCombinator(schema, depth);
  if (combinator !== undefined) return combinator;

  const declared = schema['type'];
  const typeName =
    typeof declared === 'string'
      ? declared
      : Array.isArray(declared) && typeof declared[0] === 'string'
        ? declared[0]
        : inferType(schema);

  switch (typeName) {
    case 'null':
      return { ok: true, value: null };
    case 'boolean':
      return { ok: true, value: false };
    case 'integer':
    case 'number':
      return buildNumber(schema, typeName === 'integer');
    case 'string':
      return buildString(schema);
    case 'array':
      return buildArray(schema, depth);
    case 'object':
      return buildObject(schema, depth);
    default:
      return { ok: true, value: null };
  }
}

/**
 * Synthesise through a combinator by flattening it into one branch at a time.
 *
 * The flattening is approximate on purpose: it exists only to produce a candidate,
 * and the candidate is checked against the real subschema before it is returned. A
 * synthesiser that treated the flattened form as the truth would hand back instances
 * that break a nested combinator, and those instances would go on to become witnesses
 * that prove nothing.
 */
function buildFromCombinator(schema: SchemaObject, depth: number): Synth | undefined {
  const allOf = schema['allOf'];
  const oneOf = schema['oneOf'];
  const anyOf = schema['anyOf'];
  if (!Array.isArray(allOf) && !Array.isArray(oneOf) && !Array.isArray(anyOf)) return undefined;

  let base: SchemaObject = { ...schema };
  delete base['allOf'];
  delete base['oneOf'];
  delete base['anyOf'];
  if (Array.isArray(allOf)) {
    for (const branch of allOf) if (isSchemaObject(branch)) base = flatten(base, branch);
  }

  const union = Array.isArray(oneOf) ? oneOf : Array.isArray(anyOf) ? anyOf : undefined;
  const alternatives =
    union === undefined
      ? [base]
      : union.filter(isSchemaObject).map((branch) => flatten(base, branch));

  for (const alternative of alternatives) {
    const candidate = build(alternative, depth + 1);
    if (candidate.ok && accepts(schema, candidate.value)) return candidate;
  }
  return {
    ok: false,
    reason:
      'None of the alternatives in the combinator at this level produced an instance that satisfies the subschema as ' +
      'a whole.',
  };
}

function flatten(base: SchemaObject, extra: SchemaObject): SchemaObject {
  const out: SchemaObject = { ...base, ...extra };
  const baseProperties = isSchemaObject(base['properties']) ? base['properties'] : undefined;
  const extraProperties = isSchemaObject(extra['properties']) ? extra['properties'] : undefined;
  if (baseProperties !== undefined && extraProperties !== undefined) {
    out['properties'] = { ...baseProperties, ...extraProperties };
  }
  const combined = new Set<string>();
  for (const source of [base['required'], extra['required']]) {
    if (Array.isArray(source)) for (const name of source) if (typeof name === 'string') combined.add(name);
  }
  if (combined.size > 0) out['required'] = [...combined];
  delete out['allOf'];
  delete out['oneOf'];
  delete out['anyOf'];
  return out;
}

function inferType(schema: SchemaObject): string {
  if ('properties' in schema || 'required' in schema || 'additionalProperties' in schema) return 'object';
  if ('items' in schema || 'minItems' in schema || 'maxItems' in schema) return 'array';
  if ('minimum' in schema || 'maximum' in schema || 'multipleOf' in schema) return 'number';
  if ('minLength' in schema || 'maxLength' in schema || 'pattern' in schema || 'format' in schema) return 'string';
  return 'any';
}

function buildNumber(schema: SchemaObject, integer: boolean): Synth {
  const minimum = typeof schema['minimum'] === 'number' ? schema['minimum'] : undefined;
  const exclusiveMinimum =
    typeof schema['exclusiveMinimum'] === 'number' ? schema['exclusiveMinimum'] : undefined;
  const maximum = typeof schema['maximum'] === 'number' ? schema['maximum'] : undefined;
  const multipleOf = typeof schema['multipleOf'] === 'number' && schema['multipleOf'] > 0 ? schema['multipleOf'] : undefined;

  let value = 0;
  if (minimum !== undefined) value = minimum;
  if (exclusiveMinimum !== undefined) value = Math.max(value, exclusiveMinimum + (integer ? 1 : 0.5));
  if (maximum !== undefined && value > maximum) value = maximum;
  if (multipleOf !== undefined) {
    const steps = Math.ceil(value / multipleOf - 1e-9);
    value = steps * multipleOf;
  }
  if (integer) value = Math.round(value);
  return { ok: true, value };
}

function buildString(schema: SchemaObject): Synth {
  const format = schema['format'];
  if (typeof format === 'string') {
    const canned = FORMAT_EXAMPLES[format];
    if (canned !== undefined) return { ok: true, value: canned };
    if (Object.prototype.hasOwnProperty.call(MODELLED_FORMATS, format)) {
      return { ok: false, reason: `The format ${JSON.stringify(format)} has no canned example value.` };
    }
  }

  const pattern = schema['pattern'];
  if (typeof pattern === 'string') {
    // A regular expression cannot be inverted into a member string in general, so the
    // schema author's own default or example is the only honest source of one.
    for (const candidate of [schema['default'], firstExample(schema)]) {
      if (typeof candidate === 'string' && new RegExp(pattern).test(candidate)) {
        return { ok: true, value: candidate };
      }
    }
    return {
      ok: false,
      reason:
        `The string is constrained by the pattern ${JSON.stringify(pattern)} and the schema supplies no default or ` +
        'example that matches it, so no member of the pattern language can be produced.',
    };
  }

  const minLength = typeof schema['minLength'] === 'number' ? schema['minLength'] : 1;
  const maxLength = typeof schema['maxLength'] === 'number' ? schema['maxLength'] : Number.MAX_SAFE_INTEGER;
  const length = Math.min(Math.max(minLength, 1), maxLength);
  return { ok: true, value: 'x'.repeat(Math.max(length, 0)) };
}

const FORMAT_EXAMPLES: Readonly<Record<string, string>> = {
  'date-time': '2020-01-02T03:04:05Z',
  date: '2020-01-02',
  email: 'someone@example.com',
  uuid: '00000000-0000-4000-8000-000000000000',
  uri: 'https://example.com/resource',
};

function firstExample(schema: SchemaObject): unknown {
  const examples = schema['examples'];
  if (Array.isArray(examples) && examples.length > 0) return examples[0];
  return schema['example'];
}

function buildArray(schema: SchemaObject, depth: number): Synth {
  const minItems = typeof schema['minItems'] === 'number' ? schema['minItems'] : 0;
  if (minItems === 0) return { ok: true, value: [] };
  const items = isSchemaObject(schema['items']) ? schema['items'] : undefined;
  if (items === undefined) {
    return { ok: true, value: Array.from({ length: minItems }, (_unused, index) => index) };
  }
  const unique = schema['uniqueItems'] === true;
  const out: unknown[] = [];
  for (let i = 0; i < minItems; i += 1) {
    const element = unique ? distinctElement(items, i, depth) : build(items, depth + 1);
    if (!element.ok) return element;
    out.push(element.value);
  }
  return { ok: true, value: out };
}

/**
 * uniqueItems plus minItems above one needs distinct members, and the obvious
 * implementation repeats one synthesised element and then fails its own check.
 */
function distinctElement(items: SchemaObject, index: number, depth: number): Synth {
  const enumValues = items['enum'];
  if (Array.isArray(enumValues)) {
    if (index < enumValues.length) return { ok: true, value: cloneJson(enumValues[index]) };
    return {
      ok: false,
      reason: `The array requires more distinct items than the ${enumValues.length} values its element enum allows.`,
    };
  }
  const base = build(items, depth + 1);
  if (!base.ok) return base;
  if (index === 0) return base;
  if (typeof base.value === 'number') return { ok: true, value: base.value + index };
  if (typeof base.value === 'string') return { ok: true, value: `${base.value}${index}` };
  return {
    ok: false,
    reason:
      'The array requires distinct items but its element schema admits no obvious way to vary a synthesised value.',
  };
}

function buildObject(schema: SchemaObject, depth: number): Synth {
  const properties = isSchemaObject(schema['properties']) ? schema['properties'] : {};
  const required = Array.isArray(schema['required'])
    ? schema['required'].filter((name): name is string => typeof name === 'string')
    : [];
  const out: Record<string, unknown> = {};
  const pending = [...required];
  const dependent = isSchemaObject(schema['dependentRequired']) ? schema['dependentRequired'] : undefined;

  while (pending.length > 0) {
    const name = pending.shift();
    if (name === undefined) break;
    if (Object.prototype.hasOwnProperty.call(out, name)) continue;
    const sub = properties[name];
    if (!isSchemaObject(sub)) {
      if (schema['additionalProperties'] === false) {
        return {
          ok: false,
          reason:
            `The object requires the property ${JSON.stringify(name)}, does not declare it under properties, and ` +
            'forbids additional properties, so no instance of it exists.',
        };
      }
      out[name] = null;
      continue;
    }
    const value = build(sub, depth + 1);
    if (!value.ok) return value;
    out[name] = value.value;
    if (dependent !== undefined) {
      const follow = dependent[name];
      if (Array.isArray(follow)) {
        for (const extra of follow) if (typeof extra === 'string') pending.push(extra);
      }
    }
  }
  return { ok: true, value: out };
}

interface Slot {
  get(): unknown;
  set(next: unknown): void;
}

function locate(box: { v: unknown }, path: readonly PathSeg[]): Slot | undefined {
  if (path.length === 0) {
    return {
      get: () => box.v,
      set: (next) => {
        box.v = next;
      },
    };
  }
  let parent: unknown = box.v;
  for (let i = 0; i < path.length - 1; i += 1) {
    const seg = path[i];
    if (seg === undefined) return undefined;
    if (seg.kind === 'prop') {
      if (!isSchemaObject(parent)) return undefined;
      parent = parent[seg.name];
    } else {
      if (!Array.isArray(parent)) return undefined;
      parent = parent[0];
    }
  }
  const last = path[path.length - 1];
  if (last === undefined) return undefined;
  if (last.kind === 'prop') {
    if (!isSchemaObject(parent)) return undefined;
    const holder = parent;
    return {
      get: () => holder[last.name],
      set: (next) => {
        holder[last.name] = next;
      },
    };
  }
  if (!Array.isArray(parent) || parent.length === 0) return undefined;
  const holder = parent;
  return {
    get: () => holder[0],
    set: (next) => {
      holder[0] = next;
    },
  };
}

/**
 * Create every node along `path` that a minimal instance left out.
 *
 * Most lost constraints sit on optional properties, and a minimal instance omits
 * exactly those. A witness builder that skips this step mutates a property that is
 * not there, produces a base object the original schema happily accepts, fails its
 * own self check, and reports every witness as unavailable. The failure looks like
 * caution and is actually a bug.
 */
function materialize(box: { v: unknown }, schema: SchemaObject, path: readonly PathSeg[]): boolean {
  let node: unknown = box.v;
  let sub: SchemaObject = schema;
  for (const seg of path) {
    if (seg.kind === 'prop') {
      if (!isSchemaObject(node)) return false;
      const properties = isSchemaObject(sub['properties']) ? sub['properties'] : undefined;
      const declared = properties === undefined ? undefined : properties[seg.name];
      // A path segment that names no declared property still resolves when the object
      // constrains its undeclared properties, which is where an additionalProperties
      // subschema lives.
      const child = isSchemaObject(declared)
        ? declared
        : isSchemaObject(sub['additionalProperties'])
          ? sub['additionalProperties']
          : undefined;
      if (!isSchemaObject(child)) return false;
      if (!Object.prototype.hasOwnProperty.call(node, seg.name)) {
        const made = synthesize(child);
        if (!made.ok) return false;
        node[seg.name] = made.value;
      }
      node = node[seg.name];
      sub = child;
    } else {
      if (!Array.isArray(node)) return false;
      const items = isSchemaObject(sub['items']) ? sub['items'] : undefined;
      if (items === undefined) return false;
      if (node.length === 0) {
        const made = synthesize(items);
        if (!made.ok) return false;
        node.push(made.value);
      }
      node = node[0];
      sub = items;
    }
  }
  return true;
}

/**
 * Build a witness for one loss and verify it against both schemas.
 *
 * Candidate mutations are cheap and the check is exact, so this generates several
 * and keeps whichever survives rather than trying to be clever about which single
 * mutation ought to work. A surviving witness proves the loss; an empty candidate
 * list means the loss is real but undemonstrable, which the caller is told.
 */
export function buildWitness(seed: LossSeed, original: SchemaObject, degraded: SchemaObject): Witness {
  const base = synthesize(original);
  if (!base.ok) {
    return {
      kind: 'unavailable',
      reason:
        'No valid argument object could be synthesised for this tool, so there is nothing to perturb into a witness. ' +
        base.reason,
    };
  }

  const mutations = mutationsFor(seed);
  if (mutations.length === 0) {
    return {
      kind: 'unavailable',
      reason:
        `This module does not know how to construct a value that breaks ${JSON.stringify(seed.keyword)} at this ` +
        'location, so the loss is reported without a demonstration. Treat it as real and check it by hand.',
    };
  }

  for (const mutate of mutations) {
    const box: { v: unknown } = { v: cloneJson(base.value) };
    if (!materialize(box, original, seed.path)) continue;
    const slot = locate(box, seed.path);
    if (slot === undefined) continue;
    if (!mutate(slot)) continue;
    const candidate = box.v;
    if (seed.direction === 'widening') {
      if (accepts(degraded, candidate) && !accepts(original, candidate)) {
        return {
          kind: 'widening',
          value: candidate,
          note:
            'The degraded schema accepts this argument object and the original rejects it. A model decoding against ' +
            'the degraded copy can emit it, and the handler will be called with a shape it was never written to take.',
        };
      }
    } else if (accepts(original, candidate) && !accepts(degraded, candidate)) {
      return {
        kind: 'narrowing',
        value: candidate,
        note:
          'The original schema accepts this argument object and the degraded copy rejects it. The call is legal and ' +
          'the model can no longer express it, so the capability is gone rather than merely unenforced.',
      };
    }
  }

  return {
    kind: 'unavailable',
    reason:
      `Every candidate value built for ${JSON.stringify(seed.keyword)} at this location was either rejected by the ` +
      'degraded schema or accepted by the original, so none of them demonstrates the gap. The loss is still real: ' +
      'another surviving keyword is masking it for the particular values this module knows how to build.',
  };
}

function mutationsFor(seed: LossSeed): Array<(slot: Slot) => boolean> {
  const node = seed.node;
  const setters = (values: readonly unknown[]): Array<(slot: Slot) => boolean> =>
    values.map((value) => (slot: Slot) => {
      slot.set(cloneJson(value));
      return true;
    });

  if (seed.direction === 'narrowing') return narrowingMutations(seed, setters);

  switch (seed.keyword) {
    case 'enum':
    case 'const': {
      const allowed = Array.isArray(node['enum']) ? node['enum'] : 'const' in node ? [node['const']] : [];
      const candidates = ['__not_in_enum__', 'zzz', -1, 987654321, true, null].filter(
        (candidate) => !allowed.some((member) => deepEqual(member, candidate)),
      );
      return setters(candidates);
    }
    case 'minimum':
      return numericSetters(node['minimum'], (bound) => [bound - 1, bound - 10]);
    case 'maximum':
      return numericSetters(node['maximum'], (bound) => [bound + 1, bound + 10]);
    case 'exclusiveMinimum':
      return numericSetters(node['exclusiveMinimum'], (bound) => [bound, bound - 1]);
    case 'exclusiveMaximum':
      return numericSetters(node['exclusiveMaximum'], (bound) => [bound, bound + 1]);
    case 'multipleOf':
      return numericSetters(node['multipleOf'], (step) =>
        [step / 2, step + 1, 1].filter((candidate) => Math.abs(candidate / step - Math.round(candidate / step)) > 1e-9),
      );
    case 'minLength': {
      const bound = node['minLength'];
      if (typeof bound !== 'number') return [];
      return setters(['x'.repeat(Math.max(0, bound - 1))]);
    }
    case 'maxLength': {
      const bound = node['maxLength'];
      if (typeof bound !== 'number') return [];
      return setters(['x'.repeat(bound + 1)]);
    }
    case 'pattern': {
      const pattern = node['pattern'];
      if (typeof pattern !== 'string') return [];
      const rule = new RegExp(pattern);
      return setters(['', 'zzz', '!!!', 'not matching'].filter((candidate) => !rule.test(candidate)));
    }
    case 'format': {
      const format = node['format'];
      if (typeof format !== 'string' || !Object.prototype.hasOwnProperty.call(MODELLED_FORMATS, format)) {
        // An unmodelled format cannot be broken on purpose, because this module has no
        // rule saying what breaking it would look like.
        return [];
      }
      const rule = MODELLED_FORMATS[format];
      return setters(
        ['not-a-valid-value', 'zzz', ''].filter((candidate) => rule !== undefined && !rule.test(candidate)),
      );
    }
    case 'required': {
      const required = Array.isArray(node['required'])
        ? node['required'].filter((name): name is string => typeof name === 'string')
        : [];
      return required.map((name) => (slot: Slot) => {
        const target = slot.get();
        if (!isSchemaObject(target) || !Object.prototype.hasOwnProperty.call(target, name)) return false;
        delete target[name];
        return true;
      });
    }
    case 'additionalProperties': {
      const declared = isSchemaObject(node['properties']) ? Object.keys(node['properties']) : [];
      let name = 'unexpected_property';
      let counter = 0;
      while (declared.includes(name)) {
        counter += 1;
        name = `unexpected_property_${counter}`;
      }
      // When additionalProperties held a subschema rather than false, the invented
      // property has to break that subschema too, and one candidate type cannot.
      return ['invented by the model', 12345, true, { invented: true }].map(
        (value) => (slot: Slot) => {
          const target = slot.get();
          if (!isSchemaObject(target)) return false;
          target[name] = cloneJson(value);
          return true;
        },
      );
    }
    case 'minItems': {
      const bound = node['minItems'];
      if (typeof bound !== 'number') return [];
      return [
        (slot: Slot) => {
          const target = slot.get();
          if (!Array.isArray(target)) return false;
          slot.set(target.slice(0, Math.max(0, bound - 1)));
          return true;
        },
      ];
    }
    case 'maxItems': {
      const bound = node['maxItems'];
      if (typeof bound !== 'number') return [];
      const items = isSchemaObject(node['items']) ? node['items'] : undefined;
      return [
        (slot: Slot) => {
          const grown: unknown[] = [];
          for (let i = 0; i < bound + 1; i += 1) {
            const element = items === undefined ? i : distinctElement(items, i, 0);
            if (typeof element === 'number') grown.push(element);
            else if (element.ok) grown.push(element.value);
            else return false;
          }
          slot.set(grown);
          return true;
        },
      ];
    }
    case 'uniqueItems': {
      const items = isSchemaObject(node['items']) ? node['items'] : undefined;
      return [
        (slot: Slot) => {
          const target = slot.get();
          if (!Array.isArray(target)) return false;
          if (target.length === 0) {
            if (items === undefined) return false;
            const made = synthesize(items);
            if (!made.ok) return false;
            target.push(made.value);
          }
          target.push(cloneJson(target[0]));
          return true;
        },
      ];
    }
    case 'not': {
      const forbidden = isSchemaObject(node['not']) ? node['not'] : undefined;
      if (forbidden === undefined) return [];
      const made = synthesize(forbidden);
      if (!made.ok) return [];
      return setters([made.value]);
    }
    case 'dependentRequired': {
      const dependent = isSchemaObject(node['dependentRequired']) ? node['dependentRequired'] : undefined;
      const properties = isSchemaObject(node['properties']) ? node['properties'] : {};
      if (dependent === undefined) return [];
      const out: Array<(slot: Slot) => boolean> = [];
      for (const [trigger, names] of Object.entries(dependent)) {
        if (!Array.isArray(names)) continue;
        out.push((slot: Slot) => {
          const target = slot.get();
          if (!isSchemaObject(target)) return false;
          if (!Object.prototype.hasOwnProperty.call(target, trigger)) {
            const sub = properties[trigger];
            if (!isSchemaObject(sub)) return false;
            const made = synthesize(sub);
            if (!made.ok) return false;
            target[trigger] = made.value;
          }
          for (const name of names) if (typeof name === 'string') delete target[name];
          return true;
        });
      }
      return out;
    }
    case 'oneOf':
    case 'anyOf': {
      const branches = (Array.isArray(node['oneOf']) ? node['oneOf'] : node['anyOf']) as unknown;
      const list = Array.isArray(branches) ? branches.filter(isSchemaObject) : [];
      const candidates: unknown[] = [{}];
      const merged = seed.detail?.['merged'];
      if (isSchemaObject(merged)) {
        const made = synthesize(merged);
        if (made.ok) candidates.push(made.value);
      }
      // An object satisfying two mutually exclusive branches satisfies oneOf zero
      // times, which is exactly the shape the merged schema now permits.
      const blend: Record<string, unknown> = {};
      let blended = 0;
      for (const branch of list) {
        const made = synthesize(branch);
        if (made.ok && isSchemaObject(made.value)) {
          Object.assign(blend, made.value);
          blended += 1;
        }
      }
      if (blended >= 2) candidates.push(blend);
      return setters(candidates);
    }
    case 'items':
    case '$depth':
      // A collapsed subtree can keep its type, so the candidate list has to cover
      // in-type violations as well as the obvious wrong-type ones.
      return setters([{ unexpected_property: 'invented by the model' }, 'x', '', 42, true, null, [], {}]);
    default:
      return [];
  }
}

function numericSetters(
  bound: unknown,
  derive: (bound: number) => readonly number[],
): Array<(slot: Slot) => boolean> {
  if (typeof bound !== 'number') return [];
  return derive(bound).map((value) => (slot: Slot) => {
    slot.set(value);
    return true;
  });
}

function narrowingMutations(
  seed: LossSeed,
  setters: (values: readonly unknown[]) => Array<(slot: Slot) => boolean>,
): Array<(slot: Slot) => boolean> {
  const dropped = seed.detail?.['dropped'];
  if (Array.isArray(dropped) && dropped.length > 0) return setters(dropped);
  const droppedBranches = seed.detail?.['droppedBranches'];
  if (Array.isArray(droppedBranches)) {
    const values: unknown[] = [];
    for (const branch of droppedBranches) {
      if (!isSchemaObject(branch)) continue;
      const made = synthesize(branch);
      if (made.ok) values.push(made.value);
    }
    if (values.length > 0) return setters(values);
  }
  return [];
}
