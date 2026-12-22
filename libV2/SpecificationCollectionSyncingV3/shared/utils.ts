import { NO_BODY_TYPE, RAW_BODY_TYPES } from './constants';
import { V3Body } from './types';

/**
 * Fields holding a list whose empty value means the same as no value
 */
const LIST_FIELDS: ReadonlySet<string> = new Set(['headers', 'queryParams', 'pathVariables', 'variables']),
  /**
   * Marks a bare Postman variable wrapped into a JSON string by {@link protectBarePostmanVariables}.
   * U+E000 is a private-use character, so it can't clash with real body content.
   */
  PM_VARIABLE_SENTINEL = '',
  /**
   * Matches a sentinel-wrapped Postman variable in serialized JSON, e.g. `"{{customer_id}}"`.
   * Non-greedy so adjacent wrapped variables are each restored independently.
   */
  PM_VARIABLE_SENTINEL_PATTERN = new RegExp(`"${PM_VARIABLE_SENTINEL}([\\s\\S]*?)${PM_VARIABLE_SENTINEL}"`, 'g');

/**
 * Whether a value is a plain object (not an array or null).
 * @param {unknown} value - The value
 * @returns {boolean} Whether it is a plain object
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Order-sensitive deep equality over JSON-shaped values. Strings compare natively, and array lengths and
 * object key counts are checked before recursing, so unequal values usually bail out early.
 * @param {unknown} a - First value
 * @param {unknown} b - Second value
 * @returns {boolean} Whether the values are equal
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }

  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }

    for (let index = 0; index < a.length; index++) {
      if (!deepEqual(a[index], b[index])) {
        return false;
      }
    }

    return true;
  }

  const aRecord = a as Record<string, unknown>,
    bRecord = b as Record<string, unknown>,
    aKeys = Object.keys(aRecord);

  if (aKeys.length !== Object.keys(bRecord).length) {
    return false;
  }

  for (const key of aKeys) {
    if (!Object.hasOwn(bRecord, key) || !deepEqual(aRecord[key], bRecord[key])) {
      return false;
    }
  }

  return true;
}

/**
 * Deep copy of a JSON-shaped value without its `undefined` object members, i.e. what the value is once
 * serialized. Used for everything the sync writes.
 * @param {T} value - The value
 * @returns {T} The copy
 */
export function toJSONValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => {
      return toJSONValue(entry);
    }) as T;
  }

  if (!isRecord(value)) {
    return value;
  }

  const result: Record<string, unknown> = {};

  for (const key of Object.keys(value)) {
    if (value[key] !== undefined) {
      result[key] = toJSONValue(value[key]);
    }
  }

  return result as T;
}

/**
 * Whether a field value is "no value" in the stored form: absent, null, an empty list field, an empty
 * description, or a `none` body.
 * @param {string} key - The field name
 * @param {unknown} value - The field value
 * @returns {boolean} Whether the value is empty
 */
export function isEmptyFieldValue(key: string, value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }

  if (LIST_FIELDS.has(key) && Array.isArray(value) && value.length === 0) {
    return true;
  }

  if (key === 'description' && value === '') {
    return true;
  }

  return key === 'body' && hasNoBody(value as V3Body);
}

/**
 * The comparable form of a field value: what collection-service treats as the same value compares equal.
 * Recursively drops `undefined` and empty members (see {@link isEmptyFieldValue}) and `disabled: false`,
 * which only differ in form from an absent member.
 * @param {string} key - The field name
 * @param {unknown} value - The field value
 * @returns {unknown} The comparable form, `undefined` for an empty value
 */
export function canonicalFieldValue(key: string, value: unknown): unknown {
  if (isEmptyFieldValue(key, value)) {
    return undefined;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => {
      return canonicalFieldValue('', entry);
    });
  }

  if (!isRecord(value)) {
    return value;
  }

  const result: Record<string, unknown> = {};

  for (const member of Object.keys(value)) {
    if (member === 'disabled' && value[member] === false) {
      continue;
    }

    const canonical = canonicalFieldValue(member, value[member]);

    if (canonical !== undefined) {
      result[member] = canonical;
    }
  }

  return result;
}

/**
 * Whether two values of a field are the same once stored.
 * @param {string} key - The field name
 * @param {unknown} a - First value
 * @param {unknown} b - Second value
 * @returns {boolean} Whether they are the same
 */
export function isSameFieldValue(key: string, a: unknown, b: unknown): boolean {
  return a === b || deepEqual(canonicalFieldValue(key, a), canonicalFieldValue(key, b));
}

/**
 * Whether a body is a raw body (its `content` is a string payload in one of the raw languages).
 * @param {V3Body | undefined} body - The body
 * @returns {boolean} Whether it is raw
 */
export function isRawBody(body: V3Body | undefined): boolean {
  return Boolean(body && RAW_BODY_TYPES.has(body.type));
}

/**
 * Whether a body is missing: absent, of type `none`, or an empty raw body without a schema (postman-collection
 * serializes an empty raw body as no body at all, which is what the v2 merge saw).
 * @param {V3Body | undefined} body - The body
 * @returns {boolean} Whether there's no body
 */
export function hasNoBody(body: V3Body | undefined): boolean {
  if (!isRecord(body) || body.type === NO_BODY_TYPE) {
    return true;
  }

  return RAW_BODY_TYPES.has(body.type) && (body.content === undefined || body.content === '') && !body.$type;
}

/**
 * Wraps bare (unquoted) Postman variables — e.g. the `{{customer_id}}` in `{ "id": {{customer_id}} }`
 * — in a sentinel-marked string so the body becomes valid JSON and can be parsed and merged. Variables
 * that already sit inside a JSON string (e.g. `"Bearer {{token}}"`) are left untouched. A JSON-string
 * scanner is used (instead of a regex) so that `{{...}}` occurrences inside string literals are ignored,
 * including strings containing escaped quotes.
 * @param {string} raw - Raw body which may contain bare Postman variables
 * @returns {string} A JSON-parseable body with bare variables sentinel-wrapped
 */
export function protectBarePostmanVariables(raw: string): string {
  let result = '',
    inString = false;

  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];

    if (inString) {
      result += char;

      if (char === '\\') {
        // Copy the escaped character verbatim so an escaped quote (\") doesn't end the string early
        index += 1;

        if (index < raw.length) {
          result += raw[index];
        }
      }
      else if (char === '"') {
        inString = false;
      }

      continue;
    }

    if (char === '"') {
      inString = true;
      result += char;

      continue;
    }

    // A bare Postman variable begins with `{{` while outside of any string literal
    if (char === '{' && raw[index + 1] === '{') {
      const end = raw.indexOf('}}', index + 2);

      if (end !== -1) {
        const token = raw.slice(index, end + 2);

        result += `"${PM_VARIABLE_SENTINEL}${token}${PM_VARIABLE_SENTINEL}"`;
        index = end + 1;

        continue;
      }
    }

    result += char;
  }

  return result;
}

/**
 * Restores bare Postman variables wrapped by {@link protectBarePostmanVariables}, turning
 * `"{{customer_id}}"` in the serialized JSON back into a bare `{{customer_id}}`.
 * @param {string} raw - Serialized JSON possibly containing sentinel-wrapped variables
 * @returns {string} Body with bare variables restored to their original unquoted form
 */
export function restoreBarePostmanVariables(raw: string): string {
  return raw.replace(PM_VARIABLE_SENTINEL_PATTERN, '$1');
}

/**
 * Parses a raw JSON body, bare Postman variables included. Returns `undefined` when it isn't JSON.
 * @param {string} raw - The raw body
 * @returns {{ value: unknown } | undefined} The parsed body, boxed so a parsed `null` isn't lost
 */
export function parseRawJSONBody(raw: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(protectBarePostmanVariables(raw)) };
  }
  catch {
    return undefined;
  }
}
