// Run with: npm run build && node examples/agent-loop.mjs
//
// The residual validator inside an agent loop. The "model" here is a stub that returns
// three tool calls, so the script runs offline; swap `callModel` for a real client and
// send `batch.tools` as the tools field of the request.
import { readFileSync } from 'node:fs';
import { DIALECTS, downgradeProviderTools } from '../dist/index.js';

const tools = JSON.parse(readFileSync(new URL('./tools.anthropic.json', import.meta.url), 'utf8'));
const batch = downgradeProviderTools(tools, { dialect: DIALECTS['openapi-subset'] });
const residuals = new Map(batch.results.map((result) => [result.tool.name, result.residual]));

// What a model decoding against the degraded schema can plausibly return.
function* callModel(_tools) {
  yield { name: 'search_orders', input: { mode: 'fast', limit: 10 } };
  yield { name: 'search_orders', input: { mode: 'fast', limit: 10, tags: ['a'], customer: 'c_1' } };
  yield { name: 'search_orders', input: { mode: 'fastest', limit: 10 } };
}

for (const call of callModel(batch.tools)) {
  const verdict = residuals.get(call.name)?.check(call.input) ?? { ok: true };
  if (verdict.ok) {
    console.log(`run    ${call.name} ${JSON.stringify(call.input)}`);
    continue;
  }
  // 'shown-and-ignored' is worth a retry: the model saw the rule. 'unenforced-by-degraded'
  // is not: the rule is missing from the schema it decodes against, so say it in words.
  const retry = verdict.violations.some((violation) => violation.attribution === 'shown-and-ignored');
  console.log(`${retry ? 'retry ' : 'reject'} ${call.name} ${JSON.stringify(call.input)}`);
  for (const violation of verdict.violations) {
    console.log(`         ${violation.attribution} ${violation.instancePath || '/'}: ${violation.message}`);
  }
}
