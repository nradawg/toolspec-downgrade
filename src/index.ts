/**
 * toolspec-downgrade
 *
 * Rewrite a tool schema for a provider that speaks a smaller dialect of JSON Schema,
 * and account for every constraint the rewrite gives up.
 *
 * The rewrite is the easy half and the half that lies. Constraints only ever leave a
 * schema, and a constraint that leaves the schema does not leave the handler: the
 * model decodes against the copy the provider accepted, while the handler still
 * expects the copy you wrote. This module reports that difference as a list of losses,
 * each with a concrete argument object proving it, and hands back a residual validator
 * that says which side of the gap a bad call came from.
 */

export {
  type ConstraintLoss,
  type AttributedViolation,
  DowngradeError,
  type DowngradeErrorCode,
  type DowngradeOptions,
  type DowngradeResult,
  downgradeTool,
  downgradeTools,
  formatLossReport,
  mergeSchemas,
  type Residual,
  type ResidualVerdict,
  type ToolSpec,
  type ViolationAttribution,
} from './downgrade.js';

export {
  detectToolShape,
  downgradeProviderTool,
  downgradeProviderTools,
  type PassedThroughTool,
  type ProviderDowngradeBatch,
  type ProviderDowngradeResult,
  readProviderTool,
  type ReadTool,
  type ToolShape,
  unwrapToolList,
  writeProviderTool,
} from './adapters.js';

export { createDialect, type Dialect, DialectError, type DialectInit, DIALECTS } from './dialect.js';

export {
  accepts,
  ANNOTATION_KEYWORDS,
  ASSERTION_KEYWORDS,
  MODELLED_FORMATS,
  type SchemaObject,
  validate,
  type Violation,
} from './validate.js';

export { synthesize, type Witness } from './witness.js';
