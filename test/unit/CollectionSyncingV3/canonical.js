/*
 * The comparable form of a v3 collection tree, for comparing a synced collection with the expected one: node and
 * auth ids and auth names dropped (minted per sync / generated per conversion), raw JSON body contents parsed (the
 * sync keeps a stored body's formatting when its content is unchanged), and values that collection-service stores
 * the same (absent, null, empty lists and descriptions, `disabled: false`, a `none` or empty raw body) dropped.
 * The same comparison the fixtures were generated with (api-specification-service v3Fixtures/helpers.js).
 */
const RAW_BODY_TYPES = new Set(['text', 'json', 'xml', 'html', 'javascript', 'yaml']),
  // Lists whose empty value is the same as none
  LIST_FIELDS = new Set(['headers', 'queryParams', 'pathVariables', 'variables', 'scripts', 'items', 'examples']),
  PM_VARIABLE_SENTINEL = '',
  // Mirrors the sync's bare-variable protection, so `{ "id": {{id}} }` bodies compare as JSON
  protectBareVariables = (raw) => {
    let result = '',
      inString = false;

    for (let index = 0; index < raw.length; index++) {
      const char = raw[index];

      if (inString) {
        result += char;

        if (char === '\\') {
          index += 1;
          result += raw[index] !== undefined ? raw[index] : '';
        }
        else if (char === '"') {
          inString = false;
        }

        continue;
      }

      if (char === '"') {
        inString = true;
        result += char;

        continue;
      }

      if (char === '{' && raw[index + 1] === '{') {
        const end = raw.indexOf('}}', index + 2);

        if (end !== -1) {
          result += `"${PM_VARIABLE_SENTINEL}${raw.slice(index, end + 2)}${PM_VARIABLE_SENTINEL}"`;
          index = end + 1;

          continue;
        }
      }

      result += char;
    }

    return result;
  },
  parseJSONContent = (content) => {
    try {
      return { $json: JSON.parse(protectBareVariables(content)) };
    }
    catch (error) {
      return content;
    }
  },

  /*
    The comparable form of a v3 tree: node and auth ids and auth names dropped (minted / generated per
    conversion), raw JSON body contents parsed (the v3 sync keeps a stored body's formatting when its content
    is unchanged, where v2 re-serialises it), and values that collection-service stores the same — absent,
    null, empty lists and descriptions, `disabled: false`, a `none` or empty raw body — dropped.
  */
  canonical = (value, key = '') => {
    if (value === undefined || value === null) {
      return undefined;
    }

    if (Array.isArray(value)) {
      if (LIST_FIELDS.has(key) && value.length === 0) {
        return undefined;
      }

      // A collection or folder auth stored as a one-entry list of credential sets is that one auth
      if (key === 'auth' && value.length === 1) {
        return canonical(value[0], 'auth');
      }

      return value.map((entry) => {
        return canonical(entry, key === 'auth' ? 'authEntry' : '');
      });
    }

    if (typeof value !== 'object') {
      return key === 'description' && value === '' ? undefined : value;
    }

    // No body, and an empty raw one (both send nothing)
    if (
      key === 'body' &&
      (value.type === 'none' || (RAW_BODY_TYPES.has(value.type) && value.content === '' && !value.$type)) &&
      Object.keys(value).length <= 2
    ) {
      return undefined;
    }

    const result = {};

    Object.keys(value).forEach((member) => {
      if (
        (member === 'id' && (value.$kind !== undefined || key === 'auth' || key === 'authEntry')) ||
        ((key === 'auth' || key === 'authEntry') && member === 'name') ||
        (member === 'disabled' && value[member] === false)
      ) {
        return;
      }

      const memberValue = value[member],
        // Body content is payload, not model: it is compared as it is, its own ids and empty values included
        canonicalMember =
          member === 'content' && typeof memberValue === 'string' && RAW_BODY_TYPES.has(value.type)
            ? parseJSONContent(memberValue)
            : canonical(memberValue, member);

      if (canonicalMember !== undefined) {
        result[member] = canonicalMember;
      }
    });

    return result;
  },
  // The first differences between two comparable trees, as `path: expected ≠ actual` lines
  differences = (expected, actual, path = '$', found = []) => {
    if (found.length >= 15 || JSON.stringify(expected) === JSON.stringify(actual)) {
      return found;
    }

    if (
      expected &&
      actual &&
      typeof expected === 'object' &&
      typeof actual === 'object' &&
      Array.isArray(expected) === Array.isArray(actual)
    ) {
      new Set(Object.keys(expected).concat(Object.keys(actual))).forEach((member) => {
        differences(expected[member], actual[member], `${path}.${member}`, found);
      });

      return found;
    }

    found.push(`${path}: ${String(JSON.stringify(expected)).slice(0, 300)} ≠ ` +
      String(JSON.stringify(actual)).slice(0, 300));

    return found;
  };

module.exports = { canonical, differences };
