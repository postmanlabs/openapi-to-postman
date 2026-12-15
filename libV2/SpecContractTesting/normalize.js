// Normalisation: makes different spellings of the same API shape look alike to the linking rules,
// e.g. `people` and `person`, `{ items: [...] }` and `[...]`, `type: [string, null]` and `string`.
const _ = require('lodash'),

  IRREGULAR_PLURALS = {
    people: 'person', children: 'child', men: 'man', women: 'woman', mice: 'mouse', geese: 'goose',
    feet: 'foot', teeth: 'tooth', indices: 'index', matrices: 'matrix', vertices: 'vertex',
    criteria: 'criterion', statuses: 'status', aliases: 'alias', buses: 'bus', quizzes: 'quiz',
    // Nouns ending in -ie, which the -ies rule would turn into -y (`movies` -> `movy`).
    movies: 'movie', cookies: 'cookie', zombies: 'zombie', selfies: 'selfie', calories: 'calorie', pies: 'pie',
    ties: 'tie', lies: 'lie', rookies: 'rookie', hoodies: 'hoodie', genies: 'genie', prairies: 'prairie',
    newbies: 'newbie', freebies: 'freebie', brownies: 'brownie', smoothies: 'smoothie', goalies: 'goalie',
    sorties: 'sortie', veggies: 'veggie'
  },

  // Properties that wrap the real payload: `{ data: ... }`, `{ items: [...] }`, HAL `_embedded`.
  WRAPPER_KEYS = ['data', 'items', 'results', 'result', 'records', 'payload', 'content', '_embedded'],

  isContainer = (schema) => {
    return Boolean(schema &&
      (schema.type === 'object' || schema.type === 'array' || schema.properties || schema.items));
  },

  /**
   * Lower-case alphanumerics only, so `petId`, `pet_id` and `PetID` compare equal.
   *
   * @param {String} name - name
   * @returns {String} normalised name
   */
  normalizeName = (name) => { return String(name).toLowerCase().replace(/[^a-z0-9]/g, ''); },

  /**
   * English singular of a path segment: `people` -> `person`, `addresses` -> `address`.
   *
   * @param {String} word - word
   * @returns {String} singular
   */
  singular = (word) => {
    const irregular = IRREGULAR_PLURALS[String(word).toLowerCase()];

    if (irregular) { return irregular; }
    if ((/ies$/i).test(word)) { return word.replace(/ies$/i, 'y'); }
    if ((/yses$/i).test(word)) { return word.replace(/yses$/i, 'ysis'); }
    if ((/(ss|us|is)$/i).test(word)) { return word; }
    if ((/(sses|xes|ches|shes|zzes)$/i).test(word)) { return word.replace(/es$/i, ''); }

    return word.replace(/s$/i, '');
  },

  /**
   * Whether a path segment names a collection (a plural noun).
   *
   * @param {String} segment - static path segment
   * @returns {Boolean} true for collections like `files`, false for `publish`, `avatar`, `me`
   */
  isCollection = (segment) => { return singular(segment).toLowerCase() !== String(segment).toLowerCase(); },

  /**
   * Resource named by a parameter itself: `{repoId}` -> `repo`, `{owner}` -> `owner`.
   *
   * @param {String} name - parameter name
   * @returns {String} resource
   */
  resourceFromParam = (name) => { return singular(String(name).replace(/[-_]?(id|uuid)$/i, '') || name); },

  /**
   * Whether a field identifies an instance of `resource`: `id`, `uuid`, `<resource>Id`, `<resource>_id`.
   *
   * @param {String} name - field name
   * @param {String} resource - resource name
   * @returns {Boolean} true for identifier fields
   */
  isIdField = (name, resource) => {
    const field = normalizeName(name);

    return field === 'id' || field === 'uuid' || field === normalizeName(`${resource}id`);
  },

  /**
   * Whether a name ends in one of `words` as a word of its own: `ownerId`, `owner_id`, `OWNER-ID`, `ownerID`,
   * `APIKey` or the word itself, but not `paid`, `valid` or `monkey`. An all-lower-case `ownerid` doesn't count.
   *
   * @param {String} name - name
   * @param {String[]} words - lower-case words, e.g. `['id', 'uuid']`
   * @returns {Boolean} true when the name ends in one of them
   */
  endsWithWord = (name, words) => {
    const text = String(name),
      match = new RegExp(`(?:${words.join('|')})$`, 'i').exec(text);

    if (!match) { return false; }

    const before = text.slice(0, match.index),
      word = match[0];

    return !before || (/[^A-Za-z0-9]$/).test(before) ||
      ((/^[A-Z]/).test(word) && ((/[a-z0-9]$/).test(before) || (/^[A-Z][a-z]/).test(word)));
  },

  /**
   * An object schema composed with `allOf`, read as one object: its parts' properties merged, at any depth.
   *
   * @param {*} schema - schema
   * @returns {*} copy without `allOf`; anything else as it is
   */
  mergeAllOf = (schema) => {
    if (!_.isPlainObject(schema)) { return schema; }

    const merged = _.mapValues(_.omit(schema, 'allOf'), (value, key) => {
        if (key === 'properties' && _.isPlainObject(value)) { return _.mapValues(value, mergeAllOf); }

        return key === 'items' || key === 'additionalProperties' ? mergeAllOf(value) : value;
      }),
      parts = _.filter(_.map(schema.allOf, mergeAllOf), _.isPlainObject),
      properties = Object.assign({}, ..._.map(parts, 'properties'), merged.properties);

    if (!parts.length) { return merged; }
    if (!merged.type && _.find(parts, 'type')) { merged.type = _.find(parts, 'type').type; }
    if (!_.isEmpty(properties)) { merged.properties = properties; }

    return merged;
  },

  /**
   * One JSON Schema type: OpenAPI 3.1 `[string, null]` -> `string`.
   *
   * @param {String|String[]} type - schema type
   * @returns {String|undefined} type
   */
  normalizeType = (type) => {
    return _.isArray(type) ? _.find(type, (t) => { return t !== 'null'; }) : type;
  },

  /**
   * Whether an object schema is a map rather than a record: `additionalProperties` without
   * properties, or example-derived keys such as `task_id`, `task_id1`, `task_id2`.
   *
   * @param {Object} schema - object schema
   * @returns {Boolean} true for maps
   */
  isMap = (schema) => {
    const names = _.keys(_.get(schema, 'properties'));

    if (!names.length) { return isContainer(schema) && Boolean(_.get(schema, 'additionalProperties')); }

    return names.some((name) => {
      const numbered = names.filter((other) => {
        return other !== name && other.startsWith(name) && (/^\d+$/).test(other.slice(name.length));
      });

      return numbered.length >= 2;
    });
  },


  /**
   * Unwraps payload wrappers (`{ data }`, `{ items }`, HAL `{ _embedded: { pets } }`) up to two levels.
   *
   * @param {Object} schema - response body schema
   * @param {Number} [level=0] - wrappers unwrapped so far
   * @returns {Object} { schema, pointer } of the payload
   */
  unwrap = (schema, level = 0) => {
    const key = level < 2 && _.find(WRAPPER_KEYS, (k) => { return isContainer(_.get(schema, ['properties', k])); });

    if (!key) { return { schema, pointer: '' }; }

    const inner = schema.properties[key];

    // HAL: `_embedded` holds one entry per relation; only a single one is unambiguous.
    if (key === '_embedded') {
      const relations = _.keys(_.pickBy(inner.properties, isContainer));

      return relations.length === 1 ?
        { schema: inner.properties[relations[0]], pointer: `/_embedded/${relations[0]}` } :
        { schema, pointer: '' };
    }

    const rest = unwrap(inner, level + 1);

    return { schema: rest.schema, pointer: `/${key}${rest.pointer}` };
  },

  /**
   * Splits a Google-style custom method off a path segment: `{id}:cancel` -> `{id}` + `cancel`.
   *
   * @param {String} segment - path segment
   * @returns {Object} { segment, action }
   */
  splitCustomMethod = (segment) => {
    const match = (/^(.*[^:]):([A-Za-z][\w-]*)$/).exec(segment);

    return match ? { segment: match[1], action: match[2] } : { segment, action: null };
  };

module.exports = {
  isContainer, normalizeName, singular, isCollection, resourceFromParam, isIdField, endsWithWord, mergeAllOf,
  normalizeType, isMap, unwrap, splitCustomMethod
};
