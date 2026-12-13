/**
 * Adapters for the tool definitions people actually have on disk.
 *
 * Nobody writes a `ToolSpec`. They have an Anthropic tools array with `input_schema`,
 * an OpenAI function tool with `parameters` (nested under `function` for Chat
 * Completions, flat for the Responses API), or the `tools/list` result of an MCP
 * server with `inputSchema`. The schema inside is the same JSON Schema in all of
 * them, so the downgrade is the same too, and the only work is finding the schema and
 * putting the degraded one back where it came from.
 *
 * Two rules keep that work honest. A definition is rewritten in place and every field
 * this module does not understand survives untouched, because `cache_control`,
 * `strict`, and MCP `annotations` are somebody's decision and not this module's to
 * drop. And a definition with no client-side schema (a provider-hosted tool such as
 * web search) is passed through and reported as such, never guessed at.
 */

import {
  DowngradeError,
  type DowngradeOptions,
  type DowngradeResult,
  downgradeTool,
  type ToolSpec,
} from './downgrade.js';
import { isSchemaObject, type SchemaObject } from './validate.js';

export type ToolShape =
  /** `{ name, description?, parameters }`: this module's own type, and a Gemini function declaration. */
  | 'toolspec'
  /** `{ name, description?, input_schema }` */
  | 'anthropic'
  /** `{ type: 'function', function: { name, description?, parameters } }` */
  | 'openai-chat'
  /** `{ type: 'function', name, description?, parameters }` */
  | 'openai-responses'
  /** `{ name, description?, inputSchema }` */
  | 'mcp';

export interface ReadTool {
  readonly shape: ToolShape;
  readonly spec: ToolSpec;
}

export interface ProviderDowngradeResult extends DowngradeResult {
  readonly shape: ToolShape;
  /** The degraded tool in the shape it arrived in, with every unrelated field preserved. */
  readonly providerTool: SchemaObject;
}

export interface PassedThroughTool {
  /** The definition exactly as given. */
  readonly tool: unknown;
  readonly name: string | null;
  readonly reason: string;
}

export interface ProviderDowngradeBatch {
  readonly results: readonly ProviderDowngradeResult[];
  /** Definitions with no client-side schema, in input order relative to each other. */
  readonly passedThrough: readonly PassedThroughTool[];
  /** Every definition in input order, downgraded or passed through, ready to send. */
  readonly tools: readonly unknown[];
  /** True when no result widened. Passed-through tools have nothing to widen. */
  readonly safe: boolean;
}

function describeValue(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/** Say which wire shape a definition is in, or null when it carries no schema this module can find. */
export function detectToolShape(value: unknown): ToolShape | null {
  if (!isSchemaObject(value)) return null;
  const nested = value['function'];
  if (isSchemaObject(nested) && typeof nested['name'] === 'string') return 'openai-chat';
  if (typeof value['name'] !== 'string') return null;
  if (isSchemaObject(value['input_schema'])) return 'anthropic';
  if (isSchemaObject(value['inputSchema'])) return 'mcp';
  if (isSchemaObject(value['parameters'])) {
    return value['type'] === 'function' ? 'openai-responses' : 'toolspec';
  }
  // A function tool may omit `parameters` when it takes no arguments.
  if (value['type'] === 'function') return 'openai-responses';
  return null;
}

const EMPTY_PARAMETERS: SchemaObject = { type: 'object', properties: {} };

/** Pull the name, description, and argument schema out of a provider tool definition. */
export function readProviderTool(value: unknown): ReadTool {
  const shape = detectToolShape(value);
  if (shape === null || !isSchemaObject(value)) {
    throw new DowngradeError(
      'BAD_TOOL',
      `This is not a tool definition in a shape this module recognises: ${describeValue(value)}. It reads ` +
        'Anthropic tools ({ name, input_schema }), OpenAI function tools ({ type: "function", function: { name, ' +
        'parameters } } or the flat Responses form), MCP tool listings ({ name, inputSchema }), and its own ' +
        '{ name, parameters }. Provider-hosted tools carry no schema to downgrade: pass the whole list to ' +
        'downgradeProviderTools, which leaves those alone and says so.',
    );
  }
  const holder = shape === 'openai-chat' ? (value['function'] as SchemaObject) : value;
  const key = shape === 'anthropic' ? 'input_schema' : shape === 'mcp' ? 'inputSchema' : 'parameters';
  const description = holder['description'];
  const parameters = holder[key] ?? EMPTY_PARAMETERS;
  return {
    shape,
    spec: {
      name: holder['name'] as string,
      ...(typeof description === 'string' ? { description } : {}),
      parameters: parameters as SchemaObject,
    },
  };
}

/**
 * Put a tool back into a provider shape. When `source` is the definition the tool was
 * read from, every field other than the description and the schema is carried over.
 */
export function writeProviderTool(spec: ToolSpec, shape: ToolShape, source?: unknown): SchemaObject {
  const base: SchemaObject = isSchemaObject(source) ? { ...source } : {};
  const body = {
    name: spec.name,
    ...(spec.description === undefined ? {} : { description: spec.description }),
  };
  switch (shape) {
    case 'anthropic':
      return { ...base, ...body, input_schema: spec.parameters };
    case 'mcp':
      return { ...base, ...body, inputSchema: spec.parameters };
    case 'openai-chat': {
      const inner = isSchemaObject(base['function']) ? base['function'] : {};
      return { ...base, type: 'function', function: { ...inner, ...body, parameters: spec.parameters } };
    }
    case 'openai-responses':
      return { ...base, type: 'function', ...body, parameters: spec.parameters };
    case 'toolspec':
      return { ...base, ...body, parameters: spec.parameters };
  }
}

/** Downgrade one tool definition in whatever provider shape it is written in. */
export function downgradeProviderTool(value: unknown, options: DowngradeOptions): ProviderDowngradeResult {
  const { shape, spec } = readProviderTool(value);
  const result = downgradeTool(spec, options);
  return { ...result, shape, providerTool: writeProviderTool(result.tool, shape, value) };
}

/**
 * Accept the containers tool lists arrive in: a bare array, a single definition, an
 * MCP `tools/list` result or a request body (`{ tools: [...] }`), and a Gemini
 * `{ functionDeclarations: [...] }` block or an array of them.
 */
export function unwrapToolList(input: unknown): unknown[] {
  if (Array.isArray(input)) {
    return input.flatMap((entry) =>
      isSchemaObject(entry) && Array.isArray(entry['functionDeclarations'])
        ? (entry['functionDeclarations'] as unknown[])
        : [entry],
    );
  }
  if (isSchemaObject(input)) {
    if (Array.isArray(input['tools'])) return unwrapToolList(input['tools']);
    if (Array.isArray(input['functionDeclarations'])) return input['functionDeclarations'] as unknown[];
    if (isSchemaObject(input['result'])) return unwrapToolList(input['result']);
    return [input];
  }
  throw new DowngradeError(
    'BAD_TOOL',
    `Expected a tool definition, an array of them, or an object holding a "tools" array, and got ${describeValue(input)}. ` +
      'Pass the same value you would send as the tools field of the provider request, or the result of an MCP ' +
      'tools/list call.',
  );
}

/**
 * Downgrade a whole tool list. Definitions without a client-side schema are passed
 * through and listed, because a hosted tool is validated by the provider and there is
 * no contract here to lose. A definition that is recognisable but refused still throws.
 */
export function downgradeProviderTools(input: unknown, options: DowngradeOptions): ProviderDowngradeBatch {
  const results: ProviderDowngradeResult[] = [];
  const passedThrough: PassedThroughTool[] = [];
  const tools: unknown[] = [];
  for (const entry of unwrapToolList(input)) {
    if (detectToolShape(entry) === null) {
      const name = isSchemaObject(entry) && typeof entry['name'] === 'string' ? entry['name'] : null;
      const kind = isSchemaObject(entry) && typeof entry['type'] === 'string' ? entry['type'] : null;
      if (kind === null || kind === 'function') {
        // No schema and no hosted-tool type tag: this is a mistake, not a hosted tool.
        readProviderTool(entry);
      }
      passedThrough.push({
        tool: entry,
        name,
        reason:
          `a definition of type ${JSON.stringify(kind)} carries no argument schema on the client side, so there is ` +
          'nothing here to downgrade and nothing the residual validator could check',
      });
      tools.push(entry);
      continue;
    }
    const result = downgradeProviderTool(entry, options);
    results.push(result);
    tools.push(result.providerTool);
  }
  return { results, passedThrough, tools, safe: results.every((result) => result.safe) };
}
