/**
 * Path variable extraction (mirrors the v2 sync's `extractPostmanVariablesFromPathComponents`).
 */

/**
 * The path variables to keep when a stored request uses a Postman variable (`{{xyz}}`) where the
 * specification-generated path has a parameter (`:name`): each becomes `{ key: name, value: '{{xyz}}' }`, so
 * the request keeps resolving the segment from the variable.
 * @param {string[]} latestPath - The specification-generated path segments
 * @param {string[]} storedPath - The stored request's path segments
 * @returns {{ key: string, value: string }[]} The path variables to upsert
 */
export function extractPostmanVariablesFromPathComponents(
  latestPath: string[],
  storedPath: string[]
): { key: string; value: string }[] {
  if (!latestPath || !storedPath || latestPath.length !== storedPath.length) {
    return [];
  }

  const variables: { key: string; value: string }[] = [];

  for (let index = 0; index < latestPath.length; index++) {
    const latestComponent = latestPath[index],
      storedComponent = storedPath[index],
      isStoredVariable =
        storedComponent.startsWith('{{') && storedComponent.endsWith('}}') && storedComponent.length > 4,
      isLatestParameter = latestComponent.startsWith(':') && latestComponent.length > 1;

    if (isStoredVariable && isLatestParameter) {
      variables.push({ key: latestComponent.slice(1), value: storedComponent });
    }
  }

  return variables;
}
