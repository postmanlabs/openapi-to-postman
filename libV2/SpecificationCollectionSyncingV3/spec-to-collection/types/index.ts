/**
 * Specification type data (`$type`) on requests the merge didn't write.
 *
 * Type data follows a request's method and path, not its place in the collection: the v2 sync stored the
 * specification's types for every request with the same method + path (`updateCollectionTypeDataWithIds`
 * maps them over the whole collection), so a request the merge left alone — an orphan kept in its old folder
 * after a tag change, or a surplus example of a status code — still took the specification's types. In v3,
 * types are inline, so this pass sets them on those nodes: each param, header and raw body takes the `$type`
 * the specification gives it (none when the specification has no type for it), and each example's response
 * takes the types of the specification example with its status code. Requests whose method + path the
 * specification doesn't have keep theirs.
 */
import { NODE_KINDS, V3Body, V3KeyValue, V3Node, isRawBody, isRecord } from '../../shared';
import { WorkingNode } from '../patch';
import { getTypeDataKey } from '../path';

type ExampleResponse = { statusCode?: number; headers?: V3KeyValue[]; body?: V3Body; [key: string]: unknown };

const TYPED_LIST_FIELDS = ['headers', 'queryParams', 'pathVariables'] as const;

/**
 * The first specification request of every type-data key.
 * @param {V3Node} node - The specification-generated collection (or folder)
 * @param {Map<string, V3Node>} index - Accumulates the requests
 * @returns {Map<string, V3Node>} The requests by key
 */
function indexLatestRequests(node: V3Node, index: Map<string, V3Node> = new Map()): Map<string, V3Node> {
  for (const item of node.items ?? []) {
    if (item.$kind === NODE_KINDS.COLLECTION) {
      indexLatestRequests(item, index);
    }
    else if (item.$kind === NODE_KINDS.HTTP_REQUEST) {
      const key = getTypeDataKey(item);

      if (!index.has(key)) {
        index.set(key, item);
      }
    }
  }

  return index;
}

/**
 * A key-value list with each entry's `$type` set to the specification's for its key (the n-th entry of a key
 * takes the n-th type of that key, as runtime.models resolves param types), or removed when there is none.
 * @param {V3KeyValue[] | undefined} entries - The stored entries
 * @param {V3KeyValue[] | undefined} typedEntries - The specification's entries
 * @returns {V3KeyValue[] | undefined} The entries
 */
function withEntryTypes(
  entries: V3KeyValue[] | undefined,
  typedEntries: V3KeyValue[] | undefined
): V3KeyValue[] | undefined {
  if (!Array.isArray(entries)) {
    return entries;
  }

  const typesByKey = new Map<unknown, (string | undefined)[]>();

  (typedEntries ?? []).forEach((entry) => {
    const types = typesByKey.get(entry?.key) ?? [];

    types.push(entry?.$type);
    typesByKey.set(entry?.key, types);
  });

  return entries.map((entry) => {
    const { $type: _storedType, ...rest } = entry ?? {},
      $type = typesByKey.get(entry?.key)?.shift();

    return $type === undefined ? rest : { ...rest, $type };
  });
}

/**
 * A body with the specification's body `$type` (raw bodies only carry one).
 * @param {V3Body | undefined} body - The stored body
 * @param {V3Body | undefined} typedBody - The specification's body
 * @param {boolean} rawOnly - Whether only a raw body can carry a type (request bodies)
 * @returns {V3Body | undefined} The body
 */
function withBodyType(body: V3Body | undefined, typedBody: V3Body | undefined, rawOnly: boolean): V3Body | undefined {
  if (!isRecord(body) || (rawOnly && !isRawBody(body))) {
    return body;
  }

  const { $type: _storedType, ...rest } = body,
    $type = typedBody?.$type;

  return $type === undefined ? (rest as V3Body) : { ...rest, $type };
}

/**
 * Sets the specification's types on a request node and its examples.
 * @param {WorkingNode} request - The request node
 * @param {V3Node} typed - The specification request with the same type-data key
 */
function applyRequestTypes(request: WorkingNode, typed: V3Node): void {
  for (const field of TYPED_LIST_FIELDS) {
    if (Array.isArray(request.get(field))) {
      request.set(field, withEntryTypes(request.get(field) as V3KeyValue[], typed[field] as V3KeyValue[] | undefined));
    }
  }

  if (isRecord(request.get('body'))) {
    request.set('body', withBodyType(request.get('body') as V3Body, typed.body as V3Body | undefined, true));
  }

  // Examples pair with the specification's by status code, in order, as the merge pairs them (a code-less
  // `default` response is stored as 200, so a request can have several 200 examples with different types); an
  // example beyond the specification's count for its code takes the types of the code's first one
  const typedByCode = new Map<unknown, ExampleResponse[]>(),
    seenByCode = new Map<unknown, number>();

  ((typed.examples ?? []) as V3Node[]).forEach((candidate) => {
    const response = candidate.response as ExampleResponse | undefined,
      responses = typedByCode.get(response?.statusCode) ?? [];

    if (response) {
      responses.push(response);
    }

    typedByCode.set(response?.statusCode, responses);
  });

  request.liveChildren('examples').forEach((example) => {
    const response = example.get('response') as ExampleResponse | undefined;

    if (!isRecord(response)) {
      return;
    }

    const responses = typedByCode.get(response.statusCode) ?? [],
      position = seenByCode.get(response.statusCode) ?? 0,
      typedResponse = responses[position] ?? responses[0];

    seenByCode.set(response.statusCode, position + 1);

    example.set('response', {
      ...response,
      ...(Array.isArray(response.headers) && { headers: withEntryTypes(response.headers, typedResponse?.headers) }),
      ...(isRecord(response.body) && { body: withBodyType(response.body, typedResponse?.body, false) })
    });
  });
}

/**
 * Sets the specification's types on every stored request (and its examples) whose method + path the
 * specification has. A merged request already carries them, so the pass leaves it unchanged.
 * @param {WorkingNode} root - The merged collection root
 * @param {V3Node} latest - The specification-generated collection
 */
export function applySpecificationTypes(root: WorkingNode, latest: V3Node): void {
  const latestRequests = indexLatestRequests(latest),
    visit = (node: WorkingNode): void => {
      node.liveChildren('items').forEach((child) => {
        if (child.isNew) {
          return;
        }

        if (child.$kind === NODE_KINDS.COLLECTION) {
          visit(child);
        }
        else if (child.$kind === NODE_KINDS.HTTP_REQUEST) {
          const typed = latestRequests.get(
            getTypeDataKey({ $kind: child.$kind, method: child.get('method'), url: child.get('url') })
          );

          if (typed) {
            applyRequestTypes(child, typed);
          }
        }
      });
    };

  if (latestRequests.size > 0) {
    visit(root);
  }
}
