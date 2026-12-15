// Builds the contract-test requests from the converter's output: one numbered list in run order,
// wired with the links, then a children-first teardown. Each request keeps the converter's contract test script
// (status, body, header, missing-key and credential checks).
const _ = require('lodash'),
  { hash, flattenItems, requestKey, itemKey, toLodashPath } = require('./utils'),
  { normalizeType } = require('./normalize'),
  scripts = require('./scripts'),
  { CONTRACT_TEST_MARKER, missingKeyCheck, withCredentials } = require('../CollectionGeneration/contractTests'),

  // The marker line and the two comment lines after it.
  CONTRACT_TEST_HEADER_LINES = 3,

  SAVED_REASON = 'the request that saves it did not succeed',
  INPUT_REASON = 'no request returns it: set it in the environment',

  isIdParam = (op, param) => { return param.in === 'path' && param.name === op.idParam; },

  pathParts = (pointer) => { return String(pointer).split('/').filter(Boolean); },

  // A JSON body may hold unquoted placeholders for non-string values (`"count": {{count}}`): they're read as
  // marker strings, and written back unquoted.
  UNQUOTED = '__ct_unquoted__',

  parseBody = (raw) => {
    return _.attempt(JSON.parse, raw.replace(/([:[,]\s*)\{\{([^{}]+)\}\}/g, (match, before, name) => {
      return before + JSON.stringify(UNQUOTED + name);
    }));
  },

  stringifyBody = (body) => {
    return JSON.stringify(body, null, 2).replace(new RegExp(`"${UNQUOTED}([^"]+)"`, 'g'), '{{$1}}');
  },

  // A parameter's schema type, one even for OAS 3.1's `[string, null]`; for a body field at any depth, `*` being
  // every item of an array.
  typeOf = (op, param) => {
    if (param.in !== 'body') {
      return normalizeType(_.get(_.find(op.params, { in: param.in, name: param.name }), 'schema.type'));
    }

    return normalizeType(_.get(_.reduce(pathParts(param.path), (schema, part) => {
      return schema && (part === '*' ? schema.items : _.get(schema, ['properties', part]));
    }, op.requestBodySchema), 'type'));
  },

  withEvents = (item, prerequest, test) => {
    item.event = [['prerequest', prerequest], ['test', test]]
      .filter(([, exec]) => { return exec.length; })
      .map(([listen, exec]) => {
        return { listen, script: { type: 'text/javascript', exec: scripts.generatedBlock(exec) } };
      });

    return item;
  },

  // The converter's test script, without its own header: the marker block says the same.
  testExec = (item) => {
    const exec = [].concat(_.get(_.find(item.event, { listen: 'test' }), 'script.exec', [])),
      header = exec.indexOf(CONTRACT_TEST_MARKER);

    return header === -1 ? exec : exec.slice(0, header).concat(exec.slice(header + CONTRACT_TEST_HEADER_LINES));
  },

  setEntry = (list, key, value, ignoreCase) => {
    const entry = _.find(list, (candidate) => {
      return ignoreCase ? candidate.key.toLowerCase() === key.toLowerCase() : candidate.key === key;
    });

    if (entry) { Object.assign(entry, { value, disabled: false }); }
    else { list.push({ key, value }); }
  },

  // Points a path, query, header or body parameter at `{{variable}}`. Returns false when the request has no
  // place for it (e.g. an XML body), and null when the example has no value there to replace.
  useVariable = (request, param, variable, type) => {
    const value = `{{${variable}}}`;

    if (param.in === 'path') {
      const entry = _.find(request.url.variable, { key: param.name }),
        inline = `{{${param.name}}}`;

      if (entry) {
        entry.value = value;

        return true;
      }
      if (!_.some(request.url.path, (segment) => { return segment.includes(inline); })) { return false; }

      // Written inline as `{{petId}}` (before a custom method such as `:verify`).
      request.url.path = _.map(request.url.path, (segment) => { return segment.split(inline).join(value); });
      if (typeof request.url.raw === 'string') { request.url.raw = request.url.raw.split(inline).join(value); }

      return true;
    }
    if (param.in === 'query' || param.in === 'header') {
      const list = param.in === 'query' ? (request.url.query = request.url.query || []) :
          (request.header = request.header || []),
        prefix = _.get((/^(.+)id$/i).exec(param.name), 1),
        // `entityId` means nothing without its `entityType` sibling, so send that too.
        siblingKey = prefix && `${prefix}type`.toLowerCase(),
        sibling = siblingKey && _.find(list, (entry) => { return entry.key.toLowerCase() === siblingKey; });

      setEntry(list, param.name, value, param.in === 'header');
      if (sibling) { sibling.disabled = false; }

      return true;
    }

    const mode = _.get(request, 'body.mode'),
      parts = pathParts(param.path),
      isTopLevel = parts.length === 1;

    if (mode === 'urlencoded' || mode === 'formdata') {
      if (!isTopLevel) { return null; }
      setEntry(request.body[mode] = request.body[mode] || [], parts[0], value);

      return true;
    }
    if (mode !== 'raw') { return false; }

    const placeholder = `__CT_VAR__${variable}__`,
      body = parseBody(request.body.raw);
    let placed = 0;

    // A top-level field is added if missing. A nested one is filled only where the example has its parent,
    // in every item of an array.
    const fill = (node, [part, ...rest]) => {
      if (part === '*') { return _.isArray(node) && node.forEach((item) => { fill(item, rest); }); }
      if (!_.isPlainObject(node)) { return; }
      if (rest.length) { return fill(node[part], rest); }
      if (isTopLevel || _.has(node, part)) {
        node[part] = placeholder;
        placed += 1;
      }
    };

    if (_.isError(body)) { return false; }
    fill(body, parts);
    if (!placed) { return isTopLevel ? false : null; }
    request.body.raw = stringifyBody(body).split(`"${placeholder}"`)
      .join(!type || type === 'string' ? `"${value}"` : value);

    return true;
  },

  // The converter leaves each required header out once. A header the caller sends (e.g. an API key) is always
  // sent, so its check is dropped.
  withoutCallerHeaderChecks = (exec, op, headerNames) => {
    return _.difference(exec, _.filter(op.params, (param) => {
      return param.in === 'header' && headerNames.includes(param.name.toLowerCase());
    }).map((param) => { return missingKeyCheck({ in: 'header', name: param.name }); }));
  },

  // Optional query and header parameters are not sent; wiring a link re-enables one. Headers the
  // caller asked for (`keepHeaders`, lower case) are always sent. Header names are matched in any case, query
  // parameter names exactly.
  disableOptionalParams = (item, op, keepHeaders) => {
    const optional = (location) => {
      const key = (name) => { return location === 'header' ? name.toLowerCase() : name; },
        names = _(op.params).filter({ in: location, required: false }).map((p) => { return key(p.name); })
          .filter((name) => { return location !== 'header' || !keepHeaders.includes(name); }).value();

      return (entry) => { return names.includes(key(entry.key)); };
    };

    _.filter(item.request.url.query, optional('query'))
      .concat(_.filter(item.request.header, optional('header')))
      .forEach((entry) => { entry.disabled = true; });
  },

  // Sends the caller's headers on every request, replacing same-named headers from the spec. Credential
  // headers also replace the spec's own auth.
  applyHeaders = (collection, headers) => {
    const result = _.cloneDeep(collection),
      names = headers.map((header) => { return header.name.toLowerCase(); }),
      hasCredential = _.some(headers, 'credential');

    if (hasCredential) { delete result.auth; }
    flattenItems(result.item).forEach((item) => {
      item.request.header = _.reject(item.request.header, (entry) => {
        return names.includes(entry.key.toLowerCase());
      }).concat(headers.map((header) => { return { key: header.name, value: header.value }; }));
      if (hasCredential && item.request.auth && item.request.auth.type !== 'noauth') { delete item.request.auth; }
    });

    return result;
  },

  // Fixed collection id for a spec, so regenerating gives the same collection.
  uuidFrom = (seed) => {
    const h = hash(seed, 32);

    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20)}`;
  },

  buildRequests = ({ collection, operations, links, flows, headers }) => {
    const items = _.keyBy(flattenItems(collection.item), itemKey),
      opsById = _.keyBy(operations, 'operationId'),
      uses = _.groupBy(_.flatMap(links, (link) => {
        return _.map(link.consumers, (consumer) => { return Object.assign({ link }, consumer); });
      }), 'operation'),
      inputs = new Set(_.map(_.filter(links, { producer: null }), 'variable')),
      unapplied = [],
      requests = [];

    const usesOf = (op) => { return uses[op.key] || []; },

      itemOf = (op) => { return items[requestKey(op.method, op.path)]; },

      // A path parameter the converter writes inline (`{{personId}}:verify`) rather than as a path variable.
      isInline = (op, param) => {
        return param.in === 'path' && !_.find(_.get(itemOf(op), 'request.url.variable'), { key: param.name });
      },

      // Lodash path of a `$response.body#` value.
      savePath = (link) => { return toLodashPath(link.producer.value.replace(/^\$response\.body#/, '')); },

      headerNames = headers.map((header) => { return header.name.toLowerCase(); }),
      callerCredentials = _.filter(headers, 'credential').map((header) => { return { in: 'header', name: header.name }; }),

      // The converter's contract test script. Credential headers the caller sends replace the spec's auth, so the
      // credential checks are pointed at them.
      contractChecks = (item, op) => {
        const exec = withoutCallerHeaderChecks(testExec(item), op, headerNames);

        return callerCredentials.length ? withCredentials(exec, callerCredentials) : exec;
      },

      // A copy of the operation's request wired to the variables `variableFor` picks (null leaves a
      // parameter alone), and the inline path parameters wired to a variable of another name. Null when a linked
      // value can't be put into the request (reported in `unapplied`), or when `edit`, run on the wired request,
      // returns false.
      prepare = (op, variableFor, edit) => {
        if (!itemOf(op)) { return null; }

        const item = _.cloneDeep(itemOf(op)),
          renamedInline = {};

        disableOptionalParams(item, op, headerNames);
        delete item.response;

        const wired = usesOf(op).map(({ link, param }) => {
          const variable = variableFor(link, param);

          const placed = variable && useVariable(item.request, param, variable, typeOf(op, param));

          if (!variable || placed === null) { return null; }
          if (placed) {
            if (isInline(op, param) && variable !== param.name) { renamedInline[param.name] = variable; }

            return variable;
          }
          unapplied.push({ operation: op.key, param, variable });

          return false;
        });

        if (wired.includes(false) || (edit && !edit(item.request))) { return null; }

        return { item, needs: _.compact(wired), renamedInline };
      },

      // Numbered only once included, so left-out requests leave no gaps.
      add = ({ item, needs, renamedInline }, stepId, label, test) => {
        item.id = `ct-${hash(stepId)}`;
        item.name = `${requests.length + 1}. ${label}`;
        requests.push(withEvents(item, scripts.overrideInlinePath(renamedInline).concat(scripts.guard(
          _.zipObject(needs, needs.map((variable) => { return inputs.has(variable) ? INPUT_REASON : SAVED_REASON; })),
          needs.filter((variable) => { return inputs.has(variable); })
        )), test));
      },

      savesFor = (op) => {
        return links.filter((link) => { return _.get(link, 'producer.operation') === op.key; })
          .map((link) => { return { variable: link.variable, path: savePath(link) }; });
      },

      flowStep = (stepId) => {
        const [operationId, variant] = stepId.split(':'),
          op = opsById[operationId],
          expect404 = variant === 'expect-404',
          prepared = op && prepare(op, (link, param) => {
            return expect404 && isIdParam(op, param) ? `deleted_${link.variable}` : link.variable;
          });

        if (!prepared) { return; }

        const deletedIds = usesOf(op).filter(({ param }) => { return isIdParam(op, param); })
          .map(({ link }) => { return link.variable; });

        add(prepared, stepId, `${op.method} ${op.path}${expect404 ? ' (expect 404)' : ''}`,
          contractChecks(prepared.item, op).concat(
            expect404 ? scripts.expectGone : scripts.expectSuccess,
            scripts.save(expect404 ? [] : savesFor(op)),
            op.role === 'delete' ? scripts.markDeleted(deletedIds) : []
          ));
      };

    _.flatten(_.values(_.omit(flows, 'teardown'))).forEach(flowStep);
    _.forEach(flows.teardown, flowStep);

    return {
      requests,
      unapplied: _.uniqWith(unapplied, _.isEqual),
      inlinePathParams: _.uniq(_.flatMap(operations, (op) => {
        return usesOf(op).filter(({ param }) => { return isInline(op, param); }).map(({ param }) => { return param.name; });
      }))
    };
  },

  /**
   * Builds the output collection.
   *
   * @param {Object} options - options
   * @param {Object} options.collection - converter output
   * @param {Object[]} options.operations - operations
   * @param {Object[]} options.links - links; one with a null producer is an input, which the caller supplies,
   *   e.g. as an environment variable
   * @param {Object} options.flows - run order from buildFlows
   * @param {String} options.seed - seed for the collection id (the spec hash)
   * @param {Object[]} [options.headers] - { name, value, credential }: sent on every request; credential
   *   headers are left out of the no-token checks
   * @returns {Object} { collection, unapplied }: the collection's own pre-request applies environment
   *   overrides (see scripts.overrideFromEnvironment); unapplied lists linked values a request has no place for
   *   ({ operation, param, variable }); those requests are left out
   */
  buildCollection = ({ collection, operations, links, flows, seed, headers = [] }) => {
    const source = headers.length ? applyHeaders(collection, headers) : collection,
      { requests, unapplied, inlinePathParams } = buildRequests({ collection: source, operations, links, flows,
        headers }),
      info = Object.assign({}, source.info, { _postman_id: uuidFrom(seed) }),
      event = [{ listen: 'prerequest',
        script: { type: 'text/javascript', exec: scripts.generatedBlock(scripts.overrideFromEnvironment) } }]
        .concat(source.event || []),
      // The converter keeps an inline path parameter's example in a collection variable. Each is linked here, so
      // the example would count as a value saved or set (unless another variable, such as baseUrl, uses it).
      variable = _.reject(source.variable, ({ key }) => {
        return inlinePathParams.includes(key) && !_.some(source.variable, (other) => {
          return other.key !== key && String(other.value).includes(`{{${key}}}`);
        });
      });

    return {
      collection: Object.assign({}, source, { info, event, item: requests }, source.variable ? { variable } : {}),
      unapplied
    };
  };

  /**
   * The values the requests' auth needs, one entry per auth (its type and where it's sent): its `{{placeholders}}`
   * and how many requests send it. OAuth 2 is left out: the converter gives it no token to fill in.
   *
   * @param {Object} collection - the built collection
   * @returns {Object[]} { auth, in: header|query, name, variables, requests }
   */
  credentialValues = (collection) => {
    const entries = {};

    flattenItems(collection.item).forEach((item) => {
      const auth = item.request.auth || collection.auth,
        type = _.get(auth, 'type'),
        options = _.get(auth, type, []),
        option = (key) => { return _.get(_.find(options, { key }), 'value'); };

      if (!type || type === 'noauth' || type === 'oauth2') { return; }

      const sentAs = type === 'apikey' ? { in: option('in') === 'query' ? 'query' : 'header', name: option('key') } :
          { in: 'header', name: 'Authorization' },
        id = JSON.stringify([type, sentAs]),
        variables = _.uniq(_.flatMap(options, ({ value }) => {
          return (String(value).match(/\{\{[^{}]+\}\}/g) || []).map((placeholder) => { return placeholder.slice(2, -2); });
        }));

      if (!variables.length) { return; }
      entries[id] = entries[id] || Object.assign({ auth: type }, sentAs, { variables, requests: 0 });
      entries[id].requests += 1;
    });

    return _.values(entries);
  };

module.exports = { buildCollection, credentialValues };
