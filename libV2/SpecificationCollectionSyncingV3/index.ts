/**
 * Specification → collection sync for v3 collections.
 *
 * Takes the specification-generated collection and the collection as stored, both in the v3 model, and
 * returns the writes that sync the stored one: item ops for collection-service's mutate API and a JSON
 * Patch for the collection root. The merge works on the stored collection itself and emits a write only
 * for what changes, so a collection already in sync gets none. Its rules are those of the v2 sync
 * (`../SpecificationCollectionSyncing`); this module shares no code with it.
 */
import { emitOps, mintObjectId, WorkingNode } from './spec-to-collection/patch';
import { SyncContext, syncLevel } from './spec-to-collection';
import { alignServerVariableKeys } from './spec-to-collection/servers';
import { applySpecificationTypes } from './spec-to-collection/types';
import {
  DEFAULT_SYNC_OPTIONS,
  MAX_DELETE_TARGETS,
  SyncOptions,
  SyncV3CollectionOptions,
  SyncV3CollectionResult,
  V3Collection
} from './shared';

export * from './shared';

/**
 * Syncs a stored v3 collection with the collection generated from its specification.
 *
 * Inputs are never mutated. Ids in `latest` are ignored (nodes are matched by name, method + path and
 * status code); created nodes get minted ids.
 * @param {V3Collection} latest - The specification-generated collection (v3)
 * @param {V3Collection} stored - The collection as stored (`GET /v3/collections/{id}/export` → `data.collection`)
 * @param {SyncOptions | null} [syncOptions] - What to sync (defaults: no example sync, keep orphans)
 * @param {SyncV3CollectionOptions} [options] - Collection variables to sync, ids
 * @returns {SyncV3CollectionResult} The item ops and the root patch, both empty when already in sync
 */
export function syncV3Collection(
  latest: V3Collection,
  stored: V3Collection,
  syncOptions?: SyncOptions | null,
  options: SyncV3CollectionOptions = {}
): SyncV3CollectionResult {
  const collectionId = options.collectionId ?? stored?.id;

  if (typeof collectionId !== 'string' || !collectionId) {
    throw new Error('syncV3Collection: the stored collection has no id; pass options.collectionId');
  }

  const maxDeleteTargets = options.maxDeleteTargets ?? MAX_DELETE_TARGETS;

  if (!Number.isInteger(maxDeleteTargets) || maxDeleteTargets < 1 || maxDeleteTargets > MAX_DELETE_TARGETS) {
    throw new Error(`syncV3Collection: options.maxDeleteTargets must be an integer from 1 to ${MAX_DELETE_TARGETS}`);
  }

  const mintId = options.mintId ?? mintObjectId,
    context: SyncContext = {
      syncOptions: { ...DEFAULT_SYNC_OPTIONS, ...(syncOptions ?? {}) },
      syncAllCollectionVariables: Boolean(options.syncAllCollectionVariables),
      mintId
    },
    root = WorkingNode.fromStored(stored, mintId);

  // With every variable synced, none is renamed or dropped
  if (!context.syncAllCollectionVariables) {
    alignServerVariableKeys(latest, root);
  }

  syncLevel(latest, root, context, true);
  applySpecificationTypes(root, latest);

  return emitOps(root, collectionId, maxDeleteTargets);
}
