const _ = require('lodash'),
  { hash, flattenItems, requestKey, itemKey } = require('./utils'),
  { singular, isCollection, resourceFromParam, splitCustomMethod, mergeAllOf } = require('./normalize'),

  ROLE_RANK = { create: 0, list: 1, read: 2, update: 3, other: 4, delete: 5 },
  ROLES = {
    collection: { POST: 'create', GET: 'list' },
    item: { GET: 'read', PUT: 'update', PATCH: 'update', DELETE: 'delete' }
  },
  PARAM_LOCATIONS = { pathParam: 'path', queryParam: 'query', headers: 'header' },

  isParamSegment = (segment) => { return (/^\{.+\}$/).test(segment); },

  paramName = (segment) => { return segment.slice(1, -1); },

  // extractedTypes stores schemas and parameter lists as JSON strings.
  parseJson = (text) => {
    const parsed = typeof text === 'string' && text ? _.attempt(JSON.parse, text) : undefined;

    return _.isError(parsed) ? undefined : parsed;
  },

  // The body the converter's request sends, to tell which nested fields it has: parsed JSON, or a form's fields.
  // Undefined when that can't be told (no body, or not JSON).
  sentBody = (item) => {
    const body = _.get(item, 'request.body') || {};

    if (body.mode === 'raw') { return parseJson(body.raw); }

    return body.mode === 'urlencoded' || body.mode === 'formdata' ?
      _.fromPairs(_.map(body[body.mode], (entry) => { return [entry.key, entry.value]; })) : undefined;
  },

  /**
   * Classifies an operation by the shape of its path.
   *
   *   POST /pets -> create, GET /pets -> list, GET /pets/{petId} -> read,
   *   PUT|PATCH /pets/{petId} -> update, DELETE /pets/{petId} -> delete
   *
   * Each path parameter belongs to the resource named by the segment before it
   * (/specifications/{id}/files/{fileId} -> { id: 'specification', fileId: 'file' }), or by its own
   * name in a composite key (/repos/{owner}/{repo} -> { owner: 'owner', repo: 'repo' }).
   *
   * A trailing segment that is not a plural noun after an item or collection (/orders/{id}/cancel,
   * /users/{id}/avatar, /users/search), or a custom method (/orders/{id}:cancel), is an action or
   * singleton of the resource before it, with role `other`.
   *
   * @param {String} method - upper-case HTTP method
   * @param {String} path - path template
   * @returns {Object} resource, role, idParam, paramResources and collectionPath
   */
  classify = (method, path) => {
    const raw = path.split('/').filter(Boolean),
      { segment: lastRaw, action } = splitCustomMethod(_.last(raw) || ''),
      segments = raw.slice(0, -1).concat(lastRaw ? [lastRaw] : []),
      last = _.last(segments) || '',
      previous = segments[segments.length - 2],
      isTrailingAction = Boolean(previous) && !isParamSegment(last) && !isCollection(last) &&
        (isParamSegment(previous) || isCollection(previous)),
      owner = isTrailingAction ? segments.slice(0, -1) : segments,
      isItem = isParamSegment(_.last(owner) || ''),
      paramResources = {};

    segments.forEach((segment, index) => {
      if (!isParamSegment(segment)) { return; }

      const before = segments[index - 1],
        after = segments[index + 1],
        isComposite = !before || isParamSegment(before) || (after && isParamSegment(after));

      paramResources[paramName(segment)] = isComposite ? resourceFromParam(paramName(segment)) : singular(before);
    });

    return {
      resource: singular(_.last(owner.filter((segment) => { return !isParamSegment(segment); })) || 'root'),
      role: (!action && !isTrailingAction && ROLES[isItem ? 'item' : 'collection'][method]) || 'other',
      idParam: isItem ? paramName(_.last(owner)) : null,
      paramResources,
      collectionPath: `/${(isItem ? owner.slice(0, -1) : owner).join('/')}`
    };
  },

  /**
   * Lists every operation from the `extractedTypes` returned by convertV2WithTypes, keyed as
   * `method/path`, with its parameters, request body schema, the body it sends, response schemas and
   * classification. Query and header parameters carry the example value the converter put on the request.
   * Schemas composed with `allOf` are read as one object.
   * Operation ids are readable (`post_pets`); paths that read the same (`/a-b`, `/a_b`) get a hash suffix.
   *
   * @param {Object} extractedTypes - convertV2WithTypes result.extractedTypes
   * @param {Object} collection - convertV2WithTypes collection
   * @returns {Object[]} operations
   */
  listOperations = (extractedTypes, collection) => {
    const items = _.keyBy(flattenItems(collection.item), itemKey),
      exampleOf = (item, location, name) => {
        const entries = location === 'query' ? _.get(item, 'request.url.query') : _.get(item, 'request.header');

        return _.get(_.find(entries, { key: name }), 'value');
      };

    const operations = _.map(extractedTypes, (types, typeKey) => {
      const separator = typeKey.indexOf('/'),
        typeMethod = typeKey.slice(0, separator),
        path = typeKey.slice(separator),
        // An OAS 3.2 custom method keeps its case on the request (`Purge`); standard methods are upper case.
        method = items[requestKey(typeMethod, path)] ? typeMethod : typeMethod.toUpperCase(),
        item = items[requestKey(method, path)],
        typed = _.flatMap(PARAM_LOCATIONS, (location, field) => {
          return _.map(parseJson(_.get(types, ['request', field])), (param) => {
            return { in: location, name: param.keyName, required: Boolean(_.get(param, 'properties.required')),
              schema: _.pick(param.properties, ['type', 'format']), example: exampleOf(item, location, param.keyName) };
          });
        }),
        // A path parameter without a type (`schema: {}`, an enum) is left out of extractedTypes; the path names it.
        untypedPathParams = _.uniq(_.map(path.match(/\{[^}]+\}/g), paramName))
          .filter((name) => { return !_.some(typed, { in: 'path', name }); })
          .map((name) => { return { in: 'path', name, required: true, schema: {} }; }),
        params = typed.concat(untypedPathParams);

      return Object.assign({
        key: `${method} ${path}`,
        method,
        path,
        operationId: `${method.toLowerCase()}${path.replace(/[^a-zA-Z0-9]+/g, '_')}`,
        params,
        requestBodySchema: mergeAllOf(parseJson(_.get(types, 'request.body'))),
        sentBody: sentBody(item),
        responses: _.mapValues(types.response, (response) => { return { schema: mergeAllOf(parseJson(response.body)) }; })
      }, classify(method, path));
    });

    _.forEach(_.groupBy(operations, 'operationId'), (group) => {
      if (group.length > 1) { group.forEach((op) => { op.operationId += `_${hash(op.key, 6)}`; }); }
    });

    return operations;
  };

module.exports = { ROLE_RANK, listOperations };
