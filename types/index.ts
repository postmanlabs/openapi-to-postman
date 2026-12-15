/**
 * Shared type definitions for openapi-to-postmanv2
 */
// ============================================================================
// Core Types
// ============================================================================

export interface SpecificationInput {
  type: 'string' | 'json' | 'file' | 'folder' | 'multiFile';
  data: string | object | { fileName: string; path?: string; content?: string }[];
  origin?: string;
  specificationVersion?: string;
  rootFiles?: { path: string }[];
  bundleFormat?: 'JSON' | 'YAML';
  remoteRefResolver?: (url: string) => Promise<string>;
}

// ============================================================================
// Result Types
// ============================================================================

/**
 * Codes for known specification authoring errors, attached to validation results and errors
 */
export type SpecValidationErrorCode =
  | 'SPEC_EMPTY'
  | 'SPEC_INVALID_FORMAT'
  | 'SPEC_VERSION_MISSING'
  | 'SPEC_VERSION_MISMATCH'
  | 'SPEC_INFO_MISSING'
  | 'SPEC_INFO_TITLE_MISSING'
  | 'SPEC_INFO_VERSION_MISSING'
  | 'SPEC_PATHS_MISSING'
  | 'SPEC_PATHS_INVALID'
  | 'SPEC_SWAGGER_VERSION_INVALID'
  | 'SPEC_DUPLICATE_COMPONENT_NAME'
  | 'SPEC_NO_VALID_PATHS';

/**
 * Additional details for a specification validation error code. Only some codes carry it:
 * - SPEC_VERSION_MISSING: { expected }
 * - SPEC_VERSION_MISMATCH: { expected, foundKey, found }
 * - SPEC_DUPLICATE_COMPONENT_NAME: { kind, name }
 * - SPEC_NO_VALID_PATHS: { reason, example }
 */
export type SpecValidationErrorMeta = Record<string, string>;

// Base result fields
interface BaseResult {
  result: boolean;
  reason?: string;
  error?: Error;
  code?: SpecValidationErrorCode;
  meta?: SpecValidationErrorMeta;
}

export interface ConversionIssue {

  /**
   * What went wrong: a dropped request, a body that breached the size ceiling, or a marker
   * saying the issue list itself was capped.
   */
  type: 'REQUEST_GENERATION_FAILED' | 'BODY_TOO_LARGE' | 'ISSUE_LIMIT_REACHED';

  /** Human readable explanation */
  reason: string;

  /** Path of the operation the issue belongs to */
  path?: string;

  /** Webhook name, when the issue belongs to a webhook rather than a path */
  webhook?: string;

  /** HTTP method of the operation */
  method?: string;

  /** Which part of the operation was affected */
  in?: 'request' | 'response' | 'response~request';

  /** Response code, for response bodies. Null when the body is not tied to a response. */
  responseCode?: string | null;

  /** Name of the saved example the body belongs to, when there is one */
  exampleName?: string;

  /** Media type of the affected body */
  contentType?: string;

  /** Length the generated body would have had, for BODY_TOO_LARGE */
  generatedBodyLength?: number;

  /** Ceiling that was breached, for BODY_TOO_LARGE */
  maxBodyLength?: number;
}

export interface CollectionResult extends BaseResult {
  output?: { type: string; data: object; name?: string }[];
  analytics?: Record<string, number>;
  extractedTypes?: Record<string, object>;
  name?: string;

  /**
   * Non-fatal problems encountered while generating the collection: requests that could not be
   * generated and were left out, and bodies that were truncated for exceeding the size ceiling.
   * Absent when the conversion had no such problems.
   */
  conversionIssues?: ConversionIssue[];
}

export interface ContractTestResult extends CollectionResult {
  summary?: {

    /** Operations left out by `exclude`. */
    excluded: string[];

    /**
     * Values passed between requests: `{ variable, producer: { operation, value }, consumers }`, where
     * `value` is a `$response.body#` pointer and each consumer is `{ operation, param }`.
     */
    links: object[];

    /**
     * Values no response returns: `{ variable, consumers }`. The caller supplies them, e.g. as environment
     * variables; a request that needs a missing one is skipped at run time and fails a check.
     */
    inputs: object[];

    /**
     * Values the requests' auth needs, one entry per auth: `{ auth, in, name, variables, requests }`, e.g.
     * `{ auth: 'apikey', in: 'header', name: 'X-Api-Key', variables: ['apiKey'], requests: 31 }`. The caller
     * supplies them, e.g. as environment variables. Empty when credential headers replace the spec's auth.
     */
    credentials: object[];

    /**
     * What keeps the collection from running as generated: an `exclude` entry that matches nothing, a value
     * whose producer cannot run before its consumer (a dependency cycle), or a value a request body has no
     * place for.
     */
    errors: string[];
  };
}

export interface BundleResult extends BaseResult {
  output?: {
    type: string;
    data: Array<{
      rootFile: { path: string };
      bundledContent: string;
      referenceMap?: object;
    }>;
    specification?: {
      type: string;
      version: string;
    };
  };
  specificationVersion?: string;
}

export interface FilesResult extends BaseResult {
  output?: {
    type: string;
    data: Array<{ path: string }>;
    specification?: {
      type: string;
      version: string;
    };
  };
}

export interface ValidationResult extends BaseResult {
  specificationVersion?: string;
}

export type Callback<T extends BaseResult = CollectionResult> = (
  err: { message: string; name?: string; code?: SpecValidationErrorCode; meta?: SpecValidationErrorMeta } | null,
  result?: T
) => void;

// ============================================================================
// Options Types
// ============================================================================

export type SpecVersion = '2.0' | '3.0' | '3.1';
export type ModuleVersion = 'v1' | 'v2';
export type UsageType = 'CONVERSION' | 'VALIDATION' | 'BUNDLE' | 'SYNC';

export type OptionsRecord = Record<string, boolean | string | number | string[]>;


/**
 * Conversion options for OpenAPI to Postman conversion
 */
export interface Options {

  /** Determines how the requests inside the generated collection will be named */
  requestNameSource?: 'URL' | 'Fallback';

  /** Option for setting indentation character */
  indentCharacter?: 'Space' | 'Tab';

  /** Importing will collapse all folders that have only one child element (V1 only) */
  collapseFolders?: boolean;

  /** Optimizes conversion for large specification (V1 only) */
  optimizeConversion?: boolean;

  /** Request parameter generation based on schema or example (V1 only) */
  requestParametersResolution?: 'Example' | 'Schema';

  /** Response parameter generation based on schema or example (V1 only) */
  exampleParametersResolution?: 'Example' | 'Schema';

  /** Whether disabled parameters of collection should be validated */
  disabledParametersValidation?: boolean;

  /** Parameter generation based on schema or example */
  parametersResolution?: 'Example' | 'Schema';

  /** Folder organization strategy */
  folderStrategy?: 'Paths' | 'Tags';

  /** Enable nested folder hierarchy using tags */
  nestedFolderHierarchy?: boolean;

  /**
   * Add a contract test to each generated request: status code, response body and required response headers.
   * Once a request other than a DELETE succeeds, it is also sent again without each required key and without
   * valid credentials, expecting a rejection. A request the API wrongly accepts is not undone.
   */
  generateContractTests?: boolean;

  /** Whether or not schemas should be faked */
  schemaFaker?: boolean;

  /** Schema resolution nesting limit */
  stackLimit?: number;

  /** Include auth info in example requests */
  includeAuthInfoInExample?: boolean;

  /** Short error messages during validation */
  shortValidationErrors?: boolean;

  /** Properties to ignore during validation */
  validationPropertiesToIgnore?: string[];

  /** Whether MISSING_IN_SCHEMA mismatches should be returned */
  showMissingInSchemaErrors?: boolean;

  /** Show detailed body validation messages */
  detailedBlobValidation?: boolean;

  /** Suggest fixes if available */
  suggestAvailableFixes?: boolean;

  /** Show metadata validation messages */
  validateMetadata?: boolean;

  /** Ignore mismatch for unresolved postman variables */
  ignoreUnresolvedVariables?: boolean;

  /** Enable strict request matching */
  strictRequestMatching?: boolean;

  /** Allow matching of path variables present in URL */
  allowUrlPathVarMatching?: boolean;

  /** Enable optional parameters */
  enableOptionalParameters?: boolean;

  /** Keep implicit headers from OpenAPI specification */
  keepImplicitHeaders?: boolean;

  /** Include webhooks in generated collection (3.1 only) */
  includeWebhooks?: boolean;

  /** Include reference map in output */
  includeReferenceMap?: boolean;

  /** Include deprecated properties */
  includeDeprecated?: boolean;

  /** Always inherit authentication from collection */
  alwaysInheritAuthentication?: boolean;

  /** Preferred request body type when multiple content-types exist */
  preferredRequestBodyType?: 'x-www-form-urlencoded' | 'form-data' | 'raw' | 'first-listed';
}

/**
 * Sync options for collection synchronization
 */
/**
 * Options for generating the spec contract-test collection
 */
export interface ContractTestOptions {

  /** Operations not to run, as `METHOD /path`, where `*` matches anything: `DELETE /pets/{petId}`, `* /x/*`. */
  exclude?: string[];

  /**
   * Headers sent on every request, replacing same-named headers from the spec. Without a value, the value is
   * `{{camelCase(name)}}`. Credential headers (Authorization, Proxy-Authorization, Cookie, or a name with token,
   * key, secret, session or auth) replace the spec's own auth, and the credential checks remove or replace them.
   */
  headers?: Array<{ name: string; value?: string }>;
}

export interface SyncOptions {

  /** Whether to sync response examples from the OpenAPI specification */
  syncExamples?: boolean;

  /**
   * Whether to delete requests and folders that exist in the collection but no longer exist in the
   * OpenAPI specification. Defaults to false, which preserves such orphans.
   */
  deleteOrphanedRequests?: boolean;
}

export interface OptionDefinition {
  name: string;
  id: string;
  type: 'boolean' | 'enum' | 'integer' | 'array';
  default: boolean | string | number | string[];
  availableOptions?: string[];
  description: string;
  external: boolean;
  usage: UsageType[];
  supportedIn: SpecVersion[];
  supportedModuleVersion: ModuleVersion[];
  disabled?: boolean;
}

export interface OptionsCriteria {
  version?: SpecVersion;
  moduleVersion?: ModuleVersion;
  usage?: UsageType[];
  external?: boolean;
}

