/**
 * Request identity: a request is identified by its method and unresolved URL path, and two identifiers
 * match when their path parameters line up (mirrors the v2 sync's `getRequestIdentifier` and
 * `matchIdentifiers`).
 */
import { getV3UrlPath } from './UrlParser';

import { DEFAULT_REQUEST_METHOD, V3Node } from '../../shared';

/**
 * Checks if a path component is a parameter, in either `:xyz` or `{{xyz}}` form.
 * @param {string} component - The component to check
 * @returns {boolean} True if the component is a parameter
 */
function isParameterComponent(component: string): boolean {
  if (!component) {
    return false;
  }

  if (component.startsWith(':') && component.length > 1) {
    return true;
  }

  return component.startsWith('{{') && component.endsWith('}}') && component.length > 4;
}

/**
 * The identifier of an HTTP request: its method (upper-cased, as postman-collection stores it) followed by
 * its unresolved URL path, e.g. `GET/pets/:petId`.
 * @param {V3Node} request - The `http-request` node
 * @returns {string} The identifier
 */
export function getRequestIdentifier(request: V3Node): string {
  const method = typeof request.method === 'string' && request.method ? request.method : DEFAULT_REQUEST_METHOD;

  return method.toUpperCase() + getV3UrlPath(request.url as string | undefined);
}

/**
 * Matches two identifiers by comparing their components:
 * - both must have the same number of components when split by `/`
 * - text components must match exactly
 * - parameter components (`:xyz` or `{{xyz}}`) match each other at the same position, whatever their names
 * @param {string} identifier1 - First identifier
 * @param {string} identifier2 - Second identifier
 * @returns {boolean} True if the identifiers match
 */
export function matchIdentifiers(identifier1: string, identifier2: string): boolean {
  if (!identifier1 || !identifier2) {
    return false;
  }

  const components1 = identifier1.split('/'),
    components2 = identifier2.split('/');

  if (components1.length !== components2.length) {
    return false;
  }

  for (let index = 0; index < components1.length; index++) {
    const isParam1 = isParameterComponent(components1[index]),
      isParam2 = isParameterComponent(components2[index]);

    if (isParam1 && isParam2) {
      continue;
    }

    if (isParam1 || isParam2 || components1[index] !== components2[index]) {
      return false;
    }
  }

  return true;
}
