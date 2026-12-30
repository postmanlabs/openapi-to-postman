/**
 * URL string helpers for the v3 model, where a request's URL is one string (query string included).
 * They mirror how postman-collection reads and writes URLs, so the v3 sync identifies and rebuilds URLs the
 * way the v2 sync did:
 *  - parsing follows `postman-url-encoder/parser`: `{{variables}}` are opaque, the hash is cut first, then
 *    the query, then the protocol; the path is everything after the host's first `/`;
 *  - the query string follows postman-collection's `Url#toString` / `QueryParam.unparse`.
 */
import { V3KeyValue } from '../../shared';

type SplitUrl = {
  /** The URL up to (not including) its query string and hash */
  base: string;
  /** The query string, without `?` */
  query?: string;
  /** The hash, without `#` */
  hash?: string;
  /** `base` with every `{{variable}}` blanked out (same length), so separators inside variables are skipped */
  baseMask: string;
};

const REGEX_ALL_VARIABLES = /{{[^{}]*}}/g,
  // Variables in query param keys/values, which are never percent-encoded (`Substitutor.REGEX_EXTRACT_VARS`)
  REGEX_EXTRACT_VARS = /{{([^{}]*?)}}/g,
  PROTOCOL_SEPARATOR = '://',
  FILE_PROTOCOL = 'file',
  MASK_CHAR = '_';

/**
 * Blanks out every `{{variable}}` of a string with the same number of placeholder characters, so the
 * positions of URL separators outside variables are unchanged.
 * @param {string} url - The URL
 * @returns {string} The mask
 */
function maskVariables(url: string): string {
  return url.replace(REGEX_ALL_VARIABLES, (variable) => {
    return MASK_CHAR.repeat(variable.length);
  });
}

/**
 * Splits a URL into the part before its query string, its query string and its hash.
 * @param {string} url - The URL
 * @returns {SplitUrl} The parts
 */
function splitUrl(url: string): SplitUrl {
  const raw = url.trimStart();

  let mask = maskVariables(raw),
    base = raw,
    query: string | undefined,
    hash: string | undefined,
    index = mask.indexOf('#');

  if (index !== -1) {
    hash = base.slice(index + 1);
    base = base.slice(0, index);
    mask = mask.slice(0, index);
  }

  index = mask.indexOf('?');

  if (index !== -1) {
    query = base.slice(index + 1);
    base = base.slice(0, index);
    mask = mask.slice(0, index);
  }

  return { base, query, hash, baseMask: mask };
}

/**
 * Splits `value` on `separator` wherever `mask` has it (i.e. outside variables).
 * @param {string} value - The string
 * @param {string} mask - Its variable mask
 * @param {string} separator - A single-character separator
 * @returns {string[]} The segments
 */
function splitOutsideVariables(value: string, mask: string, separator: string): string[] {
  const segments: string[] = [];

  let start = 0;

  for (let index = 0; index < mask.length; index++) {
    if (mask[index] === separator) {
      segments.push(value.slice(start, index));
      start = index + 1;
    }
  }

  segments.push(value.slice(start));

  return segments;
}

/**
 * Where the host (user info and port included) of a URL is: after the protocol, up to the first `/`.
 * @param {string} baseMask - The variable mask of the URL's part before its query string and hash
 * @returns {{ start: number, end: number }} Its position; `end` is the mask's length when the URL has no path
 */
function locateHost(baseMask: string): { start: number; end: number } {
  // Backslashes outside variables count as path separators
  const mask = baseMask.replace(/\\/g, '/'),
    protocolIndex = mask.indexOf(PROTOCOL_SEPARATOR);

  let start = 0;

  if (protocolIndex !== -1) {
    start = protocolIndex + PROTOCOL_SEPARATOR.length;

    // `protocol:////host/path` -> `protocol://host/path`, and `file:////path` -> `file:///path`
    const leadingSlashes = (/^\/+/).exec(mask.slice(start))?.[0].length ?? 0,
      isFile = mask.slice(0, protocolIndex).toLowerCase() === FILE_PROTOCOL;

    start += leadingSlashes - (leadingSlashes > 0 && isFile ? 1 : 0);
  }

  const pathIndex = mask.indexOf('/', start);

  return { start, end: pathIndex === -1 ? mask.length : pathIndex };
}

/**
 * The host of a URL, user info and port included.
 * @param {string} url - The URL
 * @returns {string} The host, empty when the URL has none
 */
export function getV3UrlHost(url: string): string {
  const { base, baseMask } = splitUrl(url),
    { start, end } = locateHost(baseMask);

  return base.slice(start, end);
}

/**
 * A URL with its host replaced, everything else kept as it is.
 * @param {string} url - The URL
 * @param {Function} mapHost - Gives the new host from the current one
 * @returns {string} The URL
 */
export function mapV3UrlHost(url: string, mapHost: (host: string) => string): string {
  const { baseMask } = splitUrl(url),
    { start, end } = locateHost(baseMask),
    // `splitUrl` positions are relative to the URL without its leading whitespace
    offset = url.length - url.trimStart().length;

  return url.slice(0, offset + start) + mapHost(url.slice(offset + start, offset + end)) + url.slice(offset + end);
}

/**
 * The path segments of a URL, as postman-collection parses them (`Url.parse(url).path`): everything after
 * the first `/` that follows the protocol and host, split on `/`. `undefined` when the URL has no path.
 * @param {string | undefined} url - The URL
 * @returns {string[] | undefined} The path segments
 */
export function getV3UrlPathSegments(url: string | undefined): string[] | undefined {
  if (!url || typeof url !== 'string') {
    return undefined;
  }

  const { base, baseMask } = splitUrl(url),
    { end } = locateHost(baseMask);

  if (end === baseMask.length) {
    return undefined;
  }

  return splitOutsideVariables(base.slice(end + 1), baseMask.slice(end + 1).replace(/\\/g, '/'), '/');
}

/**
 * A URL's unresolved path with a leading `/` (postman-collection's `Url#getPath(true)`).
 * @param {string | undefined} url - The URL
 * @returns {string} The path
 */
export function getV3UrlPath(url: string | undefined): string {
  const segments = getV3UrlPathSegments(url);

  return `/${segments ? segments.join('/') : ''}`;
}

/**
 * Percent-encodes `&`, `#` (and `=` for keys) outside variables, as postman-collection's query param
 * normalisation does, so the query string re-parses to the same params.
 * @param {string} value - A param key or value
 * @param {boolean} encodeEquals - Whether to encode `=` (keys)
 * @returns {string} The normalised string
 */
function normalizeQueryComponent(value: string, encodeEquals: boolean): string {
  if (!value) {
    return value;
  }

  if (!value.includes('&') && !value.includes('#') && !(encodeEquals && value.includes('='))) {
    return value;
  }

  const encode = (part: string): string => {
    let encoded = part.replace(/&/g, '%26').replace(/#/g, '%23');

    if (encodeEquals) {
      encoded = encoded.replace(/=/g, '%3D');
    }

    return encoded;
  };

  let result = '',
    pointer = 0;

  for (const match of value.matchAll(REGEX_EXTRACT_VARS)) {
    const index = match.index ?? 0;

    result += encode(value.slice(pointer, index)) + match[0];
    pointer = index + match[0].length;
  }

  return result + encode(value.slice(pointer));
}

/**
 * The query string of a list of query params (postman-collection's `QueryParam.unparse` plus the
 * `Url#toString` rule for an empty result), without `?`. `undefined` means the URL gets no `?` at all.
 * @param {V3KeyValue[] | undefined} params - The query params
 * @returns {string | undefined} The query string
 */
export function buildQueryString(params: V3KeyValue[] | undefined): string | undefined {
  if (!params || params.length === 0) {
    return undefined;
  }

  const enabled = params.filter((param) => {
      return param?.disabled !== true;
    }),
    queryString = enabled
      .map((param) => {
        let unparsed = typeof param.key === 'string' ? normalizeQueryComponent(param.key, true) : '';

        if (typeof param.value === 'string') {
          unparsed += `=${normalizeQueryComponent(param.value, false)}`;
        }

        return unparsed;
      })
      .join('&');

  // Either all params are disabled, or a single one is like `{ key: '' }` (`http://localhost?`), in which
  // case the `?` stays
  if (queryString === '') {
    return enabled.length > 0 ? '' : undefined;
  }

  return queryString;
}

/**
 * Whether two URLs are the same apart from their query strings (same part before the query, same hash).
 * @param {string} url1 - First URL
 * @param {string} url2 - Second URL
 * @returns {boolean} Whether they are
 */
export function isSameUrlBeyondQuery(url1: string, url2: string): boolean {
  const split1 = splitUrl(url1),
    split2 = splitUrl(url2);

  return split1.base === split2.base && split1.hash === split2.hash;
}

/**
 * A URL with its query string rebuilt from `params` (keeping everything before it, and its hash).
 * @param {string} url - The URL
 * @param {V3KeyValue[] | undefined} params - The query params
 * @returns {string} The URL
 */
export function withQueryParams(url: string, params: V3KeyValue[] | undefined): string {
  const { base, hash } = splitUrl(url),
    queryString = buildQueryString(params);

  return `${base}${queryString === undefined ? '' : `?${queryString}`}${hash === undefined ? '' : `#${hash}`}`;
}
