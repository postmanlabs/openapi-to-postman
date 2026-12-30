/**
 * Finding folders and requests within one level of a collection (mirrors the v2 sync's
 * `findFolderItemByName` / `findRequestItemByPathAndMethod`, which only look at direct children).
 */
import { NODE_KINDS, V3Node } from '../../shared';
import { WorkingNode } from '../patch';
import { getRequestIdentifier, matchIdentifiers } from '../path';

/**
 * The identifier of a working request node, from its current method and URL.
 * @param {WorkingNode} node - An `http-request` node
 * @returns {string} The identifier
 */
export function getWorkingRequestIdentifier(node: WorkingNode): string {
  return getRequestIdentifier({ $kind: node.$kind, method: node.get('method'), url: node.get('url') });
}

/**
 * The first folder with a name among a level's children.
 * @param {WorkingNode[]} items - The level's children
 * @param {unknown} name - The folder name
 * @returns {WorkingNode | undefined} The folder
 */
export function findFolderByName(items: WorkingNode[], name: unknown): WorkingNode | undefined {
  return items.find((item) => {
    return !item.deleted && item.$kind === NODE_KINDS.COLLECTION && item.name === name;
  });
}

/**
 * The first HTTP request among a level's children whose identifier matches.
 * @param {WorkingNode[]} items - The level's children
 * @param {string} identifier - The request identifier (method + path)
 * @returns {WorkingNode | undefined} The request
 */
export function findRequestByIdentifier(items: WorkingNode[], identifier: string): WorkingNode | undefined {
  return items.find((item) => {
    return (
      !item.deleted &&
      item.$kind === NODE_KINDS.HTTP_REQUEST &&
      matchIdentifiers(getWorkingRequestIdentifier(item), identifier)
    );
  });
}

/**
 * Whether a specification-generated level has a folder with a name.
 * @param {V3Node[]} items - The specification-generated level's children
 * @param {unknown} name - The folder name
 * @returns {boolean} Whether it has one
 */
export function hasLatestFolder(items: V3Node[], name: unknown): boolean {
  return items.some((item) => {
    return item.$kind === NODE_KINDS.COLLECTION && item.name === name;
  });
}

/**
 * Whether a specification-generated level has a request whose identifier matches.
 * @param {V3Node[]} items - The specification-generated level's children
 * @param {string} identifier - The request identifier (method + path)
 * @returns {boolean} Whether it has one
 */
export function hasLatestRequest(items: V3Node[], identifier: string): boolean {
  return items.some((item) => {
    return item.$kind === NODE_KINDS.HTTP_REQUEST && matchIdentifiers(getRequestIdentifier(item), identifier);
  });
}

/**
 * Whether a folder holds (at any depth) an item the sync doesn't handle, e.g. a gRPC or GraphQL request.
 * @param {WorkingNode} folder - The folder
 * @returns {boolean} Whether it does
 */
export function holdsUnsyncedItems(folder: WorkingNode): boolean {
  return folder.liveChildren('items').some((child) => {
    if (child.$kind === NODE_KINDS.COLLECTION) {
      return holdsUnsyncedItems(child);
    }

    return child.$kind !== NODE_KINDS.HTTP_REQUEST;
  });
}
