/**
 * The v3 sync walk. Mirrors the v2 sync's `syncStateBetweenItemGroups` level by level over a working copy of
 * the stored collection (see `WorkingNode`), so the merge decisions — and their quirks — are the v2 sync's:
 *  - folders match by name and requests by method + path, among the direct children of the same level only;
 *  - an unmatched specification item is added at the end of its level (a later specification item of the
 *    level can then match it, as in v2);
 *  - with `deleteOrphanedRequests`, stored folders and requests the specification no longer has are
 *    deleted (items of kinds the sync doesn't handle never are, nor the folders holding them);
 *  - each level's description and auth, and the collection's variables, are synced last.
 */
import { getActiveAuth, mergeAuth, withActiveAuth } from './auth';
import {
  findFolderByName,
  findRequestByIdentifier,
  getWorkingRequestIdentifier,
  hasLatestFolder,
  hasLatestRequest,
  holdsUnsyncedItems
} from './collection';
import { mergeExamples, mergeRequest } from './merge';
import { WorkingNode } from './patch';
import { getRequestIdentifier } from './path';
import { syncVariables } from './servers';

import { NODE_KINDS, SyncOptions, V3Node, isRecord } from '../shared';

/**
 * What every level of the walk needs.
 */
export type SyncContext = {
  syncOptions: Required<SyncOptions>;
  syncAllCollectionVariables: boolean;
  mintId: () => string;
};

/**
 * Deletes an orphaned folder, or, when it holds items the sync doesn't handle, its deletable descendants
 * only (deleting the folder would take those items with it).
 * @param {WorkingNode} folder - The folder
 */
function deleteOrphanedFolder(folder: WorkingNode): void {
  if (!holdsUnsyncedItems(folder)) {
    folder.deleted = true;

    return;
  }

  folder.liveChildren('items').forEach((child) => {
    if (child.$kind === NODE_KINDS.COLLECTION) {
      deleteOrphanedFolder(child);
    }
    else if (child.$kind === NODE_KINDS.HTTP_REQUEST) {
      child.deleted = true;
    }
  });
}

/**
 * Syncs one level (the collection or a folder) with its specification-generated counterpart.
 * @param {V3Node} latest - The specification-generated collection or folder
 * @param {WorkingNode} level - The matching working node
 * @param {SyncContext} context - The sync context
 * @param {boolean} isRoot - Whether `level` is the collection root
 */
export function syncLevel(latest: V3Node, level: WorkingNode, context: SyncContext, isRoot: boolean): void {
  const { syncOptions, mintId } = context,
    latestItems = Array.isArray(latest.items) ? latest.items : [],
    items = level.childList('items');

  latestItems.forEach((latestItem) => {
    if (latestItem.$kind === NODE_KINDS.COLLECTION) {
      const folder = findFolderByName(items, latestItem.name);

      if (folder) {
        syncLevel(latestItem, folder, context, false);
      }
      else {
        items.push(WorkingNode.fromLatest(latestItem, mintId));
      }

      return;
    }

    const request =
      latestItem.$kind === NODE_KINDS.HTTP_REQUEST
        ? findRequestByIdentifier(items, getRequestIdentifier(latestItem))
        : undefined;

    if (request) {
      mergeRequest(latestItem, request, syncOptions);
      mergeExamples(latestItem.examples, request, syncOptions, mintId);
    }
    else {
      items.push(WorkingNode.fromLatest(latestItem, mintId));
    }
  });

  if (syncOptions.deleteOrphanedRequests) {
    items.forEach((item) => {
      if (item.isNew || item.deleted) {
        return;
      }

      if (item.$kind === NODE_KINDS.COLLECTION) {
        if (!hasLatestFolder(latestItems, item.name)) {
          deleteOrphanedFolder(item);
        }
      }
      else if (
        item.$kind === NODE_KINDS.HTTP_REQUEST &&
        !hasLatestRequest(latestItems, getWorkingRequestIdentifier(item))
      ) {
        item.deleted = true;
      }
    });
  }

  level.set('description', latest.description);

  const storedAuthField = level.get('auth'),
    storedAuth = getActiveAuth(storedAuthField),
    mergedAuth = mergeAuth(getActiveAuth(latest.auth), storedAuth, storedAuth);

  if (mergedAuth && mergedAuth !== storedAuth) {
    level.set('auth', withActiveAuth(mergedAuth, storedAuthField));
  }

  if (isRoot && isRecord(latest)) {
    syncVariables(latest, level, context.syncAllCollectionVariables);
  }
}
