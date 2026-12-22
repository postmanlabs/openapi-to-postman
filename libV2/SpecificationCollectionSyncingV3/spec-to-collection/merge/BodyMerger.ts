/**
 * Body merges. Mirrors the v2 sync's `BodyMerger` over v3 bodies, where a v2 raw body (`mode: 'raw'` plus
 * a language) is a v3 body of one of the raw types with a `content` string.
 */
import _ from 'lodash';

import {
  SPACE_COUNT,
  V3Body,
  deepEqual,
  hasNoBody,
  isRawBody,
  isSameFieldValue,
  parseRawJSONBody,
  protectBarePostmanVariables,
  restoreBarePostmanVariables
} from '../../shared';

/**
 * Deep merges two parsed bodies: the specification-generated one decides the keys, a stored value is kept
 * for a key both have. If either isn't a plain object, or the stored one is `{}`, the specification's wins.
 * @param {unknown} latest - The specification-generated body (source of truth for structure)
 * @param {unknown} stored - The stored body (source of truth for values)
 * @returns {unknown} The merged body
 */
function deepMergeBodyObjects(latest: unknown, stored: unknown): unknown {
  if (!_.isPlainObject(latest) || !_.isPlainObject(stored)) {
    return latest;
  }

  const latestObject = latest as Record<string, unknown>,
    storedObject = stored as Record<string, unknown>;

  if (Object.keys(storedObject).length === 0) {
    return latestObject;
  }

  const result: Record<string, unknown> = {};

  Object.keys(latestObject).forEach((key) => {
    if (!Object.hasOwn(storedObject, key)) {
      result[key] = latestObject[key];

      return;
    }

    const latestValue = latestObject[key],
      storedValue = storedObject[key];

    if (_.isPlainObject(latestValue) && _.isPlainObject(storedValue)) {
      result[key] = deepMergeBodyObjects(latestValue, storedValue);
    }
    else if (_.isPlainObject(latestValue) && !_.isEmpty(latestValue)) {
      result[key] = latestValue;
    }
    else {
      result[key] = storedValue;
    }
  });

  return result;
}

/**
 * Merges raw JSON bodies (see {@link deepMergeBodyObjects}), bare Postman variables included. When either
 * isn't JSON, the specification's body wins.
 * @param {string | undefined} latestContent - The specification-generated raw body
 * @param {string | undefined} storedContent - The stored raw body
 * @returns {string | undefined} The merged raw body
 */
export function mergeRawContent(
  latestContent: string | undefined,
  storedContent: string | undefined
): string | undefined {
  if (!latestContent) {
    return undefined;
  }

  if (!storedContent) {
    return latestContent;
  }

  try {
    const latest = JSON.parse(protectBarePostmanVariables(latestContent)),
      stored = JSON.parse(protectBarePostmanVariables(storedContent));

    return restoreBarePostmanVariables(JSON.stringify(deepMergeBodyObjects(latest, stored), null, SPACE_COUNT));
  }
  catch {
    return latestContent;
  }
}

/**
 * Merges a request body:
 *  - no stored body: the specification's;
 *  - both raw: the specification's body (type, `$type`) with the merged content;
 *  - the specification's raw, the stored one not: the specification's;
 *  - the specification's not raw (form data, URL-encoded, file, GraphQL): the stored body, whatever its type.
 * An empty raw body without a schema from the specification counts as not raw: it is what an empty v2 body
 * object (`{}`, no mode, which the converter generates for a request without a JSON body) converts to, and the
 * v2 merge treated that as a body of another mode. The caller handles a specification without a body (the
 * stored body is kept).
 * @param {V3Body} latestBody - The specification-generated body
 * @param {V3Body | undefined} storedBody - The stored body
 * @returns {V3Body} The merged body
 */
export function mergeRequestBody(latestBody: V3Body, storedBody: V3Body | undefined): V3Body {
  if (hasNoBody(storedBody)) {
    return latestBody;
  }

  const stored = storedBody as V3Body;

  if (hasNoBody(latestBody)) {
    return stored;
  }

  if (isRawBody(latestBody) && isRawBody(stored)) {
    return {
      ...latestBody,
      // An empty specification body merges to nothing; it stays empty (v3 raw bodies always have content)
      content:
        mergeRawContent(latestBody.content as string | undefined, stored.content as string | undefined) ??
        latestBody.content
    };
  }

  if (isRawBody(latestBody)) {
    return latestBody;
  }

  return stored;
}

/**
 * Whether a merged body is the stored one: equal once stored, or both raw JSON bodies of the same type and
 * `$type` whose parsed contents are equal (they only differ in formatting, which the sync then keeps).
 * @param {V3Body | undefined} merged - The merged body
 * @param {V3Body | undefined} stored - The stored body
 * @returns {boolean} Whether the bodies are the same
 */
export function isSameBody(merged: V3Body | undefined, stored: V3Body | undefined): boolean {
  if (isSameFieldValue('body', merged, stored)) {
    return true;
  }

  if (!merged || !stored || typeof merged.content !== 'string' || typeof stored.content !== 'string') {
    return false;
  }

  if (!isSameFieldValue('body', { ...merged, content: '' }, { ...stored, content: '' })) {
    return false;
  }

  const mergedContent = parseRawJSONBody(merged.content),
    storedContent = mergedContent && parseRawJSONBody(stored.content);

  return Boolean(mergedContent && storedContent && deepEqual(mergedContent.value, storedContent.value));
}
