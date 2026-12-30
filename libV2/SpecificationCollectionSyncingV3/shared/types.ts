/**
 * Postman v3 collection model (the shape collection-service's v3 export and mutate APIs speak), as far as
 * the v3 sync reads or writes it. Hand-written from the v3 JSON schemas (`collection`, `folder`,
 * `http-request`, `http-example`); every node type stays open (`[key: string]: unknown`) so fields the
 * sync never touches — scripts, settings, `uses`, item kinds it doesn't sync — pass through untouched.
 */

/**
 * A key-value entry of a header, query parameter or path variable list.
 */
export type V3KeyValue = {
  key?: string | null;
  value?: string | null;
  disabled?: boolean;
  description?: string;
  /** JSON Schema for the value, either a type name or a serialized schema object */
  $type?: string;
  [key: string]: unknown;
};

/**
 * A request or example body. Raw bodies (`text`, `json`, `xml`, `html`, `javascript`) carry their payload
 * as a `content` string; the other body types carry structured `content`.
 */
export type V3Body = {
  type: string;
  content?: unknown;
  $type?: string;
  [key: string]: unknown;
};

/**
 * One credential field of an auth definition.
 */
export type V3Credential = {
  key: string;
  value?: unknown;
};

/**
 * An auth definition (a credential set). Requests carry one; a collection or folder carries one or an array
 * of them.
 */
export type V3Auth = {
  id?: string;
  name?: string;
  description?: string;
  type: string;
  credentials?: V3Credential[];
  [key: string]: unknown;
};

/**
 * A collection variable.
 */
export type V3Variable = {
  key?: string;
  value?: unknown;
  [key: string]: unknown;
};

/**
 * Any node of a v3 collection tree: the collection root and folders (`$kind: 'collection'`), HTTP
 * requests (`http-request`) and their examples (`http-example`), or an item kind the sync leaves alone.
 * `items` (folder children) and `examples` (a request's examples) are structural: each child is its own
 * stored row with its own id.
 */
export type V3Node = {
  $kind: string;
  id?: string;
  name?: string;
  items?: V3Node[];
  examples?: V3Node[];
  [key: string]: unknown;
};

/**
 * A v3 collection tree (`GET /v3/collections/{id}/export` → `data.collection`).
 */
export type V3Collection = V3Node;

/**
 * A JSON Patch (RFC 6902) operation over one top-level field of a node.
 */
export type V3JsonPatchOp =
  | { op: 'add' | 'replace'; path: string; value: unknown }
  | { op: 'remove'; path: string };

/**
 * The JSON Patch document of one node.
 */
export type V3UpdatePatch = V3JsonPatchOp[];

/**
 * Where a created node goes: under `parent`, right after `previousSibling` (first child when omitted).
 */
export type V3NodePosition = {
  parent: { id: string; $kind: string };
  previousSibling?: string;
};

/**
 * A mutation op accepted by `POST /v3/collections/{id}/mutate`.
 */
export type V3MutationOp =
  | { op: 'create'; id: string; position: V3NodePosition; data: Record<string, unknown> }
  | { op: 'update'; id: string; patch: V3UpdatePatch }
  | { op: 'delete'; payload: { id: string; $kind: string }[] };

/**
 * What the sync updates, same as the v2 sync options.
 */
export type SyncOptions = {
  /** Take examples' request and response data from the specification instead of preserving their values */
  syncExamples?: boolean;
  /** Delete requests and folders no longer in the specification */
  deleteOrphanedRequests?: boolean;
};

/**
 * Options of {@link syncV3Collection} beyond the sync options.
 */
export type SyncV3CollectionOptions = {
  /** Sync every collection variable of the specification, never dropping any, instead of only `baseUrl*` (RAML) */
  syncAllCollectionVariables?: boolean;
  /** Id of the collection root, the parent of created top-level items; defaults to `stored.id` */
  collectionId?: string;
  /** Mints the id of a created node; defaults to a random 24-hex-character ObjectId */
  mintId?: () => string;
  /** Most targets one `delete` op carries, an integer from 1 to 400 (collection-service's limit, the default) */
  maxDeleteTargets?: number;
};

/**
 * The writes that sync the stored collection: item ops for `POST /v3/collections/{id}/mutate` (in order,
 * creates and updates parent first, deletes last) and the root's JSON Patch for `PATCH /v3/collections/{id}`
 * (the mutate API can't address the root). Both are empty when the collection is already in sync.
 */
export type SyncV3CollectionResult = {
  ops: V3MutationOp[];
  rootPatch: V3UpdatePatch;
};
