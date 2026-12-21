import { SyncOptions } from './types';

/**
 * Number of spaces a merged JSON body is serialized with
 */
export const SPACE_COUNT = 2;

/**
 * Node kinds the sync reads and writes. Any other kind is left as stored.
 */
export const NODE_KINDS = {
  COLLECTION: 'collection',
  HTTP_REQUEST: 'http-request',
  HTTP_EXAMPLE: 'http-example'
} as const;

/**
 * Body types whose `content` is a raw string (v2 `mode: 'raw'`, one per raw language)
 */
export const RAW_BODY_TYPES: ReadonlySet<string> = new Set(['text', 'json', 'xml', 'html', 'javascript']);

/**
 * The body type of a request without a body
 */
export const NO_BODY_TYPE = 'none';

/**
 * Default request method (as in postman-collection)
 */
export const DEFAULT_REQUEST_METHOD = 'GET';

/**
 * Headers carried over from the stored request when the specification-generated one doesn't have them
 */
export const IMPLICIT_HEADERS: ReadonlySet<string> = new Set(['Accept', 'Content-Type']);

/**
 * Authentication types with special merge handling
 */
export const AUTH_TYPES = {
  BASIC: 'basic',
  BEARER: 'bearer',
  DIGEST: 'digest',
  API_KEY: 'apikey',
  OAUTH2: 'oauth2'
} as const;

/**
 * Credential keys the specification owns, by auth type. Every other credential keeps its stored value.
 */
export const ALLOWED_AUTH_PARAM_KEYS_BY_TYPE: Record<string, ReadonlySet<string>> = {
  [AUTH_TYPES.API_KEY]: new Set(['in', 'key']),
  [AUTH_TYPES.OAUTH2]: new Set([
    'scope',
    'authUrl',
    'authorizationUrl',
    'accessTokenUrl',
    'tokenUrl',
    'grant_type',
    'refreshUrl',
    'refresh_token_url',
    // OAS 3.2 device authorization flow (RFC 8628)
    'deviceAuthorizationUrl'
  ])
};

/**
 * The credential keys the v3 model stores for each auth type, in the order it stores them (the v3 credential
 * schemas of `@postman/runtime.models`, which collection-service validates against). A v3 auth only holds these:
 * other keys are dropped. Types not listed (`apikey` among them) take any key, in the order given.
 */
export const V3_AUTH_CREDENTIAL_KEYS: Record<string, readonly string[]> = {
  awsv4: ['region', 'service', 'secretKey', 'accessKey', 'sessionToken', 'addAuthDataToQuery', 'source', 'profile'],
  basic: ['username', 'password'],
  bearer: ['token'],
  hawk: [
    'includePayloadHash', 'timestamp', 'delegation', 'app', 'extraData', 'nonce', 'user', 'algorithm', 'authKey',
    'authId'
  ],
  oauth1: [
    'addParamsToHeader', 'addEmptyParamsToSign', 'includeBodyHash', 'signatureMethod', 'realm', 'nonce',
    'timestamp', 'verifier', 'callback', 'tokenSecret', 'token', 'consumerSecret', 'consumerKey', 'version',
    'privateKey', 'disableHeaderEncoding'
  ],
  oauth2: [
    'clientId', 'headerPrefix', 'accessTokenUrl', 'authUrl', 'tokenName', 'tokenType', 'addTokenTo',
    'refreshTokenUrl', 'code_verifier', 'challengeAlgorithm', 'clientSecret', 'scope', 'state',
    'client_authentication', 'redirect_uri', 'grant_type', 'accessToken', 'refreshRequestParams',
    'tokenRequestParams', 'authRequestParams', 'useBrowser', 'username', 'password', 'refresh_token', 'token_id',
    'enableTokenRefresh', 'audience', 'resource', 'id'
  ],
  edgegrid: [
    'headersToSign', 'baseURL', 'timestamp', 'nonce', 'clientSecret', 'clientToken', 'accessToken', 'maxBodySize'
  ],
  jwt: [
    'algorithm', 'secret', 'privateKey', 'isSecretBase64Encoded', 'addTokenTo', 'payload', 'queryParamKey', 'header',
    'headerPrefix'
  ],
  digest: [
    'algorithm', 'disableRetryRequest', 'username', 'password', 'realm', 'nonce', 'opaque', 'qop', 'clientNonce',
    'nonceCount'
  ],
  ntlm: ['username', 'password', 'domain', 'workstation', 'disableRetryRequest'],
  asap: ['alg', 'claims', 'sub', 'kid', 'aud', 'iss', 'privateKey', 'exp'],
  azure: [
    'accountKey', 'resourceName', 'resourceUri', 'apiVersion', 'useDeploymentBasedUrl', 'apiKey', 'baseURL',
    'useDeploymentBasedUrls'
  ],
  sasl: ['mechanism', 'username', 'password'],
  inherit: ['id']
};

/**
 * Collection variables synced by default
 */
export const DEFAULT_SYNCED_VARIABLE_KEYS: readonly string[] = ['baseUrl'];

/**
 * Most targets one `delete` op carries (collection-service's limit)
 */
export const MAX_DELETE_TARGETS = 400;

export const DEFAULT_SYNC_OPTIONS: Required<SyncOptions> = {
  syncExamples: false,
  deleteOrphanedRequests: false
};
