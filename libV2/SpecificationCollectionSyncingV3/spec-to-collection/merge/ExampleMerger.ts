/**
 * Example merges, mirroring the v2 sync's response handling (`mergeResponseData` and the per-status-code
 * pairing in the matched-request branch). A v2 saved response is a v3 `http-example`: its
 * `originalRequest` is the example's `request` (and `auth`), the rest its `response`.
 */
import { isSameBody, mergeRawContent } from './BodyMerger';
import { mergeHeaders, preserveHeaderParams } from './KeyValueMerger';
import { V3RequestData, mergeRequestData } from './RequestMerger';

import { SyncOptions, V3Body, V3KeyValue, V3Node, hasNoBody, isRecord } from '../../shared';
import { attachImplicitHeaders } from '../header';
import { WorkingNode } from '../patch';

type V3ExampleResponse = {
  statusCode?: number;
  statusText?: string;
  headers?: V3KeyValue[];
  body?: V3Body;
  [key: string]: unknown;
};

/**
 * The status code of an example's response.
 * @param {unknown} response - The example's `response`
 * @returns {number | undefined} The status code
 */
function statusCodeOf(response: unknown): number | undefined {
  return isRecord(response) && typeof response.statusCode === 'number' ? response.statusCode : undefined;
}

/**
 * Merges an example's request data (v2 `mergeResponseData`'s `originalRequest` handling): the merged
 * request data replaces the stored one. With `syncExamples`, every example but the first keeps its own body
 * and URL (query params and path variables included), and its header values.
 * @param {V3RequestData} latest - The specification-generated example request
 * @param {V3RequestData | undefined} stored - The stored example request
 * @param {SyncOptions} syncOptions - The sync options
 * @param {boolean} preserveRequest - Whether this isn't the first synced example
 * @returns {V3RequestData} The example request
 */
function mergeExampleRequest(
  latest: V3RequestData,
  stored: V3RequestData | undefined,
  syncOptions: SyncOptions,
  preserveRequest: boolean
): V3RequestData {
  if (!stored) {
    return latest;
  }

  const merged = mergeRequestData(latest, stored, syncOptions);

  if (!(preserveRequest && syncOptions.syncExamples)) {
    // An unchanged body keeps its stored formatting
    return isSameBody(merged.body, stored.body) ? { ...merged, body: stored.body } : merged;
  }

  return {
    ...merged,
    body: hasNoBody(stored.body) ? undefined : stored.body,
    url: stored.url,
    queryParams: stored.url === undefined ? undefined : stored.queryParams,
    pathVariables: stored.url === undefined ? undefined : stored.pathVariables,
    headers: preserveHeaderParams(merged.headers, stored.headers)
  };
}

/**
 * Merges an example's response (v2 `mergeResponseData` applied with `Response#update`): status from the
 * specification; headers merged (stored values kept) after carrying over stored implicit headers; a raw
 * body's content merged (stored values kept), keeping the stored body's type (v2 keeps a matched response's
 * preview language), the stored body staying when the specification has none. With `syncExamples`, headers
 * and body content are the specification's.
 * @param {V3ExampleResponse} latest - The specification-generated response
 * @param {V3ExampleResponse | undefined} stored - The stored response
 * @param {SyncOptions} syncOptions - The sync options
 * @returns {V3ExampleResponse} The response
 */
function mergeExampleResponse(
  latest: V3ExampleResponse,
  stored: V3ExampleResponse | undefined,
  syncOptions: SyncOptions
): V3ExampleResponse {
  const shouldSyncExamples = syncOptions.syncExamples,
    latestHeaders = (latest.headers ?? []).map((header) => {
      return { ...header };
    }),
    storedHeaders = stored?.headers ?? [],
    latestContent = typeof latest.body?.content === 'string' ? latest.body.content : undefined,
    storedContent = typeof stored?.body?.content === 'string' ? stored.body.content : undefined,
    mergedContent = shouldSyncExamples ? latestContent : mergeRawContent(latestContent, storedContent);

  attachImplicitHeaders(storedHeaders, latestHeaders);

  let body: V3Body | undefined = stored?.body;

  if (mergedContent !== undefined) {
    const merged: V3Body = {
      ...(latest.body as V3Body),
      type: stored?.body?.type ?? (latest.body as V3Body).type,
      content: mergedContent
    };

    body = isSameBody(merged, stored?.body) ? stored?.body : merged;
  }

  return {
    ...stored,
    statusCode: latest.statusCode,
    statusText: latest.statusText,
    headers: shouldSyncExamples ? latestHeaders : mergeHeaders(latestHeaders, storedHeaders),
    body
  };
}

/**
 * Merges a specification-generated example into a matched example node.
 * @param {V3Node} latest - The specification-generated `http-example`
 * @param {WorkingNode} example - The matched example node
 * @param {SyncOptions} syncOptions - The sync options
 * @param {boolean} preserveRequest - Whether this isn't the first synced example of the request
 */
function mergeExample(latest: V3Node, example: WorkingNode, syncOptions: SyncOptions, preserveRequest: boolean): void {
  const latestRequest = latest.request as V3RequestData | undefined,
    latestResponse = latest.response as V3ExampleResponse | undefined;

  if (isRecord(latestRequest)) {
    example.set(
      'request',
      mergeExampleRequest(
        latestRequest,
        example.get('request') as V3RequestData | undefined,
        syncOptions,
        preserveRequest
      )
    );
    // The original request is replaced as a whole, its auth included
    example.set('auth', latest.auth);
  }

  if (isRecord(latestResponse)) {
    example.set(
      'response',
      mergeExampleResponse(latestResponse, example.get('response') as V3ExampleResponse | undefined, syncOptions)
    );
  }

  example.set('name', latest.name);
}

/**
 * Syncs a request's examples with the specification-generated ones. Examples pair by status code, in order
 * (the n-th specification example of a code with the n-th stored example of that code; saved examples have no
 * stable identity to match on). Paired examples are merged, unpaired specification examples are added after
 * the existing ones, and stored examples whose status code the specification no longer has are deleted.
 * Surplus stored examples of a code the specification still has are kept.
 * @param {V3Node[] | undefined} latestExamples - The specification-generated examples
 * @param {WorkingNode} request - The request node
 * @param {SyncOptions} syncOptions - The sync options
 * @param {Function} mintId - Mints ids for added examples
 */
export function mergeExamples(
  latestExamples: V3Node[] | undefined,
  request: WorkingNode,
  syncOptions: SyncOptions,
  mintId: () => string
): void {
  const existing = request.liveChildren('examples'),
    existingByCode = new Map<number | undefined, WorkingNode[]>(),
    latestCodes = new Set<number | undefined>();

  existing.forEach((example) => {
    const code = statusCodeOf(example.get('response')),
      queue = existingByCode.get(code) ?? [];

    queue.push(example);
    existingByCode.set(code, queue);
  });

  let isFirstSyncedExample = true;

  (latestExamples ?? []).forEach((latestExample) => {
    const code = statusCodeOf(latestExample.response),
      match = existingByCode.get(code)?.shift();

    latestCodes.add(code);

    if (match) {
      mergeExample(latestExample, match, syncOptions, !isFirstSyncedExample);
    }
    else {
      request.childList('examples').push(WorkingNode.fromLatest(latestExample, mintId));
    }

    isFirstSyncedExample = false;
  });

  existing.forEach((example) => {
    if (!latestCodes.has(statusCodeOf(example.get('response')))) {
      example.deleted = true;
    }
  });
}
