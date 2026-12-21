/**
 * Request merges, mirroring the v2 sync's `mergeRequestData` and how the v2 sync then applied it with
 * postman-collection's `Request#update`.
 */
import { isSameBody, mergeRequestBody } from './BodyMerger';
import {
  mergeHeaders,
  mergePathVariables,
  mergeQueryParams,
  upsertPathVariables
} from './KeyValueMerger';

import {
  NO_BODY_TYPE,
  SyncOptions,
  V3Auth,
  V3Body,
  V3KeyValue,
  V3Node,
  isRecord,
  isSameFieldValue
} from '../../shared';
import { mergeAuth } from '../auth';
import { attachImplicitHeaders } from '../header';
import { WorkingNode } from '../patch';
import {
  extractPostmanVariablesFromPathComponents,
  getV3UrlPathSegments,
  isSameUrlBeyondQuery,
  withQueryParams
} from '../path';

/**
 * The request data of an `http-request`, or of an `http-example`'s `request`.
 */
export type V3RequestData = {
  url?: string;
  method?: string;
  headers?: V3KeyValue[];
  queryParams?: V3KeyValue[];
  pathVariables?: V3KeyValue[];
  body?: V3Body;
  [key: string]: unknown;
};

/**
 * A list, or `undefined` when it is empty: postman-collection serializes an empty request header list as no
 * list at all, which is what the v2 merge branches on.
 * @param {V3KeyValue[] | undefined} list - The list
 * @returns {V3KeyValue[] | undefined} The list, if not empty
 */
function nonEmpty(list: V3KeyValue[] | undefined): V3KeyValue[] | undefined {
  return Array.isArray(list) && list.length > 0 ? list : undefined;
}

/**
 * Merges specification-generated request data with stored request data, the specification's being the
 * base (v2 `mergeRequestData`):
 *  - the stored implicit headers it lacks are added, then headers are merged (stored values kept);
 *  - a body it has is merged with the stored one (see `mergeRequestBody`); it has no body otherwise;
 *  - its URL is kept, with query params and path variables merged (stored values kept) and the URL's query
 *    string rebuilt from the merged params.
 * With `syncExamples`, headers, body and URL are the specification's as they are.
 * @param {V3RequestData} latest - The specification-generated request data
 * @param {V3RequestData} stored - The stored request data
 * @param {SyncOptions} syncOptions - The sync options
 * @returns {V3RequestData} The merged request data
 */
export function mergeRequestData(
  latest: V3RequestData,
  stored: V3RequestData,
  syncOptions: SyncOptions
): V3RequestData {
  const shouldSyncExamples = syncOptions.syncExamples,
    latestHeaders = nonEmpty(latest.headers)?.map((header) => {
      return { ...header };
    }),
    storedHeaders = nonEmpty(stored.headers),
    // An explicit `none` body is no body; an empty raw one is a body of unknown mode (see `mergeRequestBody`)
    latestBody = isRecord(latest.body) && latest.body.type !== NO_BODY_TYPE ? latest.body : undefined,
    queryParams = shouldSyncExamples ? latest.queryParams : mergeQueryParams(latest.queryParams, stored.queryParams),
    pathVariables = shouldSyncExamples
      ? latest.pathVariables
      : mergePathVariables(latest.pathVariables, stored.pathVariables);

  attachImplicitHeaders(storedHeaders, latestHeaders);

  return {
    ...latest,
    headers: latestHeaders && !shouldSyncExamples ? mergeHeaders(latestHeaders, storedHeaders) : latestHeaders,
    body: latestBody && !shouldSyncExamples ? mergeRequestBody(latestBody, stored.body) : latestBody,
    url: mergeUrl(latest.url, queryParams, stored),
    queryParams,
    pathVariables
  };
}

/**
 * The merged URL: the specification's, with its query string rebuilt from the merged query params. When that
 * is the stored URL in all but form (same part before the query and hash, same query params — e.g. the
 * stored query string still lists a disabled param), the stored URL is kept.
 * @param {string | undefined} latestUrl - The specification-generated URL
 * @param {V3KeyValue[] | undefined} queryParams - The merged query params
 * @param {V3RequestData} stored - The stored request data
 * @returns {string | undefined} The URL
 */
function mergeUrl(
  latestUrl: string | undefined,
  queryParams: V3KeyValue[] | undefined,
  stored: V3RequestData
): string | undefined {
  if (typeof latestUrl !== 'string') {
    return latestUrl;
  }

  const url = withQueryParams(latestUrl, queryParams);

  if (
    typeof stored.url === 'string' &&
    url !== stored.url &&
    isSameUrlBeyondQuery(url, stored.url) &&
    isSameFieldValue('queryParams', queryParams, stored.queryParams)
  ) {
    return stored.url;
  }

  return url;
}

/**
 * The request data of a node's fields.
 * @param {WorkingNode} node - An `http-request` node
 * @returns {V3RequestData} Its request data
 */
function requestDataOf(node: WorkingNode): V3RequestData {
  return {
    url: node.get('url') as string | undefined,
    method: node.get('method') as string | undefined,
    headers: node.get('headers') as V3KeyValue[] | undefined,
    queryParams: node.get('queryParams') as V3KeyValue[] | undefined,
    pathVariables: node.get('pathVariables') as V3KeyValue[] | undefined,
    body: node.get('body') as V3Body | undefined
  };
}

/**
 * Merges a specification-generated request into a matched request node (the v2 sync's matched-request
 * branch, minus examples): request data merged and applied as `Request#update` would (URL, query params
 * and path variables always; headers and body only when the merge produced them, the stored ones stay
 * otherwise; method; auth replaced by the specification's before the auth merge), stored `{{variables}}`
 * standing for path parameters kept, auth merged, and name and description taken from the specification.
 * @param {V3Node} latest - The specification-generated `http-request`
 * @param {WorkingNode} request - The matched request node
 * @param {SyncOptions} syncOptions - The sync options
 */
export function mergeRequest(latest: V3Node, request: WorkingNode, syncOptions: SyncOptions): void {
  const current = requestDataOf(request),
    storedAuth = request.get('auth') as V3Auth | undefined,
    latestAuth = latest.auth as V3Auth | undefined,
    variablesToAdd = extractPostmanVariablesFromPathComponents(
      getV3UrlPathSegments(latest.url as string | undefined) ?? [],
      getV3UrlPathSegments(current.url) ?? []
    ),
    merged = mergeRequestData(latest as V3RequestData, current, syncOptions);

  request.set('url', merged.url);
  request.set('queryParams', merged.queryParams);
  request.set('pathVariables', upsertPathVariables(merged.pathVariables ?? [], variablesToAdd));

  if (merged.headers) {
    request.set('headers', merged.headers);
  }

  if (typeof latest.method === 'string') {
    request.set('method', latest.method.toUpperCase());
  }

  if (merged.body) {
    request.set('body', isSameBody(merged.body, current.body) ? current.body : merged.body);
  }

  request.set('auth', mergeAuth(latestAuth, storedAuth, latestAuth ?? storedAuth));
  request.set('name', latest.name);
  request.set('description', latest.description);
}
