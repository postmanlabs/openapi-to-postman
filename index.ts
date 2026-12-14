'use strict';
import _ from 'lodash';
import type {
  SpecificationInput,
  Options,
  Callback,
  SyncOptions,
  OptionsCriteria,
  OptionDefinition,
  OptionsRecord,
  BundleResult,
  FilesResult,
  ValidationResult,
  CollectionResult,
  ContractTestOptions,
  ContractTestResult,
  SpecValidationErrorCode
} from './types';

export type {
  Options,
  SyncOptions,
  Callback,
  CollectionResult,
  ContractTestOptions,
  ContractTestResult,
  ConversionIssue,
  BundleResult,
  FilesResult,
  ValidationResult,
  SpecValidationErrorCode,
  SpecValidationErrorMeta
} from './types';

const { MODULE_VERSION } = require('../lib/schemapack.js');
const SchemaPack = require('../lib/schemapack.js').SchemaPack;
const UserError = require('../lib/common/UserError');
const specValidationErrors = require('../lib/common/specValidationErrors.js');
const { assignErrorCode } = specValidationErrors;

/**
 * Codes for known specification authoring errors, attached as `code` to validation results and errors
 */
export const SPEC_VALIDATION_ERROR_CODES: { readonly [Code in SpecValidationErrorCode]: Code } =
  specValidationErrors.SPEC_VALIDATION_ERROR_CODES;

/**
 * Returns the user-facing message for a specification validation error code
 * @param {unknown} code - Validation error code, as attached to validation results and errors
 * @param {unknown} [meta] - Details reported along with the code
 * @param {string} [expectedVersion] - Version the specification is set up as (2.0, 3.0, 3.1 or 3.2), used when meta
 * doesn't carry it
 * @returns {string | undefined} The message, or undefined for an unknown code or incomplete meta
 */
export function getSpecValidationErrorMessage(
  code: unknown,
  meta?: unknown,
  expectedVersion?: string
): string | undefined {
  return specValidationErrors.getSpecValidationErrorMessage(code, meta, expectedVersion);
}

const DEFAULT_INVALID_ERROR = 'Provided definition is invalid';

/**
 * Creates the error returned when the specification fails validation, carrying the validation code and meta if any
 * @param {object} schema - The SchemaPack instance that failed validation
 * @returns {Error} UserError with the validation reason
 */
function createValidationError(schema: { validationResult?: ValidationResult | null }): Error {
  const error = new UserError(_.get(schema, 'validationResult.reason', DEFAULT_INVALID_ERROR));

  return assignErrorCode(error, schema.validationResult);
}

/**
 * Converts an OpenAPI specification to a Postman Collection (v1 API)
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @param {Options} options - Conversion options
 * @param {Callback} cb - Callback function with conversion result
 * @returns {void}
 */
export function convert(input: SpecificationInput, options: Options, cb: Callback): void {
  var schema = new SchemaPack(input, options);

  if (schema.validated) {
    return schema.convert(cb);
  }
  return cb(createValidationError(schema));
}

/**
 * Converts an OpenAPI specification to a Postman Collection (v2 API)
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @param {Options} options - Conversion options
 * @param {Callback} cb - Callback function with conversion result
 * @returns {void}
 */
export function convertV2(input: SpecificationInput, options: Options, cb: Callback): void {
  var schema = new SchemaPack(input, options, MODULE_VERSION.V2);

  if (schema.validated) {
    return schema.convertV2(cb);
  }

  return cb(createValidationError(schema));
}

/**
 * Converts an OpenAPI specification to a Postman Collection (v2 API) with type fetching enabled
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @param {Options} options - Conversion options
 * @param {Callback} cb - Callback function with conversion result
 * @returns {void}
 */
export function convertV2WithTypes(input: SpecificationInput, options: Options, cb: Callback): void {
  const enableTypeFetching = true;
  var schema = new SchemaPack(input, options, MODULE_VERSION.V2, enableTypeFetching);

  if (schema.validated) {
    return schema.convertV2(cb);
  }

  return cb(createValidationError(schema));
}

/**
 * Rearranges a convertV2WithTypes result into an ordered contract-test collection: requests run in
 * dependency order with values passed between them, followed by a children-first teardown and
 * negative checks. Convert with `generateContractTests: true` and `parametersResolution: 'Example'`
 * so every request carries the status and schema assertions and uses the spec's example values.
 * @param {CollectionResult} conversion - Result of convertV2WithTypes
 * @param {ContractTestOptions} [options] - Excluded operations and headers to send
 * @returns {ContractTestResult} The collection and a summary of its links, inputs and errors
 */
export function buildContractTestCollection(
  conversion: CollectionResult,
  options?: ContractTestOptions
): ContractTestResult {
  return require('../libV2/SpecContractTesting').build(conversion, options);
}

/**
 * Validates an OpenAPI specification
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @returns {ValidationResult} Validation result
 */
export function validate(input: SpecificationInput): ValidationResult {
  var schema = new SchemaPack(input);
  return schema.validationResult;
}

/**
 * Retrieves metadata from an OpenAPI specification
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @param {Callback} cb - Callback function with metadata result
 * @returns {void}
 */
export function getMetaData(input: SpecificationInput, cb: Callback): void {
  var schema = new SchemaPack(input);
  schema.getMetaData(cb);
}

/**
 * Merges and validates an OpenAPI specification
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @param {Callback} cb - Callback function with merge and validation result
 * @returns {void}
 */
export function mergeAndValidate(input: SpecificationInput, cb: Callback): void {
  var schema = new SchemaPack(input);
  schema.mergeAndValidate(cb);
}

/**
 * Gets conversion options
 * @param {string} mode - Mode for options ('document' or 'use')
 * @param {OptionsCriteria} criteria - Criteria for filtering options
 * @returns {OptionDefinition[] | OptionsRecord} Option definitions or option values
 */
export function getOptions(mode?: string, criteria?: OptionsCriteria): OptionDefinition[] | OptionsRecord {
  return SchemaPack.getOptions(mode, criteria);
}

/**
 * Gets sync options
 * @param {string} mode - Mode for options ('document' or 'use')
 * @returns {OptionDefinition[] | OptionsRecord} Option definitions or option values
 */
export function getSyncOptions(mode?: string): OptionDefinition[] | OptionsRecord {
  return SchemaPack.getSyncOptions(mode);
}

/**
 * Detects root files in a multi-file OpenAPI specification
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @returns {Promise<FilesResult>} Promise with detection result
 */
export async function detectRootFiles(input: SpecificationInput): Promise<FilesResult> {
  var schema = new SchemaPack(input);
  return schema.detectRootFiles();
}

/**
 * Detects related files in a multi-file OpenAPI specification
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @returns {Promise<FilesResult>} Promise with detection result
 */
export async function detectRelatedFiles(input: SpecificationInput): Promise<FilesResult> {
  var schema = new SchemaPack(input);
  return schema.detectRelatedFiles();
}

/**
 * Bundles a multi-file OpenAPI specification into a single file
 * @param {SpecificationInput} input - The OpenAPI specification input with optional bundling options
 * @returns {Promise<BundleResult>} Promise with bundled specification
 */
export async function bundle(input: SpecificationInput & { options?: Options }): Promise<BundleResult> {
  var schema = new SchemaPack(input, input.options ?? {});
  return schema.bundle();
}

/**
 * Syncs a Postman Collection with changes from an OpenAPI specification
 * @param {SpecificationInput} input - The OpenAPI specification input
 * @param {Options} options - Conversion options
 * @param {object} currentCollection - The current Postman Collection to sync
 * @param {SyncOptions | null} syncOptions - Sync options
 * @param {Callback} cb - Callback function with sync result
 * @returns {void}
 */
export function syncCollection(
  input: SpecificationInput,
  options: Options,
  currentCollection: object,
  syncOptions: SyncOptions | null,
  cb: Callback
): void {
  const enableTypeFetching = true;
  var schema = new SchemaPack(input, options, MODULE_VERSION.V2, enableTypeFetching);

  if (schema.validated) {
    return schema.syncCollection(currentCollection, syncOptions, cb);
  }

  return cb(createValidationError(schema));
}

export { SchemaPack };

export default {
  convert,
  convertV2,
  convertV2WithTypes,
  validate,
  getMetaData,
  mergeAndValidate,
  getOptions,
  getSyncOptions,
  detectRootFiles,
  detectRelatedFiles,
  bundle,
  syncCollection,
  buildContractTestCollection,
  getSpecValidationErrorMessage,
  SPEC_VALIDATION_ERROR_CODES,
  SchemaPack
};
