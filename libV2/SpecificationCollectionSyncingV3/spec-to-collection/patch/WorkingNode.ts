/**
 * The tree the v3 sync merges into. Each node is a stored node (or a node the sync creates) whose own
 * fields the mergers read and write one top-level field at a time, the way the v2 sync mutated
 * postman-collection objects. A stored node remembers which fields were written, and its update patch is
 * built from just those writes, against its stored value: a write that leaves the stored value as it is
 * (including one that only differs in form, see `isSameFieldValue`) produces nothing. No tree is diffed.
 */
import { randomBytes } from 'crypto';

import { NODE_KINDS, V3Node, V3UpdatePatch, isEmptyFieldValue, isSameFieldValue, toJSONValue } from '../../shared';

/**
 * The fields holding a node's children, each child its own stored row: `items` for the collection and
 * folders, `examples` for an HTTP request
 */
export const CHILD_KEYS = ['items', 'examples'] as const;

export type ChildKey = (typeof CHILD_KEYS)[number];

/**
 * Kinds whose children the sync walks
 */
const KINDS_WITH_SYNCED_CHILDREN: ReadonlySet<string> = new Set([NODE_KINDS.COLLECTION, NODE_KINDS.HTTP_REQUEST]);

/**
 * Mints a 24-hex-character ObjectId. Collection-service requires ObjectIds for item ids, and an id minted
 * here can be referenced by later ops of the same mutate request (as a parent or previous sibling).
 * @returns {string} The id
 */
export function mintObjectId(): string {
  return randomBytes(12).toString('hex');
}

/**
 * JSON Pointer (RFC 6901) of a top-level field
 * @param {string} key - The field name
 * @returns {string} The pointer
 */
function toPointer(key: string): string {
  return `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

/**
 * Whether the stored node has a value for a field (collection-service rejects a `replace` or `remove` of a
 * field it stores no value for, `null` included)
 * @param {V3Node} stored - The stored node
 * @param {string} key - The field name
 * @returns {boolean} Whether the field is stored
 */
function storesField(stored: V3Node, key: string): boolean {
  return stored[key] !== undefined && stored[key] !== null;
}

export class WorkingNode {
  /** The node's id: its stored id, or one minted for a node the sync creates */
  readonly id: string;

  readonly $kind: string;

  /** The node as stored, `undefined` for a node the sync creates */
  readonly stored: V3Node | undefined;

  /** Whether the sync deletes this node (and with it, its descendants) */
  deleted = false;

  /** The node's current own fields (everything but `id` and the walked child lists) */
  private readonly fields: Record<string, unknown>;

  /** The node's walked child lists, in order */
  private readonly children: Partial<Record<ChildKey, WorkingNode[]>> = {};

  /** The fields written to, in first-write order */
  private readonly written = new Set<string>();

  private constructor(id: string, node: V3Node, stored: V3Node | undefined, mintId: () => string) {
    this.id = id;
    this.$kind = node.$kind;
    this.stored = stored;
    this.fields = {};

    const walksChildren = KINDS_WITH_SYNCED_CHILDREN.has(node.$kind);

    for (const key of Object.keys(node)) {
      if (key === 'id' || (walksChildren && (CHILD_KEYS as readonly string[]).includes(key))) {
        continue;
      }

      this.fields[key] = node[key];
    }

    if (!walksChildren) {
      return;
    }

    for (const key of CHILD_KEYS) {
      const list = node[key];

      if (Array.isArray(list)) {
        this.children[key] = list.map((child) => {
          return stored ? WorkingNode.fromStored(child, mintId) : WorkingNode.fromLatest(child, mintId);
        });
      }
    }
  }

  /**
   * A working copy of a stored node and its subtree.
   * @param {V3Node} node - The stored node
   * @param {Function} mintId - Mints ids for nodes created under it later
   * @returns {WorkingNode} The working node
   */
  static fromStored(node: V3Node, mintId: () => string): WorkingNode {
    return new WorkingNode(typeof node.id === 'string' ? node.id : mintId(), node, node, mintId);
  }

  /**
   * A node (and subtree) the sync creates, from a specification-generated node.
   * @param {V3Node} node - The specification-generated node
   * @param {Function} mintId - Mints the ids of the node and its descendants
   * @returns {WorkingNode} The working node
   */
  static fromLatest(node: V3Node, mintId: () => string): WorkingNode {
    return new WorkingNode(mintId(), node, undefined, mintId);
  }

  get isNew(): boolean {
    return this.stored === undefined;
  }

  get name(): unknown {
    return this.fields.name;
  }

  /**
   * The current value of an own field.
   * @param {string} key - The field name
   * @returns {unknown} The value
   */
  get(key: string): unknown {
    return this.fields[key];
  }

  /**
   * Writes an own field; `undefined` removes it. Values are written as given and never mutated afterwards,
   * so callers pass new values rather than changing a value they read.
   * @param {string} key - The field name
   * @param {unknown} value - The value
   */
  set(key: string, value: unknown): void {
    if (value === undefined) {
      delete this.fields[key];
    }
    else {
      this.fields[key] = value;
    }

    this.written.add(key);
  }

  /**
   * A child list (an empty one is created when absent).
   * @param {ChildKey} key - The child list
   * @returns {WorkingNode[]} The children, in order
   */
  childList(key: ChildKey): WorkingNode[] {
    if (!this.children[key]) {
      this.children[key] = [];
    }

    return this.children[key] as WorkingNode[];
  }

  /**
   * The child lists present, in a stable order.
   * @returns {[ChildKey, WorkingNode[]][]} The lists
   */
  childLists(): [ChildKey, WorkingNode[]][] {
    const lists: [ChildKey, WorkingNode[]][] = [];

    for (const key of CHILD_KEYS) {
      const list = this.children[key];

      if (list) {
        lists.push([key, list]);
      }
    }

    return lists;
  }

  /**
   * The children that are still part of the collection (not deleted).
   * @param {ChildKey} key - The child list
   * @returns {WorkingNode[]} The children
   */
  liveChildren(key: ChildKey): WorkingNode[] {
    return (this.children[key] ?? []).filter((child) => {
      return !child.deleted;
    });
  }

  /**
   * The `create` payload of a node the sync creates: its own fields as JSON.
   * @returns {Record<string, unknown>} The payload
   */
  createData(): Record<string, unknown> {
    return toJSONValue(this.fields);
  }

  /**
   * The JSON Patch that turns the stored node into this one: one op per written field whose value is no
   * longer the stored one. `add` for a field the stored node has no value for, `replace` for one it has,
   * `remove` for one dropped. Empty for a created node and for a node left as stored.
   * @returns {V3UpdatePatch} The patch
   */
  patch(): V3UpdatePatch {
    const stored = this.stored,
      patch: V3UpdatePatch = [];

    if (!stored) {
      return patch;
    }

    for (const key of this.written) {
      const value = this.fields[key];

      if (isSameFieldValue(key, value, stored[key])) {
        continue;
      }

      if (value === undefined) {
        // Not the same as stored, so the stored value isn't empty and there's something to remove
        patch.push({ op: 'remove', path: toPointer(key) });
      }
      else if (storesField(stored, key)) {
        patch.push({ op: 'replace', path: toPointer(key), value: toJSONValue(value) });
      }
      else if (!isEmptyFieldValue(key, value)) {
        patch.push({ op: 'add', path: toPointer(key), value: toJSONValue(value) });
      }
    }

    return patch;
  }
}
