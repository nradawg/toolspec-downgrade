/**
 * A JSON Schema validator over exactly the keyword subset this module can reason
 * about, plus the keyword catalogues the downgrader consults.
 *
 * The subset is deliberately small and closed. A downgrader that quietly ignores a
 * keyword it does not understand produces a loss report that is wrong rather than
 * merely incomplete, so `ASSERTION_KEYWORDS` doubles as the whitelist: anything
 * outside it makes the downgrade refuse instead of guess.
 */

export type SchemaObject = Record<string, unknown>;

export interface Violation {
  /** JSON Pointer into the argument instance. The empty string means the root. */
  readonly instancePath: string;
  readonly keyword: string;
  /** A full sentence naming the value seen and the constraint it broke. */
  readonly message: string;
}

/** Keywords that annotate but assert nothing, so removing one can never change what is accepted. */
export const ANNOTATION_KEYWORDS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'default',
  'examples',
  'example',
  '$comment',
  '$schema',
  '$id',
  'deprecated',
  'readOnly',
  'writeOnly',
]);

/** Keywords that constrain the instance and that this module models end to end. */
export const ASSERTION_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'enum',
  'const',
  'required',
  'properties',
  'additionalProperties',
  'items',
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
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'dependentRequired',
]);

/** Holders for reusable subschemas. They assert nothing directly and vanish once refs are inlined. */
export const CONTAINER_KEYWORDS: ReadonlySet<string> = new Set(['$defs', 'definitions']);

/**
 * Formats this module treats as assertions. A format outside this set is still
 * reported as lost when the dialect drops it, but no witness can be built for it
 * and the residual validator cannot re-enforce it, which the loss record says out loud.
 */
export const MODELLED_FORMATS: Readonly<Record<string, RegExp>> = {
  'date-time': /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  email: /^[^@\s]+@[^@\s.]+\.[^@\s]+$/,
  uuid: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
  uri: /^[a-zA-Z][a-zA-Z0-9+.\-]*:\S+$/,
};

export function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON round trip is exact for JSON instances and avoids depending on structuredClone typings. */
export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isSchemaObject(a) && isSchemaObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

export function typeMatches(declared: string, value: unknown): boolean {
  switch (declared) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isSchemaObject(value);
    default:
      return false;
  }
}

/** A short human description of a runtime value, used inside violation messages. */
export function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `an array of ${value.length} item(s)`;
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  if (typeof value === 'number') return `the number ${value}`;
  if (typeof value === 'boolean') return `the boolean ${value}`;
  if (isSchemaObject(value)) {
    const keys = Object.keys(value);
    return keys.length === 0 ? 'an object with no properties' : `an object with the properties ${keys.join(', ')}`;
  }
  return 'a value this module cannot serialise';
}

export function typeNameOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (isSchemaObject(value)) return 'object';
  return 'unknown';
}

function joinPath(path: string, segment: string): string {
  const escaped = segment.replace(/~/g, '~0').replace(/\//g, '~1');
  return `${path}/${escaped}`;
}

/**
 * Validate `instance` against `schema` and return every violation found.
 *
 * The result is a list rather than a boolean because the residual validator
 * compares the original schema's violations against the degraded schema's
 * violations keyword by keyword to decide who is to blame for a bad call.
 */
export function validate(schema: SchemaObject, instance: unknown): Violation[] {
  const out: Violation[] = [];
  validateNode(schema, instance, '', out);
  return out;
}

export function accepts(schema: SchemaObject, instance: unknown): boolean {
  return validate(schema, instance).length === 0;
}

function validateNode(schema: SchemaObject, value: unknown, path: string, out: Violation[]): void {
  if ('$ref' in schema) {
    throw new Error(
      `Internal error: validate() was handed a schema that still contains $ref at ${path === '' ? 'the root' : path}. ` +
        'References are inlined before any analysis so that a constraint shared by several call sites can be reported ' +
        'once per call site, and reaching this point means the inlining pass was skipped.',
    );
  }

  const declared = schema['type'];
  if (declared !== undefined) {
    const list = Array.isArray(declared) ? declared : [declared];
    let matched = false;
    for (const candidate of list) {
      if (typeof candidate === 'string' && typeMatches(candidate, value)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      out.push({
        instancePath: path,
        keyword: 'type',
        message: `Expected a value of type ${list.join(' or ')} but received ${describeValue(value)}.`,
      });
      // Every other keyword is scoped to a type, so continuing here would bury the
      // real problem under a pile of derived complaints.
      return;
    }
  }

  const enumValues = schema['enum'];
  if (Array.isArray(enumValues)) {
    if (!enumValues.some((candidate) => deepEqual(candidate, value))) {
      out.push({
        instancePath: path,
        keyword: 'enum',
        message: `Received ${describeValue(value)}, which is not one of the ${enumValues.length} allowed values ${JSON.stringify(enumValues)}.`,
      });
    }
  }

  if ('const' in schema && !deepEqual(schema['const'], value)) {
    out.push({
      instancePath: path,
      keyword: 'const',
      message: `Received ${describeValue(value)} where only the constant ${JSON.stringify(schema['const'])} is allowed.`,
    });
  }

  if (typeof value === 'string') validateString(schema, value, path, out);
  if (typeof value === 'number' && Number.isFinite(value)) validateNumber(schema, value, path, out);
  if (Array.isArray(value)) validateArray(schema, value, path, out);
  if (isSchemaObject(value)) validateObject(schema, value, path, out);

  validateCombinators(schema, value, path, out);
}

function validateString(schema: SchemaObject, value: string, path: string, out: Violation[]): void {
  const minLength = schema['minLength'];
  if (typeof minLength === 'number' && value.length < minLength) {
    out.push({
      instancePath: path,
      keyword: 'minLength',
      message: `The string is ${value.length} character(s) long but at least ${minLength} are required.`,
    });
  }
  const maxLength = schema['maxLength'];
  if (typeof maxLength === 'number' && value.length > maxLength) {
    out.push({
      instancePath: path,
      keyword: 'maxLength',
      message: `The string is ${value.length} character(s) long but at most ${maxLength} are allowed.`,
    });
  }
  const pattern = schema['pattern'];
  if (typeof pattern === 'string' && !new RegExp(pattern).test(value)) {
    out.push({
      instancePath: path,
      keyword: 'pattern',
      message: `The string ${JSON.stringify(value)} does not match the required pattern ${JSON.stringify(pattern)}.`,
    });
  }
  const format = schema['format'];
  if (typeof format === 'string') {
    const rule = Object.prototype.hasOwnProperty.call(MODELLED_FORMATS, format)
      ? MODELLED_FORMATS[format]
      : undefined;
    if (rule !== undefined && !rule.test(value)) {
      out.push({
        instancePath: path,
        keyword: 'format',
        message: `The string ${JSON.stringify(value)} is not a valid ${format}.`,
      });
    }
  }
}

function validateNumber(schema: SchemaObject, value: number, path: string, out: Violation[]): void {
  const minimum = schema['minimum'];
  if (typeof minimum === 'number' && value < minimum) {
    out.push({
      instancePath: path,
      keyword: 'minimum',
      message: `The number ${value} is below the minimum of ${minimum}.`,
    });
  }
  const maximum = schema['maximum'];
  if (typeof maximum === 'number' && value > maximum) {
    out.push({
      instancePath: path,
      keyword: 'maximum',
      message: `The number ${value} is above the maximum of ${maximum}.`,
    });
  }
  const exclusiveMinimum = schema['exclusiveMinimum'];
  if (typeof exclusiveMinimum === 'number' && value <= exclusiveMinimum) {
    out.push({
      instancePath: path,
      keyword: 'exclusiveMinimum',
      message: `The number ${value} must be strictly greater than ${exclusiveMinimum}.`,
    });
  }
  const exclusiveMaximum = schema['exclusiveMaximum'];
  if (typeof exclusiveMaximum === 'number' && value >= exclusiveMaximum) {
    out.push({
      instancePath: path,
      keyword: 'exclusiveMaximum',
      message: `The number ${value} must be strictly less than ${exclusiveMaximum}.`,
    });
  }
  const multipleOf = schema['multipleOf'];
  if (typeof multipleOf === 'number' && multipleOf > 0) {
    const ratio = value / multipleOf;
    if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
      out.push({
        instancePath: path,
        keyword: 'multipleOf',
        message: `The number ${value} is not a multiple of ${multipleOf}.`,
      });
    }
  }
}

function validateArray(schema: SchemaObject, value: unknown[], path: string, out: Violation[]): void {
  const minItems = schema['minItems'];
  if (typeof minItems === 'number' && value.length < minItems) {
    out.push({
      instancePath: path,
      keyword: 'minItems',
      message: `The array holds ${value.length} item(s) but at least ${minItems} are required.`,
    });
  }
  const maxItems = schema['maxItems'];
  if (typeof maxItems === 'number' && value.length > maxItems) {
    out.push({
      instancePath: path,
      keyword: 'maxItems',
      message: `The array holds ${value.length} item(s) but at most ${maxItems} are allowed.`,
    });
  }
  if (schema['uniqueItems'] === true) {
    for (let i = 0; i < value.length; i += 1) {
      for (let j = i + 1; j < value.length; j += 1) {
        if (deepEqual(value[i], value[j])) {
          out.push({
            instancePath: path,
            keyword: 'uniqueItems',
            message: `Items at positions ${i} and ${j} are equal but every item must be distinct.`,
          });
          i = value.length;
          break;
        }
      }
    }
  }
  const items = schema['items'];
  if (isSchemaObject(items)) {
    for (let i = 0; i < value.length; i += 1) {
      validateNode(items, value[i], joinPath(path, String(i)), out);
    }
  }
}

function validateObject(
  schema: SchemaObject,
  value: SchemaObject,
  path: string,
  out: Violation[],
): void {
  const required = schema['required'];
  if (Array.isArray(required)) {
    const missing = required.filter(
      (name) => typeof name === 'string' && !Object.prototype.hasOwnProperty.call(value, name),
    );
    if (missing.length > 0) {
      out.push({
        instancePath: path,
        keyword: 'required',
        message: `The required propert(ies) ${missing.join(', ')} are missing from the object.`,
      });
    }
  }

  const properties = isSchemaObject(schema['properties']) ? schema['properties'] : undefined;
  if (properties !== undefined) {
    for (const [name, sub] of Object.entries(properties)) {
      if (!Object.prototype.hasOwnProperty.call(value, name)) continue;
      if (!isSchemaObject(sub)) continue;
      validateNode(sub, value[name], joinPath(path, name), out);
    }
  }

  const additional = schema['additionalProperties'];
  if (additional === false || isSchemaObject(additional)) {
    const known = properties === undefined ? [] : Object.keys(properties);
    for (const name of Object.keys(value)) {
      if (known.includes(name)) continue;
      if (additional === false) {
        out.push({
          instancePath: joinPath(path, name),
          keyword: 'additionalProperties',
          message: `The property ${JSON.stringify(name)} is not declared by the schema and additional properties are forbidden.`,
        });
      } else if (isSchemaObject(additional)) {
        validateNode(additional, value[name], joinPath(path, name), out);
      }
    }
  }

  const dependent = schema['dependentRequired'];
  if (isSchemaObject(dependent)) {
    for (const [trigger, names] of Object.entries(dependent)) {
      if (!Object.prototype.hasOwnProperty.call(value, trigger)) continue;
      if (!Array.isArray(names)) continue;
      const missing = names.filter(
        (name) => typeof name === 'string' && !Object.prototype.hasOwnProperty.call(value, name),
      );
      if (missing.length > 0) {
        out.push({
          instancePath: path,
          keyword: 'dependentRequired',
          message: `The property ${JSON.stringify(trigger)} is present, which requires ${missing.join(', ')} to be present too.`,
        });
      }
    }
  }
}

function validateCombinators(
  schema: SchemaObject,
  value: unknown,
  path: string,
  out: Violation[],
): void {
  const allOf = schema['allOf'];
  if (Array.isArray(allOf)) {
    for (const branch of allOf) {
      if (isSchemaObject(branch)) validateNode(branch, value, path, out);
    }
  }

  const anyOf = schema['anyOf'];
  if (Array.isArray(anyOf)) {
    const satisfied = anyOf.some((branch) => isSchemaObject(branch) && accepts(branch, value));
    if (!satisfied) {
      out.push({
        instancePath: path,
        keyword: 'anyOf',
        message: `Received ${describeValue(value)}, which satisfies none of the ${anyOf.length} alternative shapes the schema allows.`,
      });
    }
  }

  const oneOf = schema['oneOf'];
  if (Array.isArray(oneOf)) {
    const matches = oneOf.filter((branch) => isSchemaObject(branch) && accepts(branch, value)).length;
    if (matches !== 1) {
      out.push({
        instancePath: path,
        keyword: 'oneOf',
        message:
          matches === 0
            ? `Received ${describeValue(value)}, which satisfies none of the ${oneOf.length} mutually exclusive shapes the schema allows.`
            : `Received ${describeValue(value)}, which satisfies ${matches} of the ${oneOf.length} shapes the schema allows, but exactly one match is required.`,
      });
    }
  }

  const not = schema['not'];
  if (isSchemaObject(not) && accepts(not, value)) {
    out.push({
      instancePath: path,
      keyword: 'not',
      message: `Received ${describeValue(value)}, which matches a shape the schema explicitly forbids.`,
    });
  }
}
