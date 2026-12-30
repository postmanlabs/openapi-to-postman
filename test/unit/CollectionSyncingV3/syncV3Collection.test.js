const { expect } = require('chai'),
  { Url } = require('postman-collection'),
  { syncV3Collection } = require('../../../dist/index.js'),
  {
    buildQueryString,
    getV3UrlPath,
    getRequestIdentifier,
    matchIdentifiers,
    withQueryParams
  } = require('../../../dist/libV2/SpecificationCollectionSyncingV3/spec-to-collection/path'),
  { applyOps } = require('./applyV3MutationOps.js'),
  { canonical } = require('./canonical.js'),
  STORED_ID = 'c0000000000000000000000c',
  mintIds = () => {
    let counter = 0;

    return () => {
      counter += 1;

      return `new${String(counter).padStart(21, '0')}`;
    };
  },
  collection = (items, fields) => {
    return Object.assign({ $kind: 'collection', id: STORED_ID, name: 'C', items }, fields);
  },
  folder = (name, items, fields) => {
    return Object.assign({ $kind: 'collection', name, items }, fields);
  },
  request = (name, method, url, fields) => {
    return Object.assign({ $kind: 'http-request', name, method, url }, fields);
  },
  example = (name, statusCode, fields) => {
    return Object.assign({
      $kind: 'http-example',
      name,
      request: { url: '{{baseUrl}}/pets', method: 'GET' },
      response: { statusCode, statusText: 'S', body: { type: 'json', content: '{}' } }
    }, fields);
  },
  // Gives a tree stable ids, like a stored export
  withIds = (node, prefix = 'n') => {
    let counter = 0;

    const visit = (current) => {
      if (current.id === undefined) {
        counter += 1;
        current.id = `${prefix}${String(counter).padStart(23, '0')}`;
      }

      ['items', 'examples'].forEach((field) => {
        (current[field] || []).forEach(visit);
      });
    };

    visit(node);

    return node;
  },
  clone = (value) => {
    return JSON.parse(JSON.stringify(value));
  },
  sync = (latest, stored, syncOptions, options) => {
    return syncV3Collection(latest, stored, syncOptions, Object.assign({ mintId: mintIds() }, options));
  },
  syncAndApply = (latest, stored, syncOptions, options) => {
    const result = sync(latest, stored, syncOptions, options);

    return Object.assign({ synced: applyOps(stored, result.ops, result.rootPatch) }, result);
  };

describe('canonical (fixture comparison)', function () {
  it('ignores node and auth ids, but nothing inside a JSON body', function () {
    const node = (id, content) => {
      return { $kind: 'http-request', id, auth: { id, type: 'basic' }, body: { type: 'json', content } };
    };

    expect(canonical(node('a', '{"id":1}'))).to.eql(canonical(node('b', '{ "id": 1 }')));

    ['{"id":2}', '{"id":1,"disabled":false}', '{"id":1,"items":[]}', '{"id":1,"name":null}'].forEach((content) => {
      expect(canonical(node('a', content)), content).to.not.eql(canonical(node('a', '{"id":1}')));
    });
  });
});

describe('syncV3Collection', function () {
  describe('writes only real changes', function () {
    it('writes nothing for a collection already in sync', function () {
      const latest = collection([folder('pets', [request('List', 'GET', '{{baseUrl}}/pets', {
          headers: [{ key: 'Accept', value: 'application/json' }],
          examples: [example('OK', 200)]
        })])], { description: 'Pets', variables: [{ key: 'baseUrl', value: 'https://x' }] }),
        { ops, rootPatch } = sync(latest, withIds(clone(latest)));

      expect(ops).to.be.empty;
      expect(rootPatch).to.be.empty;
    });

    it('treats values that only differ in form as unchanged', function () {
      const latest = collection([request('List', 'GET', '{{baseUrl}}/pets', {
          headers: [{ key: 'Accept', value: 'application/json' }],
          description: ''
        })], { description: '' }),
        stored = withIds(collection([request('List', 'GET', '{{baseUrl}}/pets', {
          headers: [{ key: 'Accept', value: 'application/json', disabled: false, description: '' }],
          queryParams: [],
          pathVariables: [],
          body: { type: 'none' },
          scripts: []
        })], { type: 'extensibleCollection' })),
        { ops, rootPatch } = sync(latest, stored);

      expect(ops).to.be.empty;
      expect(rootPatch).to.be.empty;
    });

    it('patches only the changed fields: add for a new one, replace for a changed one, remove for a dropped one',
      function () {
        const stored = withIds(collection([request('List', 'GET', '{{baseUrl}}/pets', {
            description: 'old',
            headers: [{ key: 'Accept', value: 'application/json' }]
          })], { description: 'old root' })),
          latest = collection([request('List pets', 'GET', '{{baseUrl}}/pets', {
            headers: [{ key: 'Accept', value: 'application/xml' }],
            queryParams: [{ key: 'limit', value: '10' }],
            url: '{{baseUrl}}/pets?limit=10'
          })]),
          { ops, rootPatch } = sync(latest, stored);

        expect(rootPatch).to.eql([{ op: 'remove', path: '/description' }]);
        expect(ops).to.have.lengthOf(1);
        expect(ops[0].op).to.equal('update');
        expect(ops[0].patch).to.deep.include.members([
          { op: 'replace', path: '/url', value: '{{baseUrl}}/pets?limit=10' },
          { op: 'add', path: '/queryParams', value: [{ key: 'limit', value: '10' }] },
          { op: 'replace', path: '/name', value: 'List pets' },
          { op: 'remove', path: '/description' }
        ]);
        // The stored header value is kept, so the headers don't change
        expect(ops[0].patch.map((op) => { return op.path; })).to.not.include('/headers');
      });

    it('never touches fields the sync does not own', function () {
      const stored = withIds(collection([request('List', 'GET', '{{baseUrl}}/pets', {
          scripts: [{ type: 'afterResponse', code: 'pm.test()' }],
          settings: { followRedirects: false },
          unknownField: 1
        })])),
        latest = collection([request('List', 'GET', '{{baseUrl}}/pets', { description: 'new' })]),
        { ops } = sync(latest, stored);

      expect(ops[0].patch).to.eql([{ op: 'add', path: '/description', value: 'new' }]);
    });

    it('does not mutate its inputs', function () {
      const latest = collection([request('List', 'GET', '{{baseUrl}}/pets', {
          headers: [{ key: 'Accept', value: 'application/json' }], examples: [example('OK', 200)]
        })]),
        stored = withIds(collection([request('List', 'GET', '{{baseUrl}}/pets', {
          headers: [{ key: 'Content-Type', value: 'text/plain' }], examples: [example('Gone', 404)]
        })])),
        latestCopy = clone(latest),
        storedCopy = clone(stored);

      sync(latest, stored);

      expect(latest).to.eql(latestCopy);
      expect(stored).to.eql(storedCopy);
    });

    it('requires a collection id', function () {
      expect(() => { syncV3Collection(collection([]), { $kind: 'collection', items: [] }); })
        .to.throw(/collectionId/);
    });

    it('requires maxDeleteTargets to be an integer from 1 to 400', function () {
      const stored = withIds(collection([
          request('A', 'GET', '{{baseUrl}}/a'), request('B', 'GET', '{{baseUrl}}/b')
        ])),
        deletes = (maxDeleteTargets) => {
          return sync(collection([]), stored, { deleteOrphanedRequests: true }, { maxDeleteTargets }).ops;
        };

      [0, -1, NaN, 1.5, 401, Infinity, '10'].forEach((value) => {
        expect(() => { deletes(value); }, String(value)).to.throw('maxDeleteTargets must be an integer from 1 to 400');
      });

      expect(deletes(1).map((op) => { return op.payload.length; })).to.eql([1, 1]);
      expect(deletes(400).map((op) => { return op.payload.length; })).to.eql([2]);
    });
  });

  describe('URLs and request identity', function () {
    const urls = [
      '{{baseUrl}}/pets/:id?x=1#h', 'https://api.x.com:8443/v1/pets', '/pets', '{{baseUrl}}', 'http://u:p@h.com/a/b/',
      'pets/{{id}}', '{{baseUrl}}/a//b', '{{base/Url}}/a?{{q?x}}=1', 'file:////etc/hosts', 'http:///x.com/a',
      '  {{baseUrl}}/a\\b', '{{baseUrl}}/a#frag?not-query', '',
      'https://x.test/😀\\pets', '{{baseUrl}}/😀\\a\\{{b\\c}}'
    ];

    urls.forEach((url) => {
      it(`reads the path of ${JSON.stringify(url)} like postman-collection`, function () {
        const parsed = new Url(url);

        // postman-collection 5.0.0 throws for a URL without a path, where 5.0.1 (what the v2 sync ran on) gives `/`
        expect(getV3UrlPath(url)).to.equal(parsed.path ? parsed.getPath(true) : '/');
      });
    });

    it('builds query strings like postman-collection', function () {
      [
        [{ key: 'a', value: '1' }, { key: 'b', value: null }, { key: null, value: 'c' }, { key: 'd', value: '' }],
        [{ key: 'a&b', value: 'c#d=e' }, { key: 'x={{v&w}}', value: '{{y#z}}' }],
        [{ key: 'off', value: '1', disabled: true }],
        [{ key: '', value: null }],
        [{ key: 'on', value: '1' }, { key: 'off', value: '2', disabled: true }]
      ].forEach((query) => {
        const url = new Url({ host: ['{{baseUrl}}'], path: ['pets'], query });

        expect(withQueryParams('{{baseUrl}}/pets?stale=1#top', query))
          .to.equal(`${url.toString()}#top`);
      });

      expect(buildQueryString([])).to.equal(undefined);
    });

    it('identifies requests by method and path, ignoring host, query and parameter names', function () {
      const identifier = getRequestIdentifier(request('r', 'get', 'https://a.com/pets/:id?x=1'));

      expect(identifier).to.equal('GET/pets/:id');
      expect(matchIdentifiers(identifier, getRequestIdentifier(request('r', 'GET', '{{baseUrl}}/pets/{{petId}}'))))
        .to.equal(true);
      expect(matchIdentifiers(identifier, 'GET/pets/42')).to.equal(false);
      expect(matchIdentifiers(identifier, 'POST/pets/:id')).to.equal(false);
    });
  });

  describe('request merge', function () {
    const syncRequest = (latestFields, storedFields, syncOptions) => {
      const stored = withIds(collection([request('R', 'POST', '{{baseUrl}}/pets/:id', storedFields)])),
        latest = collection([request('R', 'POST', '{{baseUrl}}/pets/:id', latestFields)]);

      return syncAndApply(latest, stored, syncOptions).synced.items[0];
    };

    it('keeps stored header values (keys matched case-insensitively) and drops headers the spec lacks', function () {
      const synced = syncRequest({
        headers: [{ key: 'X-Trace', value: '<string>', $type: 'string' }, { key: 'X-New', value: '<n>' }]
      }, {
        headers: [{ key: 'x-trace', value: 'abc', disabled: true }, { key: 'X-Old', value: 'gone' }]
      });

      expect(synced.headers).to.eql([
        { key: 'X-Trace', value: 'abc', disabled: true, $type: 'string' },
        { key: 'X-New', value: '<n>' }
      ]);
    });

    it('carries the stored Accept / Content-Type over when the spec does not generate them', function () {
      const synced = syncRequest({ headers: [{ key: 'X-A', value: '1' }] }, {
        headers: [{ key: 'Content-Type', value: 'application/x-www-form-urlencoded' }, { key: 'X-A', value: '2' }]
      });

      expect(synced.headers).to.eql([
        { key: 'X-A', value: '2' }, { key: 'Content-Type', value: 'application/x-www-form-urlencoded' }
      ]);
    });

    it('keeps the stored headers when the spec generates none', function () {
      const synced = syncRequest({ headers: [] }, { headers: [{ key: 'X-User', value: 'mine' }] });

      expect(synced.headers).to.eql([{ key: 'X-User', value: 'mine' }]);
    });

    it('keeps stored query param values (case-sensitive keys) and rebuilds the URL from them', function () {
      const stored = withIds(collection([request('R', 'GET', '{{baseUrl}}/pets?limit=5&Mode=x', {
          queryParams: [{ key: 'limit', value: '5' }, { key: 'Mode', value: 'x' }]
        })])),
        latest = collection([request('R', 'GET', '{{baseUrl}}/pets?limit=<integer>&mode=<string>', {
          queryParams: [{ key: 'limit', value: '<integer>' }, { key: 'mode', value: '<string>' }]
        })]),
        synced = syncAndApply(latest, stored).synced.items[0];

      expect(synced.queryParams).to.eql([{ key: 'limit', value: '5' }, { key: 'mode', value: '<string>' }]);
      expect(synced.url).to.equal('{{baseUrl}}/pets?limit=5&mode=<string>');
    });

    it('keeps the stored URL when it only differs in form', function () {
      const stored = withIds(collection([request('R', 'GET', '{{baseUrl}}/pets?off=1', {
          queryParams: [{ key: 'off', value: '1', disabled: true }]
        })])),
        latest = collection([request('R', 'GET', '{{baseUrl}}/pets', {
          queryParams: [{ key: 'off', value: '<v>', disabled: true }]
        })]),
        { ops } = sync(latest, stored);

      expect(ops).to.be.empty;
    });

    it('keeps stored path variable values, and stored {{variables}} standing for path parameters', function () {
      const stored = withIds(collection([request('R', 'GET', '{{baseUrl}}/pets/{{petId}}/toys/:toyId', {
          pathVariables: [{ key: 'toyId', value: '7' }]
        })])),
        latest = collection([request('R', 'GET', '{{baseUrl}}/pets/:id/toys/:toyId', {
          pathVariables: [{ key: 'id', value: '<string>', description: 'Pet' }, { key: 'toyId', value: '<string>' }]
        })]),
        synced = syncAndApply(latest, stored).synced.items[0];

      expect(synced.url).to.equal('{{baseUrl}}/pets/:id/toys/:toyId');
      expect(synced.pathVariables).to.eql([
        { key: 'id', value: '{{petId}}', description: 'Pet' }, { key: 'toyId', value: '7' }
      ]);
    });

    it('deep-merges raw JSON bodies: spec keys, stored values, bare variables kept', function () {
      const synced = syncRequest({
        body: { type: 'json', content: '{"id": "<long>", "tags": [], "new": "<string>"}', $type: '{"type":"object"}' }
      }, {
        body: { type: 'json', content: '{"id": {{petId}}, "tags": ["a"], "old": 1}' }
      });

      expect(synced.body.$type).to.equal('{"type":"object"}');
      expect(synced.body.content).to.equal('{\n  "id": {{petId}},\n  "tags": [\n    "a"\n  ],\n  "new": "<string>"\n}');
    });

    it('keeps a stored JSON body (and its formatting) when the merged content is the same', function () {
      const stored = withIds(collection([request('R', 'POST', '{{baseUrl}}/pets', {
          body: { type: 'json', content: '{"id":{{petId}},"name":"Rex"}' }
        })])),
        latest = collection([request('R', 'POST', '{{baseUrl}}/pets', {
          body: { type: 'json', content: '{\n  "id": "<long>",\n  "name": "<string>"\n}' }
        })]),
        { ops } = sync(latest, stored);

      expect(ops).to.be.empty;
    });

    it('keeps the stored body when the spec body is not raw, or empty', function () {
      const stored = { type: 'json', content: '{"a":1}' };

      expect(syncRequest({ body: { type: 'urlencoded', content: [{ key: 'k', value: 'v' }] } }, { body: stored }).body)
        .to.eql(stored);
      expect(syncRequest({ body: { type: 'text', content: '' } }, { body: stored }).body).to.eql(stored);
      expect(syncRequest({}, { body: stored }).body).to.eql(stored);
    });

    it('takes the spec body when the stored one is missing or the spec body is raw over a form body', function () {
      const specBody = { type: 'json', content: '{"a":"<string>"}' };

      expect(syncRequest({ body: specBody }, {}).body).to.eql(specBody);
      expect(syncRequest({ body: specBody }, { body: { type: 'formdata', content: [] } }).body).to.eql(specBody);
    });

    it('takes headers, body and URL from the spec as they are with syncExamples', function () {
      const synced = syncRequest({
        headers: [{ key: 'X-A', value: '<a>' }],
        body: { type: 'json', content: '{"a":"<a>"}' }
      }, {
        headers: [{ key: 'X-A', value: 'mine' }],
        body: { type: 'json', content: '{"a":"mine"}' }
      }, { syncExamples: true });

      expect(synced.headers).to.eql([{ key: 'X-A', value: '<a>' }]);
      expect(synced.body.content).to.equal('{"a":"<a>"}');
    });
  });

  describe('auth', function () {
    const apikey = (credentials, fields) => {
        return Object.assign({ type: 'apikey', credentials }, fields);
      },
      syncAuth = (latestAuth, storedAuth) => {
        const stored = withIds(collection([request('R', 'GET', '{{baseUrl}}/a', { auth: storedAuth })])),
          latest = collection([request('R', 'GET', '{{baseUrl}}/a', { auth: latestAuth })]);

        return syncAndApply(latest, stored).synced.items[0].auth;
      };

    it('takes the spec-owned apikey credentials (key, in) and keeps the stored secret and id', function () {
      expect(syncAuth(
        apikey([
          { key: 'key', value: 'X-Api-Key' }, { key: 'value', value: '{{apiKey}}' }, { key: 'in', value: 'query' }
        ]),
        apikey([{ key: 'key', value: 'X-Old' }, { key: 'value', value: 's3cret' }, { key: 'in', value: 'header' }],
          { id: 'a1' })
      )).to.eql(apikey([
        { key: 'key', value: 'X-Api-Key' }, { key: 'value', value: 's3cret' }, { key: 'in', value: 'query' }
      ], { id: 'a1' }));
    });

    it('keeps stored bearer credentials', function () {
      expect(syncAuth(
        { type: 'bearer', credentials: [{ key: 'token', value: '{{bearerToken}}' }] },
        { type: 'bearer', id: 'b1', credentials: [{ key: 'token', value: 'abc' }] }
      )).to.eql({ id: 'b1', type: 'bearer', credentials: [{ key: 'token', value: 'abc' }] });
    });

    it('keeps the stored auth when the spec has none', function () {
      const stored = { type: 'bearer', id: 'b1', credentials: [{ key: 'token', value: 'abc' }] };

      expect(syncAuth(undefined, stored)).to.eql(stored);
    });

    it('syncs collection auth stored as an array', function () {
      const stored = withIds(collection([], {
          auth: [
            apikey([{ key: 'key', value: 'K' }, { key: 'value', value: 'secret' }], { id: 'r1', name: 'apikey auth' })
          ]
        })),
        latest = collection([], { auth: [apikey([{ key: 'key', value: 'K2' }, { key: 'in', value: 'header' }])] }),
        { synced } = syncAndApply(latest, stored);

      expect(synced.auth).to.eql([apikey([
        { key: 'key', value: 'K2' }, { key: 'value', value: 'secret' }, { key: 'in', value: 'header' }
      ], { id: 'r1', name: 'apikey auth' })]);
    });
  });

  describe('examples', function () {
    const syncExamples = (latestExamples, storedExamples, syncOptions) => {
      const stored = withIds(collection([request('R', 'GET', '{{baseUrl}}/pets', { examples: storedExamples })])),
        latest = collection([request('R', 'GET', '{{baseUrl}}/pets', { examples: latestExamples })]);

      return syncAndApply(latest, stored, syncOptions);
    };

    it('pairs examples by status code in order, adds new ones last and deletes those whose code is gone', function () {
      const { synced, ops } = syncExamples(
          [example('OK first', 200), example('OK second', 200), example('Created', 201)],
          [example('Gone', 404), example('mine 200', 200), example('extra', 500)]
        ),
        examples = synced.items[0].examples;

      expect(examples.map((entry) => { return entry.name; })).to.eql(['OK first', 'OK second', 'Created']);
      expect(ops[ops.length - 1].op).to.equal('delete');
      expect(ops[ops.length - 1].payload.map((target) => { return target.$kind; }))
        .to.eql(['http-example', 'http-example']);
    });

    it('keeps an example request body (and its formatting) when the merged content is the same', function () {
      const withBody = (content) => {
        return [example('OK', 200, { request: { url: '{{baseUrl}}/pets', method: 'GET', body: { type: 'json', content } } })];
      };

      [{}, { syncExamples: true }].forEach((syncOptions) => {
        expect(syncExamples(withBody('{\n  "id": 1\n}'), withBody('{"id":1}'), syncOptions).ops).to.be.empty;

        const { ops, synced } = syncExamples(withBody('{"id": 1, "name": "x"}'), withBody('{"id":1}'), syncOptions);

        expect(ops).to.have.length(1);
        expect(JSON.parse(synced.items[0].examples[0].request.body.content)).to.eql({ id: 1, name: 'x' });
      });
    });

    it('keeps surplus stored examples of a code the spec still has', function () {
      const { synced } = syncExamples([example('OK', 200)], [example('a', 200), example('b', 200)]);

      expect(synced.items[0].examples.map((entry) => { return entry.name; })).to.eql(['OK', 'b']);
    });

    it('keeps stored response values and body type, takes the status and schema from the spec', function () {
      const { synced } = syncExamples([example('OK', 200, {
          response: {
            statusCode: 200, statusText: 'OK', headers: [{ key: 'X-R', value: '<r>' }],
            body: { type: 'json', content: '{"id":"<long>","name":"<string>"}', $type: '{"type":"object"}' }
          }
        })], [example('mine', 200, {
          response: {
            statusCode: 200, statusText: 'Fine', headers: [{ key: 'x-r', value: 'r1' }],
            body: { type: 'text', content: '{"id":1,"old":true}' }
          }
        })]),
        response = synced.items[0].examples[0].response;

      expect(response.statusText).to.equal('OK');
      expect(response.headers).to.eql([{ key: 'X-R', value: 'r1' }]);
      expect(response.body).to.eql({
        type: 'text', content: '{\n  "id": 1,\n  "name": "<string>"\n}', $type: '{"type":"object"}'
      });
    });
  });

  describe('structure', function () {
    it('creates new folders and requests at the end of their level, parents before children', function () {
      const stored = withIds(collection([folder('pets', [request('List', 'GET', '{{baseUrl}}/pets')])])),
        latest = collection([
          folder('pets', [request('List', 'GET', '{{baseUrl}}/pets'), request('Create', 'POST', '{{baseUrl}}/pets')]),
          folder('owners', [request('Owners', 'GET', '{{baseUrl}}/owners', { examples: [example('OK', 200)] })])
        ]),
        { ops, synced } = syncAndApply(latest, stored);

      expect(ops.map((op) => { return `${op.op}:${op.data && op.data.name}`; })).to.eql([
        'create:Create', 'create:owners', 'create:Owners', 'create:OK'
      ]);
      expect(ops[0].position).to.eql({
        parent: { id: synced.items[0].id, $kind: 'collection' }, previousSibling: synced.items[0].items[0].id
      });
      expect(synced.items.map((item) => { return item.name; })).to.eql(['pets', 'owners']);
    });

    it('lets a later spec request of a level match one created earlier in the sync (as v2 does)', function () {
      const latest = collection([
          request('A', 'GET', '{{baseUrl}}/pets/:id'), request('B', 'GET', '{{baseUrl}}/pets/:name')
        ]),
        { synced } = syncAndApply(latest, withIds(collection([])));

      expect(synced.items.map((item) => { return item.name; })).to.eql(['B']);
    });

    it('keeps orphans by default and deletes them with deleteOrphanedRequests', function () {
      const stored = withIds(collection([
          folder('old', [request('Old', 'GET', '{{baseUrl}}/old')]),
          request('Gone', 'DELETE', '{{baseUrl}}/gone'),
          request('Kept', 'GET', '{{baseUrl}}/kept')
        ])),
        latest = collection([request('Kept', 'GET', '{{baseUrl}}/kept')]);

      expect(sync(latest, stored).ops).to.be.empty;

      const { ops, synced } = syncAndApply(latest, stored, { deleteOrphanedRequests: true });

      expect(ops).to.eql([{
        op: 'delete',
        payload: [{ id: stored.items[0].id, $kind: 'collection' }, { id: stored.items[1].id, $kind: 'http-request' }]
      }]);
      expect(synced.items.map((item) => { return item.name; })).to.eql(['Kept']);
    });

    it('never deletes items it does not sync, nor the folders holding them', function () {
      const stored = withIds(collection([
          folder('mixed', [
            { $kind: 'grpc-request', name: 'Rpc' },
            request('Http', 'GET', '{{baseUrl}}/http'),
            folder('inner', [request('Inner', 'GET', '{{baseUrl}}/inner')])
          ]),
          { $kind: 'graphql-request', name: 'Gql' }
        ])),
        { synced } = syncAndApply(collection([]), stored, { deleteOrphanedRequests: true });

      expect(synced.items.map((item) => { return item.name; })).to.eql(['mixed', 'Gql']);
      expect(synced.items[0].items.map((item) => { return item.name; })).to.eql(['Rpc']);
    });

    it('batches deletes and puts them after every create and update, so any 400-op split applies in order',
      function () {
        const storedRequests = [],
          latestRequests = [];

        for (let index = 0; index < 450; index++) {
          storedRequests.push(request(`Old ${index}`, 'GET', `{{baseUrl}}/old/${index}`));
          latestRequests.push(request(`New ${index}`, 'GET', `{{baseUrl}}/new/${index}`, {
            examples: [example('OK', 200)]
          }));
        }

        const stored = withIds(collection(storedRequests)),
          latest = collection(latestRequests),
          { ops, rootPatch } = sync(latest, stored, { deleteOrphanedRequests: true }, { maxDeleteTargets: 400 }),
          deletes = ops.filter((op) => { return op.op === 'delete'; });

        expect(deletes.map((op) => { return op.payload.length; })).to.eql([400, 50]);
        expect(ops.slice(-2)).to.eql(deletes);

        let current = stored;

        for (let start = 0; start < ops.length; start += 400) {
          current = applyOps(current, ops.slice(start, start + 400), start === 0 ? rootPatch : []);
        }

        expect(current.items.map((item) => { return item.name; })).to.eql(latestRequests.map((item) => {
          return item.name;
        }));
      });
  });

  describe('collection variables', function () {
    const variables = (values) => {
      return Object.entries(values).map(([key, value]) => { return { key, value }; });
    };

    it('syncs server variables only, keeping the others and those the user added', function () {
      const stored = withIds(collection([], { variables: variables({ baseUrl: 'old', version: 'v1', mine: 'x' }) })),
        latest = collection([], { variables: variables({ baseUrl: 'new', version: 'v2', region: 'eu' }) });

      expect(syncAndApply(latest, stored).synced.variables)
        .to.eql(variables({ baseUrl: 'new', version: 'v1', mine: 'x' }));
    });

    it('syncs every spec variable with syncAllCollectionVariables, never deleting any', function () {
      const stored = withIds(collection([], { variables: variables({ baseUrl: 'old', version: 'v1', mine: 'x' }) })),
        latest = collection([], { variables: variables({ baseUrl: 'new', version: 'v2', region: 'eu' }) }),
        { synced } = syncAndApply(latest, stored, {}, { syncAllCollectionVariables: true });

      expect(synced.variables).to.eql(variables({ baseUrl: 'new', version: 'v2', mine: 'x', region: 'eu' }));
    });

    // Syncs twice: the second sync must write nothing
    const syncServers = (latest, stored, syncOptions, options) => {
        const input = withIds(stored),
          { synced } = syncAndApply(latest, input, syncOptions, options),
          resync = sync(latest, synced, syncOptions, options);

        expect(resync.ops, 'item ops on re-sync').to.be.empty;
        expect(resync.rootPatch, 'root patch on re-sync').to.be.empty;

        return synced;
      },
      get = (name, url, fields) => { return request(name, 'GET', url, fields); };

    it('adds, updates and drops baseUrl* variables', function () {
      const synced = syncServers(
        collection([], { variables: variables({ baseUrl: 'https://api', baseUrl1: 'https://staging' }) }),
        collection([], { variables: variables({ baseUrl: 'https://old', baseUrl2: 'https://gone', keepMe: 'mine' }) })
      );

      expect(synced.variables)
        .to.eql(variables({ baseUrl: 'https://api', keepMe: 'mine', baseUrl1: 'https://staging' }));
    });

    it('adds the variable of a new path server along with the request URL that uses it', function () {
      const synced = syncServers(
        collection([get('A', '{{baseUrl1}}/a')], { variables: variables({ baseUrl: 'https://x', baseUrl1: 'https://y' }) }),
        collection([get('A', '{{baseUrl}}/a')], { variables: variables({ baseUrl: 'https://x' }) })
      );

      expect(synced.items[0].url).to.equal('{{baseUrl1}}/a');
      expect(synced.variables).to.eql(variables({ baseUrl: 'https://x', baseUrl1: 'https://y' }));
    });

    it('adds missing variables referenced by baseUrl* without overwriting stored ones', function () {
      const synced = syncServers(
        collection([], { variables: variables({
          baseUrl: 'https://{{region}}.x', region: 'us', baseUrl1: 'https://y/{{version}}', version: 'v2', other: 'o'
        }) }),
        collection([], { variables: variables({ baseUrl: 'https://{{region}}.x', region: 'eu' }) })
      );

      expect(synced.variables).to.eql(variables({
        baseUrl: 'https://{{region}}.x', region: 'eu', baseUrl1: 'https://y/{{version}}', version: 'v2'
      }));
    });

    it('keeps a removed baseUrl* variable while an orphan still uses it, and drops it with the orphan', function () {
      const latest = collection([get('pets', '{{baseUrl}}/pets')], { variables: variables({ baseUrl: 'https://x' }) }),
        stored = () => {
          return collection([
            get('pets', '{{baseUrl}}/pets'),
            get('legacy', '{{baseUrl1}}/legacy')
          ], { variables: variables({ baseUrl: 'https://x', baseUrl1: 'https://legacy', baseUrl2: 'https://unused' }) });
        };

      expect(syncServers(latest, stored()).variables)
        .to.eql(variables({ baseUrl: 'https://x', baseUrl1: 'https://legacy' }));
      expect(syncServers(latest, stored(), { deleteOrphanedRequests: true }).variables)
        .to.eql(variables({ baseUrl: 'https://x' }));
    });

    it('moves orphans and preserved examples along when baseUrl* keys shift', function () {
      const ok = (url) => { return example('ok', 200, { request: { url, method: 'GET' } }); },
        synced = syncServers(
          collection([get('pets', '{{baseUrl2}}/pets', {
            examples: [ok('{{baseUrl2}}/pets'), ok('{{baseUrl2}}/pets')]
          })], { variables: variables({ baseUrl: 'https://x', baseUrl1: 'https://eu', baseUrl2: 'https://pets' }) }),
          collection([
            get('pets', '{{baseUrl1}}/pets', {
              examples: [ok('{{baseUrl1}}/pets'), ok('{{baseUrl1}}/pets?saved={{baseUrl1}}')]
            }),
            folder('old', [get('legacy', 'https://{{baseUrl2}}:80/{{baseUrl2}}')])
          ], { variables: variables({ baseUrl: 'https://x', baseUrl1: 'https://pets', baseUrl2: 'https://legacy' }) }),
          { syncExamples: true }
        );

      expect(synced.items[0].url).to.equal('{{baseUrl2}}/pets');
      // Only the host's references are server references
      expect(synced.items[0].examples.map((entry) => { return entry.request.url; }))
        .to.eql(['{{baseUrl2}}/pets', '{{baseUrl2}}/pets?saved={{baseUrl1}}']);
      expect(synced.items[1].items[0].url).to.equal('https://{{baseUrl3}}:80/{{baseUrl2}}');
      expect(synced.variables).to.eql(variables({
        baseUrl: 'https://x', baseUrl2: 'https://pets', baseUrl3: 'https://legacy', baseUrl1: 'https://eu'
      }));
    });

    it('keeps the stored baseUrl* variables when the spec has none', function () {
      const stored = variables({ baseUrl: 'https://x', baseUrl1: 'https://y' });

      expect(syncServers(collection([]), collection([], { variables: stored })).variables).to.eql(stored);
    });

    it('settles when servers share a URL', function () {
      const same = variables({ baseUrl: 'https://x', baseUrl1: 'https://x', mine: '1' }),
        items = () => { return [get('A', '{{baseUrl}}/a'), get('B', '{{baseUrl1}}/b')]; };

      expect(syncServers(collection(items(), { variables: same.slice(0, 2) }), collection(items(), { variables: same }))
        .variables).to.eql(same);

      // The spec only has one of the two: the other's requests move to it
      const synced = syncServers(
        collection([get('A', '{{baseUrl}}/a')], { variables: same.slice(0, 1) }), collection(items(), { variables: same })
      );

      expect(synced.items[1].url).to.equal('{{baseUrl}}/b');
      expect(synced.variables).to.eql(variables({ baseUrl: 'https://x', mine: '1' }));
    });

    it('keeps a baseUrl* variable used by an item it does not sync', function () {
      const synced = syncServers(
        collection([], { variables: variables({ baseUrl: 'https://x' }) }),
        collection([{ $kind: 'graphql-request', name: 'Gql', url: '{{baseUrl1}}/graphql' }], {
          variables: variables({ baseUrl: 'https://x', baseUrl1: 'https://gql' })
        })
      );

      expect(synced.variables).to.eql(variables({ baseUrl: 'https://x', baseUrl1: 'https://gql' }));
    });

    it('never drops or renames baseUrl* variables with syncAllCollectionVariables', function () {
      const synced = syncServers(
        collection([], { variables: variables({ baseUrl: 'https://y' }) }),
        collection([], { variables: variables({ baseUrl: 'https://x', baseUrl1: 'https://y' }) }),
        {},
        { syncAllCollectionVariables: true }
      );

      expect(synced.variables).to.eql(variables({ baseUrl: 'https://y', baseUrl1: 'https://y' }));
    });
  });
});
