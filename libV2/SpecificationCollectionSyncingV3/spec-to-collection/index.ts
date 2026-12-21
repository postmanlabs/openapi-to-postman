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

import { DEFAULT_SYNCED_VARIABLE_KEYS, NODE_KINDS, SyncOptions, V3Node, V3Variable, isRecord } from '../shared';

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
 * The last variable with a key (postman-collection's `VariableList#one` keeps the last of duplicates).
 * @param {V3Variable[]} variables - The variables
 * @param {string} key - The key
 * @returns {V3Variable | undefined} The variable
 */
function lastVariable(variables: V3Variable[], key: string): V3Variable | undefined {
  for (let index = variables.length - 1; index >= 0; index--) {
    if (variables[index]?.key === key) {
      return variables[index];
    }
  }

  return undefined;
}

/**
 * Syncs the collection variables: `baseUrl` (every specification variable with
 * `syncAllCollectionVariables`) takes the specification's value, or is added when missing. Variables the
 * specification doesn't have are never deleted, since the user may have added them.
 * @param {V3Node} latest - The specification-generated collection
 * @param {WorkingNode} root - The collection root
 * @param {boolean} syncAllCollectionVariables - Whether to sync every specification variable
 */
function syncVariables(latest: V3Node, root: WorkingNode, syncAllCollectionVariables: boolean): void {
  const latestVariables = (Array.isArray(latest.variables) ? latest.variables : []) as V3Variable[],
    storedVariables = root.get('variables'),
    variables = (Array.isArray(storedVariables) ? storedVariables : []).map((variable: V3Variable) => {
      return { ...variable };
    }),
    keys = syncAllCollectionVariables
      ? latestVariables
        .map((variable) => {
          return variable?.key;
        })
        .filter((key): key is string => {
          return Boolean(key);
        })
      : DEFAULT_SYNCED_VARIABLE_KEYS;

  keys.forEach((key) => {
    const latestVariable = lastVariable(latestVariables, key),
      variable = lastVariable(variables, key);

    if (!latestVariable) {
      return;
    }

    if (variable) {
      variable.value = latestVariable.value;
    }
    else {
      variables.push({ ...latestVariable });
    }
  });

  root.set('variables', variables);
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
    level.set('auth', withActiveAuth(mergedAuth, storedAuthField, latest.auth));
  }

  if (isRoot && isRecord(latest)) {
    syncVariables(latest, level, context.syncAllCollectionVariables);
  }
}
