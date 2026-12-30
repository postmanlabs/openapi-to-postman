/**
 * Merges of key-value lists (headers, query params, path variables). The specification decides which
 * entries exist and their metadata (description, `$type`); a stored entry with the same key keeps its
 * value (and, for headers and query params, its enabled state).
 */
import { V3KeyValue } from '../../shared';

/**
 * Merges the specification-generated headers with the stored ones, keys matched case-insensitively.
 * Mirrors the v2 sync's `mergeRequestAndResponseHeaders`.
 * @param {V3KeyValue[] | undefined} latestHeaders - The specification-generated headers
 * @param {V3KeyValue[] | undefined} storedHeaders - The stored headers
 * @returns {V3KeyValue[]} The merged headers
 */
export function mergeHeaders(
  latestHeaders: V3KeyValue[] | undefined,
  storedHeaders: V3KeyValue[] | undefined
): V3KeyValue[] {
  if (!latestHeaders || latestHeaders.length === 0) {
    return [];
  }

  if (!storedHeaders || storedHeaders.length === 0) {
    return latestHeaders;
  }

  const storedByKey = new Map<string, V3KeyValue>();

  storedHeaders.forEach((header) => {
    if (header?.key) {
      storedByKey.set(header.key.toLowerCase(), header);
    }
  });

  const merged: V3KeyValue[] = [];

  latestHeaders.forEach((latestHeader) => {
    if (!latestHeader.key) {
      return;
    }

    const storedHeader = storedByKey.get(latestHeader.key.toLowerCase());

    merged.push(
      storedHeader ? { ...latestHeader, value: storedHeader.value, disabled: storedHeader.disabled } : latestHeader
    );
  });

  return merged;
}

/**
 * Merges the specification-generated query params with the stored ones, keys matched case-sensitively.
 * Mirrors the v2 sync's `mergeRequestQueryParams`.
 * @param {V3KeyValue[] | undefined} latestQuery - The specification-generated query params
 * @param {V3KeyValue[] | undefined} storedQuery - The stored query params
 * @returns {V3KeyValue[]} The merged query params
 */
export function mergeQueryParams(
  latestQuery: V3KeyValue[] | undefined,
  storedQuery: V3KeyValue[] | undefined
): V3KeyValue[] {
  if (!latestQuery || latestQuery.length === 0) {
    return [];
  }

  if (!storedQuery || storedQuery.length === 0) {
    return latestQuery;
  }

  const storedByKey = new Map<string, V3KeyValue>();

  storedQuery.forEach((param) => {
    if (param?.key) {
      storedByKey.set(param.key, param);
    }
  });

  const merged: V3KeyValue[] = [];

  latestQuery.forEach((latestParam) => {
    if (!latestParam || latestParam.key === undefined || latestParam.key === null) {
      return;
    }

    const storedParam = storedByKey.get(latestParam.key);

    merged.push(
      storedParam ? { ...latestParam, value: storedParam.value, disabled: storedParam.disabled } : latestParam
    );
  });

  return merged;
}

/**
 * Merges the specification-generated path variables with the stored ones, keys matched case-sensitively;
 * a stored variable keeps only its value. Mirrors the v2 sync's `mergeRequestUrlVariables`.
 * @param {V3KeyValue[] | undefined} latestVariables - The specification-generated path variables
 * @param {V3KeyValue[] | undefined} storedVariables - The stored path variables
 * @returns {V3KeyValue[]} The merged path variables
 */
export function mergePathVariables(
  latestVariables: V3KeyValue[] | undefined,
  storedVariables: V3KeyValue[] | undefined
): V3KeyValue[] {
  if (!latestVariables || latestVariables.length === 0) {
    return [];
  }

  if (!storedVariables || storedVariables.length === 0) {
    return latestVariables;
  }

  const storedByKey = new Map<string, V3KeyValue>();

  storedVariables.forEach((variable) => {
    if (variable?.key) {
      storedByKey.set(variable.key, variable);
    }
  });

  const merged: V3KeyValue[] = [];

  latestVariables.forEach((latestVariable) => {
    if (!latestVariable?.key) {
      return;
    }

    const storedVariable = storedByKey.get(latestVariable.key);

    merged.push(storedVariable ? { ...latestVariable, value: storedVariable.value } : latestVariable);
  });

  return merged;
}

/**
 * Upserts path variables by key: an existing one takes the new value (keeping its other members), a new one
 * is appended. Mirrors postman-collection's `VariableList#assimilate(variables, false)`.
 * @param {V3KeyValue[]} variables - The path variables
 * @param {{ key: string, value: string }[]} upserts - The variables to upsert
 * @returns {V3KeyValue[]} The path variables after the upsert
 */
export function upsertPathVariables(
  variables: V3KeyValue[],
  upserts: { key: string; value: string }[]
): V3KeyValue[] {
  if (upserts.length === 0) {
    return variables;
  }

  const result = variables.map((variable) => {
    return { ...variable };
  });

  upserts.forEach((upsert) => {
    const existing = result.find((variable) => {
      return variable.key === upsert.key;
    });

    if (existing) {
      existing.value = upsert.value;
    }
    else {
      result.push({ key: upsert.key, value: upsert.value });
    }
  });

  return result;
}

/**
 * Keeps a saved example's own header values: specification-generated headers keep their metadata and take
 * the stored value and enabled state (keys matched case-insensitively), and stored headers the
 * specification doesn't have are appended. Mirrors the v2 sync's `preserveHeaderParams`.
 * @param {V3KeyValue[] | undefined} latestHeaders - The specification-generated headers
 * @param {V3KeyValue[] | undefined} storedHeaders - The example's stored headers
 * @returns {V3KeyValue[] | undefined} The headers
 */
export function preserveHeaderParams(
  latestHeaders: V3KeyValue[] | undefined,
  storedHeaders: V3KeyValue[] | undefined
): V3KeyValue[] | undefined {
  if (!Array.isArray(storedHeaders)) {
    return latestHeaders;
  }

  const result: V3KeyValue[] = Array.isArray(latestHeaders) ? [...latestHeaders] : [],
    indexByLowerKey = new Map<string, number>();

  result.forEach((header, index) => {
    if (typeof header?.key === 'string') {
      indexByLowerKey.set(header.key.toLowerCase(), index);
    }
  });

  storedHeaders.forEach((storedHeader) => {
    if (typeof storedHeader?.key !== 'string') {
      return;
    }

    const lowerKey = storedHeader.key.toLowerCase(),
      index = indexByLowerKey.get(lowerKey);

    if (index !== undefined) {
      result[index] = { ...result[index], value: storedHeader.value, disabled: storedHeader.disabled };
    }
    else {
      indexByLowerKey.set(lowerKey, result.length);
      result.push(storedHeader);
    }
  });

  return result;
}
