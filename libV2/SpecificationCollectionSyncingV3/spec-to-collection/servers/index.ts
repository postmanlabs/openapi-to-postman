/**
 * Collection variable sync, server variables mostly: the converter generates one `baseUrl*` variable per unique
 * server (`baseUrl`, `baseUrl1`, …), and each request's URL references its server's. Mirrors the v2 sync's
 * `alignServerVariableKeys` and `syncCollectionServerVariables`.
 */
import { NODE_KINDS, V3Node, V3Variable, isRecord } from '../../shared';
import { WorkingNode } from '../patch';
import { getV3UrlHost, mapV3UrlHost } from '../path';

const BASE_URL_VARIABLE_PATTERN = /^baseUrl(\d+)?$/,
  VARIABLE_REFERENCE_PATTERN = /\{\{([^{}]+)\}\}/g;

/**
 * Whether a variable is a server variable.
 * @param {V3Variable} variable - The variable
 * @returns {boolean} Whether it is
 */
function isServerVariable(variable: V3Variable): boolean {
  return typeof variable?.key === 'string' && BASE_URL_VARIABLE_PATTERN.test(variable.key);
}

/**
 * Names of the variables referenced (as `{{name}}`) in a value.
 * @param {unknown} value - The value
 * @returns {string[]} The names
 */
function getReferencedVariableNames(value: unknown): string[] {
  if (typeof value !== 'string') {
    return [];
  }

  return Array.from(value.matchAll(VARIABLE_REFERENCE_PATTERN), (match) => {
    return match[1];
  });
}

/**
 * The variables of a specification-generated or stored collection.
 * @param {unknown} variables - The collection's `variables`
 * @returns {V3Variable[]} The variables
 */
function toVariables(variables: unknown): V3Variable[] {
  return Array.isArray(variables) ? variables : [];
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
 * Server variables as key -> value, in collection order (the first of duplicates).
 * @param {V3Variable[]} variables - The variables
 * @returns {Map<string, unknown>} The server variables
 */
function getServerValues(variables: V3Variable[]): Map<string, unknown> {
  const values = new Map<string, unknown>();

  variables.filter(isServerVariable).forEach((variable) => {
    if (!values.has(variable.key as string)) {
      values.set(variable.key as string, variable.value);
    }
  });

  return values;
}

/**
 * Calls back with every item that isn't deleted, at any depth.
 * @param {WorkingNode} node - The collection or folder
 * @param {Function} callback - Receives each item other than folders
 */
function forEachLiveItem(node: WorkingNode, callback: (item: WorkingNode) => void): void {
  node.liveChildren('items').forEach((item) => {
    if (item.$kind === NODE_KINDS.COLLECTION) {
      forEachLiveItem(item, callback);
    }
    else {
      callback(item);
    }
  });
}

/**
 * Renames variable references in the hosts of the stored requests' URLs and their examples' request URLs.
 * @param {WorkingNode} root - The collection root
 * @param {Map<string, string>} renames - New variable names by current name
 */
function renameServerReferences(root: WorkingNode, renames: Map<string, string>): void {
  const rename = (url: string): string => {
    return mapV3UrlHost(url, (host) => {
      return host.replace(VARIABLE_REFERENCE_PATTERN, (match, name) => {
        return renames.has(name) ? `{{${renames.get(name)}}}` : match;
      });
    });
  };

  forEachLiveItem(root, (item) => {
    if (item.$kind !== NODE_KINDS.HTTP_REQUEST) {
      return;
    }

    const url = item.get('url');

    if (typeof url === 'string') {
      item.set('url', rename(url));
    }

    item.liveChildren('examples').forEach((example) => {
      const request = example.get('request');

      if (isRecord(request) && typeof request.url === 'string') {
        example.set('request', { ...request, url: rename(request.url) });
      }
    });
  });
}

/**
 * Variable keys follow server order, so a server added to or removed from the specification shifts the keys of
 * the servers after it (e.g. a path server moves from `baseUrl1` to `baseUrl2`). Before the requests are merged,
 * renames the stored `baseUrl*` variables (and their references in requests and examples) to the
 * specification's key for the same server URL, so requests and examples the merge doesn't update (orphans,
 * preserved examples) keep pointing at their server. A server no longer in the specification keeps its key
 * unless a renamed server takes it, then it gets a free key.
 *
 * Unlike the v2 sync, a key that already has the specification's value for it is never renamed, even when
 * another key has the same value: renaming it would reorder the variables on every sync.
 * @param {V3Node} latest - The specification-generated collection
 * @param {WorkingNode} root - The collection root
 */
export function alignServerVariableKeys(latest: V3Node, root: WorkingNode): void {
  const storedVariables = toVariables(root.get('variables')),
    latestValues = getServerValues(toVariables(latest?.variables)),
    storedValues = getServerValues(storedVariables),
    latestKeyByValue = new Map<unknown, string>(),
    renames = new Map<string, string>(),
    isAligned = (key: string): boolean => {
      return latestValues.has(key) && latestValues.get(key) === storedValues.get(key);
    };

  latestValues.forEach((value, key) => {
    if (!latestKeyByValue.has(value)) {
      latestKeyByValue.set(value, key);
    }
  });

  storedValues.forEach((value, key) => {
    const latestKey = latestKeyByValue.get(value);

    if (latestKey && !isAligned(key)) {
      renames.set(key, latestKey);
    }
  });

  if (renames.size === 0) {
    return;
  }

  const takenKeys = new Set([...latestValues.keys(), ...storedValues.keys()]),
    renamedTo = new Set(renames.values());

  storedValues.forEach((_value, key) => {
    if (renames.has(key) || !renamedTo.has(key) || isAligned(key)) {
      return;
    }

    let index = 1;

    while (takenKeys.has(`baseUrl${index}`)) {
      index += 1;
    }

    takenKeys.add(`baseUrl${index}`);
    renames.set(key, `baseUrl${index}`);
  });

  renameServerReferences(root, renames);

  // Two stored keys may hold the same URL, so only the first variable per server key is kept
  const seenKeys = new Set<string>(),
    variables: V3Variable[] = [];

  storedVariables.forEach((variable) => {
    if (!isServerVariable(variable)) {
      variables.push(variable);

      return;
    }

    const key = renames.get(variable.key as string) ?? (variable.key as string);

    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      variables.push({ ...variable, key });
    }
  });

  root.set('variables', variables);
}

/**
 * The variables referenced in the URL hosts of the collection's items and their examples. Items of kinds the
 * sync doesn't handle count too, so a variable they use isn't dropped.
 * @param {WorkingNode} root - The collection root
 * @returns {Set<string>} The variable names
 */
function getReferencedHostVariables(root: WorkingNode): Set<string> {
  const names = new Set<string>(),
    addReferences = (url: unknown): void => {
      if (typeof url === 'string') {
        getReferencedVariableNames(getV3UrlHost(url)).forEach((name) => {
          names.add(name);
        });
      }
    };

  forEachLiveItem(root, (item) => {
    addReferences(item.get('url'));

    item.liveChildren('examples').forEach((example) => {
      const request = example.get('request');

      if (isRecord(request)) {
        addReferences(request.url);
      }
    });
  });

  return names;
}

/**
 * Syncs the collection variables, once the items are merged. `baseUrl*` variables take the specification's
 * values, or are added when missing; those the specification no longer has are dropped unless a request or
 * example still uses them. Variables their values reference (e.g. `{{region}}`) are added when missing, stored
 * values being kept since users commonly change them. Other variables are left alone, and nothing changes when
 * the specification has no `baseUrl*` variable.
 *
 * With `syncAllCollectionVariables`, every specification variable takes the specification's value or is added,
 * and none is dropped.
 * @param {V3Node} latest - The specification-generated collection
 * @param {WorkingNode} root - The collection root
 * @param {boolean} syncAllCollectionVariables - Whether to sync every specification variable
 */
export function syncVariables(latest: V3Node, root: WorkingNode, syncAllCollectionVariables: boolean): void {
  const latestVariables = toVariables(latest.variables),
    syncedVariables = latestVariables.filter((variable) => {
      return syncAllCollectionVariables ? Boolean(variable?.key) : isServerVariable(variable);
    }),
    syncedKeys = new Set(syncedVariables.map((variable) => {
      return variable.key as string;
    }));

  if (syncedKeys.size === 0) {
    return;
  }

  let variables = toVariables(root.get('variables')).map((variable) => {
    return { ...variable };
  });

  if (!syncAllCollectionVariables) {
    const referencedNames = getReferencedHostVariables(root);

    variables = variables.filter((variable) => {
      return (
        !isServerVariable(variable) ||
        syncedKeys.has(variable.key as string) ||
        referencedNames.has(variable.key as string)
      );
    });
  }

  syncedKeys.forEach((key) => {
    const latestVariable = lastVariable(latestVariables, key) as V3Variable,
      variable = lastVariable(variables, key);

    if (variable) {
      variable.value = latestVariable.value;
    }
    else {
      variables.push({ ...latestVariable });
    }
  });

  if (!syncAllCollectionVariables) {
    syncedVariables.forEach(({ value }) => {
      getReferencedVariableNames(value).forEach((name) => {
        const latestVariable = lastVariable(latestVariables, name);

        if (latestVariable && !lastVariable(variables, name)) {
          variables.push({ ...latestVariable });
        }
      });
    });
  }

  root.set('variables', variables);
}
