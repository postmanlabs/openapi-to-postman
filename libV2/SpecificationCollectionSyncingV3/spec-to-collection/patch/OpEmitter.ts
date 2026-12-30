/**
 * Turns the merged working tree into the writes: the root's JSON Patch and the item ops of the mutate API.
 * Only nodes the sync created, wrote to or deleted produce anything.
 */
import { WorkingNode } from './WorkingNode';

import { SyncV3CollectionResult, V3MutationOp } from '../../shared';

/**
 * Emits the ops of one node's child lists, in order. A created node becomes a `create` positioned after
 * its previous sibling (its own children follow as further `create`s under its minted id); a stored node
 * with changed fields becomes an `update`; a deleted node is collected as a `delete` target (its
 * descendants go with it, so they aren't walked).
 * @param {WorkingNode} node - The parent node
 * @param {string} parentId - The parent's id
 * @param {V3MutationOp[]} ops - Accumulates the create/update ops
 * @param {{ id: string, $kind: string }[]} deleteTargets - Accumulates the delete targets
 */
function emitChildOps(
  node: WorkingNode,
  parentId: string,
  ops: V3MutationOp[],
  deleteTargets: { id: string; $kind: string }[]
): void {
  for (const [, children] of node.childLists()) {
    let previousSiblingId: string | undefined;

    for (const child of children) {
      if (child.deleted) {
        // A node is only deleted after the ops that may position a created node after it
        if (!child.isNew) {
          deleteTargets.push({ id: child.id, $kind: child.$kind });
          previousSiblingId = child.id;
        }

        continue;
      }

      if (child.isNew) {
        ops.push({
          op: 'create',
          id: child.id,
          position: {
            parent: { id: parentId, $kind: node.$kind },
            ...(previousSiblingId !== undefined && { previousSibling: previousSiblingId })
          },
          data: child.createData()
        });
      }
      else {
        const patch = child.patch();

        if (patch.length > 0) {
          ops.push({ op: 'update', id: child.id, patch });
        }
      }

      emitChildOps(child, child.id, ops, deleteTargets);
      previousSiblingId = child.id;
    }
  }
}

/**
 * The writes of a merged working tree: `create`/`update` ops in tree order (a parent before its children,
 * so any split into sequential batches keeps every reference resolvable), then the `delete` ops, so a
 * failed later batch never leaves the collection with less than it had. Deletes are batched at
 * `maxDeleteTargets` targets each.
 * @param {WorkingNode} root - The merged collection root
 * @param {string} collectionId - The collection id (parent of top-level creates)
 * @param {number} maxDeleteTargets - Most targets per `delete` op
 * @returns {SyncV3CollectionResult} The writes
 */
export function emitOps(root: WorkingNode, collectionId: string, maxDeleteTargets: number): SyncV3CollectionResult {
  const ops: V3MutationOp[] = [],
    deleteTargets: { id: string; $kind: string }[] = [];

  emitChildOps(root, collectionId, ops, deleteTargets);

  for (let start = 0; start < deleteTargets.length; start += maxDeleteTargets) {
    ops.push({ op: 'delete', payload: deleteTargets.slice(start, start + maxDeleteTargets) });
  }

  return { ops, rootPatch: root.patch() };
}
