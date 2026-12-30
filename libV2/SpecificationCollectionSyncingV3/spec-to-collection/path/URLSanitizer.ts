/**
 * The key a request's specification type data is found by: its lower-cased method + unresolved path with
 * `{param}` / `{{param}}` path segments normalised to `:param` (mirrors the v2 type-data mapping's
 * `sanitizeUrl((method + path).toLowerCase())`). Unlike request matching, parameter names count.
 */
import { getRequestIdentifier } from './PathMatcher';

import { V3Node } from '../../shared';

/**
 * Converts `{param}` to `{{param}}`, then whole `{{param}}` path segments to `:param`.
 * @param {string} url - The URL or identifier
 * @returns {string} The sanitized URL
 */
export function sanitizeUrl(url: string): string {
  if (typeof url !== 'string') {
    return '';
  }

  // Every {text} becomes {{text}} (text can't contain `/`, `{` or `}`); {{text}} stays as it is
  let sanitized = url.replace(/(\{[^/{}]+\})/g, (match: string, p1: string, offset: number, string: string) => {
    if (string[offset - 1] === '{' && string[offset + match.length + 1] !== '}') {
      return match;
    }

    return `{${p1}}`;
  });

  // /{{path}}/{{file}}.{{format}}/{{hello}} => /:path/{{file}}.{{format}}/:hello
  const pathVariables = sanitized.match(/(\/\{\{[^/{}]+\}\})(?=\/|$)/g);

  if (pathVariables) {
    pathVariables.forEach((match) => {
      sanitized = sanitized.replace(match, match.replace(/{{/g, ':').replace(/}}/g, ''));
    });
  }

  return sanitized;
}

/**
 * The type-data key of a request.
 * @param {V3Node} request - The `http-request` node (method and URL)
 * @returns {string} The key
 */
export function getTypeDataKey(request: V3Node): string {
  return sanitizeUrl(getRequestIdentifier(request).toLowerCase());
}
