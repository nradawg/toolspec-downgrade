# toolspec-downgrade

Rewrite a tool schema for a provider that speaks a smaller dialect of JSON Schema, and account for every constraint the rewrite gives up.

```ts
import { downgradeTool, DIALECTS, formatLossReport } from 'toolspec-downgrade';

const result = downgradeTool(searchOrders, { dialect: DIALECTS['structure-only'] });

if (!result.safe) console.warn(formatLossReport(result));

// send `result.tool` to the provider, and put `result.residual` in front of the handler
const verdict = result.residual.check(argumentsFromTheModel);
if (!verdict.ok) {
  for (const violation of verdict.violations) {
    console.error(violation.attribution, violation.instancePath, violation.message);
  }
}
```

The report that comes back is not a list of keyword names:

```
search_orders: 9 constraint(s) lost (9 widening, 0 narrowing).

[widening] enum at /mode (written at #/$defs/Mode)
  Why: the dialect "structure-only" does not accept "enum".
  Effect: Any value of the right type now looks legal to the model, so a near miss
    such as a plural, a different case, or a plausible invented member reaches the
    handler as though it were a real option.
  The residual validator re-checks this at run time.
  Witness: {"mode":"__not_in_enum__","limit":1}
  The degraded schema accepts this argument object and the original rejects it.
```

## The rewriter that passes every test you would think to write

The obvious implementation walks the schema and deletes the keywords the target rejects. It is about forty lines, it produces a schema the provider accepts, and the tool stays callable. Then you write the tests, and the tests pass:

```ts
const args = await callTheModelWith(degradedSchema);
expect(validate(originalSchema, args)).toEqual([]);   // green
```

That assertion is checking the wrong pair of things. Validation runs locally against the schema you wrote, while the model was decoding against the copy the provider accepted. Well formed arguments satisfy both, so the suite goes green no matter how much the rewrite gave away.

Removing a keyword can only ever grow the set of arguments a schema accepts. So the degraded copy is not an approximation of your contract, it is a strictly weaker one, and the interesting question is what lives in the gap:

- Drop `oneOf` and an argument object matching neither branch is now legal.
- Drop an `enum` nested under a `$ref` and a near miss string passes.
- Drop `additionalProperties: false` and an invented field survives into the handler.

None of those show up as an error. The tool executes, on a shape it was never written to handle.

This module answers the question directly. For every keyword it removes it constructs a **witness**: a concrete argument object that the degraded schema accepts and the original rejects. That is the assertion the naive suite was missing, and it is the assertion this repository's own tests make, against a naive rewriter written into the test file for exactly that purpose.

## Every witness is checked before it is handed to you

A witness is a claim about provider behaviour. An unverified one is worse than none, so each candidate is run through both schemas and only survives if `accepts(degraded, w) && !accepts(original, w)`. Candidates come from per-keyword mutations (a number below the floor, a string shorter than `minLength`, a duplicated array member, a deleted required property), several per loss, and the first one that passes the check is kept.

Two things fall out of that check that a hand written witness generator gets wrong:

**Most lost constraints sit on optional properties, and a minimal instance omits them.** Synthesise a valid argument object for the tool above and you get `{"mode":"fast","limit":1}`. Mutating `/tags/[]/minLength` in that object mutates nothing, the base still validates, the self check fails, and every witness comes back unavailable. That failure looks like caution and is a bug. So the path is materialised first: each missing property and each empty array along the route is filled with a synthesised value before the mutation runs.

**A surviving keyword can mask the one you removed.** If `maxItems` is gone but `uniqueItems` survived, a witness that grows the array by duplicating an element is rejected by the degraded schema and proves nothing. The check catches it and the next candidate, built from distinct members, is used instead.

When no candidate survives, the loss is still reported, with `witness.kind === 'unavailable'` and a reason. The module never fabricates a demonstration.

## Losses land on the argument path, not the definition path

A `$defs` entry used by three properties is the case where a keyword based report quietly fails. Strip the enum inside `#/$defs/Mode` and the natural report says `enum lost at #/$defs/Mode`: one entry, one path, and nothing a runtime check can key on, because no argument object has a property called `$defs`.

References are therefore inlined before anything else, **even when the target dialect supports `$ref`**, so that each use site owns its own copy and records its own loss:

```
[widening] enum at /mode      (written at #/$defs/Mode)
[widening] enum at /fallback  (written at #/$defs/Mode)
```

`instancePath` is where the constraint applied in the arguments, and `schemaPath` is where it was written so you know which definition to edit. Array traversal is rendered `[]`, as in `/tags/[]`, because the constraint covers every element while the witness has to pick one.

Recursive definitions cannot be inlined, so they are refused. Unrolling one means choosing a nesting depth, and every finite choice silently rejects legal arguments that nest one level deeper.

## Direction is the whole point, so vacuous drops are not reported

Each loss carries a `direction`:

- **widening**: the degraded schema accepts more than the original. This is the silent failure, and it is what `safe: false` means.
- **narrowing**: the degraded schema accepts less. Calls that were legal are now unrepresentable. Loud, but not fixable at run time, so those losses are marked `residualEnforced: false`.

A drop that changes neither is not a loss and is not reported. `minLength: 0`, `minItems: 0`, `uniqueItems: false`, `additionalProperties: true`, an empty `required` array, `multipleOf: 1` on an integer, an `exclusiveMinimum` that a stricter `minimum` already dominates, and a boolean `enum` listing both booleans all constrain nothing. A report that lists them is technically accurate and forty entries long, which buries the three entries that mattered.

Where an exactly equivalent rewrite exists, it is taken instead of reported: `const` becomes a one-member `enum` when the dialect has enum but not const, a one-member `enum` becomes `const` in the reverse case, `exclusiveMinimum: 0` on an integer becomes `minimum: 1`, and an `allOf` is merged into a single schema (bounds take the tighter side, `required` lists union, enums intersect).

## It refuses rather than guessing

Every refusal is a case where more than one rewrite is defensible and the schema does not say which one you meant. A `DowngradeError` carries a `code` and a message that says what happened, why it matters, and what to do.

| Situation | Why guessing is wrong |
| --- | --- |
| `oneOf` or `anyOf` the dialect cannot express | Merging the branches accepts objects matching no branch. Keeping branch 0 rejects arguments that were legal. Opposite directions, so you pick: `combinators: 'widen-union'` or `'first-branch'`, and the result is reported as a widening or a narrowing accordingly. |
| An enum larger than the dialect's cap | Truncation makes legal values unrepresentable, with no error near the cause. Opt in with `enumOverflow: 'truncate'`. |
| Nesting deeper than the dialect's cap | Collapsing a subtree to an unconstrained value does not downgrade the contract, it deletes it. Opt in with `depthOverflow: 'collapse'`. |
| A keyword the module does not model | Dropping something it cannot classify moves the accepted set in an unknown direction, so the report would be wrong rather than incomplete, and the residual would let the difference through. |
| A recursive or unresolvable `$ref` | Covered above. Remote references are never fetched: a downgrade computed against a document that can change underneath it has an expiry date nobody tracks. |
| An `allOf` whose branches disagree | Two different `pattern`s have no conjunction this module will invent. Two enums with an empty intersection, or a closed branch beside a branch adding properties, describe a tool that can never be called at all. |
| A tuple `items`, a boolean subschema, a non-object argument schema | Shapes outside the modelled subset, refused rather than silently reinterpreted. |

Dialects are described by what they **accept**, never by what they reject, and `createDialect` rejects a keyword list it cannot model. A reject list is written from whatever the integration happened to trip over, which means every keyword nobody has tried yet is treated as supported and passes through unexamined.

## The residual validator says whose fault it was

`residual.check(args)` validates incoming arguments against the original contract, and that much is the check the naive suite believed it was already performing. The useful part is the second pass. Every violation is labelled:

- `shown-and-ignored`: the degraded schema forbade this too. The model was told the rule and broke it. Retrying, or a better prompt, may help.
- `unenforced-by-degraded`: the degraded schema accepted it. The model was never told. No amount of retrying will help, because the constraint is not in the copy it is decoding against.

Those two failures are indistinguishable in a log that says "invalid arguments", and they have nothing in common. One is a model problem, the other is a schema problem you now have a witness for.

Lost constraints are also restated in the surviving `description`, so the model at least reads them in prose. That is a mitigation, not enforcement: it changes nothing about what the degraded schema accepts, and the tests assert exactly that.

## Tools in the shape you already have

Nobody has a `ToolSpec` on disk. They have an Anthropic tools array, an OpenAI function tool, or whatever an MCP server answered to `tools/list`. The schema inside is the same JSON Schema in each, so `downgradeProviderTools` finds it, downgrades it, and puts the degraded copy back where it came from:

```ts
import { downgradeProviderTools, DIALECTS } from 'toolspec-downgrade';

const batch = downgradeProviderTools(tools, { dialect: DIALECTS['openapi-subset'] });

await client.messages.create({ ...request, tools: batch.tools });   // same shape it arrived in
const residual = batch.results[0].residual;                         // same result as downgradeTool
```

| Shape | Recognised by |
| --- | --- |
| Anthropic | `{ name, input_schema }` |
| OpenAI Chat Completions | `{ type: 'function', function: { name, parameters } }` |
| OpenAI Responses | `{ type: 'function', name, parameters }` |
| MCP tool listing | `{ name, inputSchema }` |
| This module, and a Gemini function declaration written with lowercase JSON Schema types | `{ name, parameters }` |

The input can be one definition, an array, a request body or `tools/list` result holding a `tools` array, or a `functionDeclarations` block.

Two decisions are worth knowing about. **Every field the module does not own survives.** `cache_control`, an MCP `title` and `annotations` are somebody's decision, and a rewriter that returns a fresh object quietly reverts them. **A provider-hosted tool is passed through and listed, not guessed at.** `{ type: 'web_search_20250305', name: 'web_search' }` has no argument schema on the client side, so there is no contract here to lose; it comes back untouched in `batch.tools`, in its original position, and is named in `batch.passedThrough`. An entry with neither a schema nor a hosted type tag is a typo, and is refused.

The one field that does not survive unconditionally is OpenAI's `strict: true`, because it is a claim about the schema beside it. Strict mode rests on every object being closed and every property being required. When the definition met that as written and the rewrite removed `required` or `additionalProperties: false` anywhere in it, the degraded definition comes back with `strict: false` and the report gains a loss:

```
[widening] strict at (the argument object) (written at #/function/strict)
```

It is set to false rather than deleted because a missing flag is not the same as false on every endpoint (the Responses API defaults it to true, as far as its documentation says). A dialect that keeps both keywords keeps the flag, and a definition that did not meet strict mode before the rewrite is left exactly as its author wrote it.

`readProviderTool` and `writeProviderTool` are the two halves on their own, which also makes them a shape converter: read an MCP listing, write Anthropic tools.

## In CI

The question "did swapping the provider widen a contract" belongs in the pipeline, next to the tools file it is about:

```bash
npx toolspec-downgrade --dialect openapi-subset tools.json > tools.degraded.json
```

```
1 tool(s) downgraded for "openapi-subset": 3 constraint(s) lost, 1 tool(s) widened, 1 passed through, 0 refused.
```

Standard output is JSON: `tools` is the degraded list in its original shape, ready to send, and `report` carries every loss with its checked witness. The summary goes to standard error so the redirect above stays clean. `--format text` prints the loss report instead, and `-` or no file reads standard input.

| Exit code | Meaning |
| --- | --- |
| 0 | Nothing the policy objects to. |
| 1 | A loss matched `--fail-on`: `widening` (the default), `any`, or `never`. |
| 2 | Bad usage, or a tool was refused. |

A refusal does not stop the run. One recursive `$ref` in a list of twenty would otherwise hide the report for the other nineteen, so refused tools are collected under `refused` with their code and message, and the exit code says so at the end.

`--dialect` takes a preset name or a JSON file, `{ "name": "...", "keywords": [...], "maxEnumSize": 64, "maxDepth": 5 }`, which is how a dialect you tested against a real API gets checked in beside the tools it constrains. `--combinators`, `--enum-overflow`, and `--depth-overflow` are the same opt-ins as the library options.

`examples/agent-loop.mjs` runs the residual validator inside a loop with a stub model, and shows the one decision the attribution exists for: retry a `shown-and-ignored` call, do not retry an `unenforced-by-degraded` one.

## Known limitations

**The modelled keyword subset is small and closed.** `type`, `enum`, `const`, `required`, `properties`, `additionalProperties`, `items`, `minItems`, `maxItems`, `uniqueItems`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `pattern`, `format`, `oneOf`, `anyOf`, `allOf`, `not`, `dependentRequired`. Anything else, including `prefixItems`, `patternProperties`, `propertyNames`, `minProperties`, `if`/`then`/`else`, and `contains`, is refused rather than dropped. That is deliberate, and it means schemas using those keywords have to be rewritten before this module will touch them.

**Only five formats are treated as assertions**: `date-time`, `date`, `email`, `uuid`, and `uri`. Any other format is reported as lost when the dialect drops it, but the loss carries `residualEnforced: false` and no witness, because the module has no rule for what breaking it looks like. The residual validator cannot re-check those constraints either.

**A witness proves a gap exists; the absence of one does not prove the gap is closed.** `witness.kind === 'unavailable'` means no candidate this module knows how to build survived the check, which usually means a surviving keyword masks the loss for those particular values. The loss is still real.

**Inlining makes the output larger.** A definition used ten times becomes ten copies. That is the cost of per-use-site accounting, and it matters if you are close to a provider's schema size limit.

**`pattern` cannot be inverted.** A string constrained by a regular expression can only be synthesised from the schema's own `default` or `examples`, so a schema with neither will produce unavailable witnesses at that node and, in some cases, for its whole tool.

**Gemini's uppercase type names are not normalised.** A declaration written with `type: "OBJECT"` and `"STRING"` is refused as a non-object argument schema rather than silently lowercased. Write the declaration with JSON Schema type names.

**Nothing here talks to a provider.** Dialects are descriptions you write and test against a real API. The three presets are reference points along a capability gradient, not claims about any vendor's current behaviour.

## Test

```bash
npm install
npm test   # 164 tests: witness self-checks, per-use-site attribution, vacuous drops,
           # every refusal path, residual blame, a naive rewriter the suite defeats,
           # provider shapes read and written back, and the command line's exit codes
```

## License

MIT
