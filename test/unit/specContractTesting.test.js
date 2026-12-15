const expect = require('chai').expect,
  fs = require('fs'),
  path = require('path'),
  yaml = require('js-yaml'),
  _ = require('lodash'),
  Converter = require('../../dist/index.js'),
  scripts = require('../../libV2/SpecContractTesting/scripts'),

  FIXTURE_DIR = path.join(__dirname, '../data/specContractTesting'),
  fixture = (name) => { return yaml.load(fs.readFileSync(path.join(FIXTURE_DIR, `${name}.yaml`), 'utf8')); },
  PETSTORE = fixture('petstore'),
  NESTED = fixture('nested'),
  PATTERNS = fixture('patterns'),
  SWAGGER2 = fixture('swagger2'),
  FIXTURES = fs.readdirSync(FIXTURE_DIR).filter((file) => { return file.endsWith('.yaml'); }).sort()
    .map((file) => { return [file, fixture(path.basename(file, '.yaml'))]; }),

  idParam = (name) => { return { name, in: 'path', required: true, schema: { type: 'string' } }; },

  // What a caller such as postman-cli does: convert, then rearrange for contract testing.
  generate = (spec, options = {}) => {
    return new Promise((resolve, reject) => {
      Converter.convertV2WithTypes({ type: 'json', data: _.cloneDeep(spec) },
        { generateContractTests: true, parametersResolution: 'Example' }, (err, conversion) => {
          return err ? reject(err) : resolve(Converter.buildContractTestCollection(conversion, options));
        });
    });
  },

  requests = (result) => { return result.output[0].data.item; },
  request = (result, name) => { return _.find(requests(result), { name }); },
  exec = (item, listen) => { return _.get(_.find(item.event, { listen }), 'script.exec', []).join('\n'); },
  link = (result, variable) => { return _.find(result.summary.links, { variable }); },
  inputNames = (result) => { return _.map(result.summary.inputs, 'variable'); },
  labels = (result) => { return _.map(requests(result), (item) => { return item.name.replace(/^\d+\. /, ''); }); },
  created = (properties) => {
    return { 201: { description: 'ok', content: { 'application/json': {
      schema: { type: 'object', properties: _.mapValues(properties, () => { return { type: 'string' }; }) } } } } };
  },

  // Seeded shuffle of path order and of the methods inside each path.
  shuffled = (spec, seed) => {
    let s = seed;
    const next = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s; },
      shuffle = (list) => { return _.sortBy(list, () => { return next(); }); };

    return Object.assign({}, spec, { paths: _.fromPairs(shuffle(_.keys(spec.paths)).map((p) => {
      return [p, _.fromPairs(shuffle(_.toPairs(spec.paths[p])))];
    })) });
  };

describe('buildContractTestCollection', function () {
  it('links each id to the request that creates it', async function () {
    const result = await generate(PETSTORE);

    expect(link(result, 'ownerId').producer).to.eql({ operation: 'POST /owners', value: '$response.body#/id' });
    expect(link(result, 'ownerId').consumers).to.eql([
      { operation: 'GET /owners/{ownerId}', param: { in: 'path', name: 'ownerId' } },
      { operation: 'POST /pets', param: { in: 'body', path: '/ownerId' } }
    ]);
    expect(link(result, 'petId').producer.operation).to.equal('POST /pets');
    expect(_.pick(result.summary, ['inputs', 'errors', 'excluded'])).to.eql({ inputs: [], errors: [], excluded: [] });
  });

  it('orders requests, then a children-first teardown', async function () {
    const result = await generate(PETSTORE);

    expect(_.map(requests(result), 'name')).to.eql([
      '1. POST /owners', '2. GET /owners/{ownerId}',
      '3. POST /pets', '4. GET /pets', '5. GET /pets/{petId}', '6. PUT /pets/{petId}',
      '7. DELETE /pets/{petId}', '8. GET /pets/{petId} (expect 404)'
    ]);
  });

  it('wires saved values into later requests and guards against missing ones', async function () {
    const result = await generate(PETSTORE),
      createPet = request(result, '3. POST /pets'),
      getPet = request(result, '5. GET /pets/{petId}'),
      gone = request(result, '8. GET /pets/{petId} (expect 404)');

    expect(JSON.parse(createPet.request.body.raw).ownerId).to.equal('{{ownerId}}');
    // The marker block replaces the converter's own header, so it isn't repeated.
    expect(exec(createPet, 'test')).to.include('saveFromResponse("petId", "id");')
      .and.include('Contract | Status code is declared').and.include('Request | Succeeds (2xx)');
    expect(exec(createPet, 'test')).to.not.include('@postman-contract-test');
    expect(_.find(getPet.request.url.variable, { key: 'petId' }).value).to.equal('{{petId}}');
    expect(exec(getPet, 'prerequest')).to.include('{"petId":"the request that saves it did not succeed"}')
      .and.include('pm.execution.skipRequest()');
    expect(_.find(gone.request.url.variable, { key: 'petId' }).value).to.equal('{{deleted_petId}}');
    expect(exec(gone, 'test')).to.include('.to.equal(404)').and.not.include('Succeeds (2xx)');
    // The converter's credential checks come with the request, on the spec's bearer token.
    expect(exec(getPet, 'test')).to.include('checkCredentials("Request | Should reject without credentials", ' +
      '"remove", [{"in":"header","name":"Authorization"}]);');
  });

  it('never fills a value from a request that needs it, directly or through the values it needs', async function () {
    const result = await generate(PETSTORE);

    // GET /pets/{petId} and PUT /pets/{petId} return `ownerId` too, but need `petId`, which needs `ownerId`.
    expect(link(result, 'ownerId').producer.operation).to.equal('POST /owners');
  });

  it('unwraps { meta, data } envelopes and names a bare {id} after its resource', async function () {
    const result = await generate(NESTED);

    expect(link(result, 'specificationId').producer).to.eql({ operation: 'POST /specifications',
      value: '$response.body#/data/id' });
    expect(link(result, 'specificationId').consumers).to.deep.include({ operation: 'GET /specifications/{id}',
      param: { in: 'path', name: 'id' } });
    expect(link(result, 'fileId').producer.operation).to.equal('POST /specifications/{id}/files');
    expect(_.map(requests(result), 'name').slice(-4)).to.eql([
      '8. DELETE /specifications/{id}/files/{fileId}', '9. GET /specifications/{id}/files/{fileId} (expect 404)',
      '10. DELETE /specifications/{id}', '11. GET /specifications/{id} (expect 404)'
    ]);
  });

  it('lists a value no response returns as an input, guarded with how to set it', async function () {
    const result = await generate(NESTED),
      task = request(result, '7. GET /tasks/{taskId}');

    // `/specs/{id}` is a `spec`, which nothing creates; no response returns a `taskId`.
    expect(result.summary.inputs).to.eql([
      { variable: 'specId', consumers: [{ operation: 'POST /specs/{id}/files', param: { in: 'path', name: 'id' } }] },
      { variable: 'taskId', consumers: [{ operation: 'GET /tasks/{taskId}', param: { in: 'path', name: 'taskId' } }] }
    ]);
    // Not a collection variable: the caller supplies it, e.g. from the environment.
    expect(_.map(result.output[0].data.variable, 'key')).to.not.include.members(['specId', 'taskId']);
    expect(_.find(task.request.url.variable, { key: 'taskId' }).value).to.equal('{{taskId}}');
    expect(exec(task, 'prerequest'))
      .to.include('{"taskId":"no request returns it: set it in the environment"}');
    expect(result.summary.errors).to.be.empty;
  });

  it('links by the same name before the create id, and only identifier-like names', async function () {
    const result = await generate({ openapi: '3.0.0', info: { title: 'Names', version: '1' }, paths: {
      '/imports': { post: { responses: created({ id: 'string', taskId: 'string', type: 'string' }) } },
      '/tasks': { post: { responses: created({ id: 'string' }) } },
      '/tasks/{taskId}': { get: { parameters: [idParam('taskId'),
        { name: 'type', in: 'query', required: true, schema: { type: 'string' }, example: 'import' }],
      responses: { 200: { description: 'ok' } } } }
    } });

    expect(link(result, 'taskId').producer).to.eql({ operation: 'POST /imports', value: '$response.body#/taskId' });
    // `type` is not an identifier: it keeps the spec's example instead of POST /imports' `type`.
    expect(_.map(result.summary.links, 'variable')).to.eql(['taskId']);
    expect(_.find(request(result, '3. GET /tasks/{taskId}').request.url.query, { key: 'type' }).value)
      .to.equal('import');
  });

  it('lists each required query, header and body key a request sends, for every method but DELETE',
    async function () {
      const json = (schema, example) => { return { content: { 'application/json': { schema, example } } }; },
        str = { type: 'string' },
        result = await generate({ openapi: '3.0.0', info: { title: 'Keys', version: '1' }, paths: {
          '/things': {
            post: { responses: created({ id: 'string' }), parameters: [
              { name: 'containerId', in: 'query', required: true, schema: str, example: 'ws-1' },
              { name: 'limit', in: 'query', schema: { type: 'integer' }, example: 5 },
              { name: 'x-socket-id', in: 'header', required: true, schema: str, example: 's-1' },
              { name: 'X-Api-Key', in: 'header', required: true, schema: str, example: 'k' }],
            requestBody: json({ type: 'object', required: ['name', 'missing', 'ownerId'], properties: { name: str,
              missing: str, ownerId: { type: 'integer' }, count: { type: 'integer' },
              owner: { type: 'object', required: ['accountId'], properties: { accountId: str } },
              vet: { type: 'object', required: ['vetId'], properties: { vetId: str } },
              tags: { type: 'array', items: { type: 'object', required: ['label'], properties: { label: str } } } } },
            { name: 'Rex', ownerId: 1, count: 2, owner: { accountId: 'a-1' }, tags: [{ label: 'x' }] }) }
          },
          '/owners': { post: { responses: { 201: { description: 'ok', content: { 'application/json': {
            schema: { type: 'object', properties: { id: { type: 'integer' } } } } } } } } },
          '/things/{thingId}': {
            get: { parameters: [idParam('thingId')], responses: { 200: { description: 'ok' } } },
            delete: { parameters: [idParam('thingId'),
              { name: 'reason', in: 'query', required: true, schema: str, example: 'test' }],
            responses: { 204: { description: 'ok' } } }
          }
        } }, { headers: [{ name: 'X-Api-Key', value: 'secret' }] }),
        byLabel = (label) => { return requests(result)[labels(result).indexOf(label)]; },
        // Each check is a `checkMissingKey("<test name>", <key>);` line.
        keysOf = (label) => {
          return (exec(byLabel(label), 'test').match(/^ {4}checkMissingKey\(.*\);$/gm) || []).map((line) => {
            return JSON.parse(`[${line.trim().slice('checkMissingKey('.length, -2)}]`);
          });
        };

      // Path parameters can't be left out; the caller's -H header and a DELETE's query get no check; neither do a
      // field the example doesn't send (`missing`), an object it doesn't have (`vet`), or keys inside arrays. A
      // linked integer, sent as an unquoted placeholder, still counts.
      expect(keysOf('POST /things')).to.eql([
        ['Request | Should reject without query param - containerId', { in: 'query', name: 'containerId' }],
        ['Request | Should reject without header param - x-socket-id', { in: 'header', name: 'x-socket-id' }],
        ['Request | Should reject without body param - name', { in: 'body', path: ['name'] }],
        ['Request | Should reject without body param - ownerId', { in: 'body', path: ['ownerId'] }],
        ['Request | Should reject without body param - owner.accountId', { in: 'body', path: ['owner', 'accountId'] }]
      ]);
      // Links after an unquoted placeholder still find their place in the body.
      expect(byLabel('POST /things').request.body.raw).to.include('"ownerId": {{ownerId}}')
        .and.include('"accountId": "{{accountId}}"');
      expect(result.summary.errors).to.eql([]);
      expect(keysOf('DELETE /things/{thingId}')).to.eql([]);
      expect(keysOf('GET /things/{thingId}')).to.eql([]);
      expect(labels(result).filter((label) => { return (/ without (query|header|body) /).test(label); })).to.eql([]);
    });

  it('fills an id field at any depth of a body, in every array item, where the example has it', async function () {
    const json = (schema, example) => { return { content: { 'application/json': { schema, example } } }; },
      object = (properties) => { return { type: 'object', properties }; },
      str = { type: 'string' },
      result = await generate({ openapi: '3.0.0', info: { title: 'Nested', version: '1' }, paths: {
        '/owners': { post: { responses: created({ id: 'string' }) } },
        '/links': { put: { responses: { 200: { description: 'ok' } }, requestBody: json(
          { type: 'array', items: object({ ownerId: str, id: str }) },
          [{ ownerId: 'a', id: 'x' }, { ownerId: 'b' }]) } },
        '/pets': { post: { responses: created({}), requestBody: json(
          object({ name: str, owner: object({ ownerId: str }), vet: object({ ownerId: str }) }),
          { name: 'Rex', owner: { ownerId: 'a' } }) } }
      } }),
      body = (name) => { return JSON.parse(request(result, name).request.body.raw); };

    // The example has no `vet`, so its `ownerId` isn't sent, and isn't a value the request needs.
    expect(link(result, 'ownerId').consumers).to.eql([
      { operation: 'POST /pets', param: { in: 'body', path: '/owner/ownerId' } },
      { operation: 'PUT /links', param: { in: 'body', path: '/*/ownerId' } }
    ]);
    // Every item gets the value; a nested bare `id` says nothing about what it identifies, so it stays.
    expect(body('2. PUT /links')).to.eql([{ ownerId: '{{ownerId}}', id: 'x' }, { ownerId: '{{ownerId}}' }]);
    expect(body('3. POST /pets')).to.eql({ name: 'Rex', owner: { ownerId: '{{ownerId}}' } });
    expect(result.summary.errors).to.be.empty;
  });

  it('reports a linked value a request body has no place for, and leaves the request out', async function () {
    const body = (type) => {
        return { content: { [type]: { schema: { type: 'object', properties: { ownerId: { type: 'string' } } } } } };
      },
      result = await generate({ openapi: '3.0.0', info: { title: 'Bodies', version: '1' }, paths: {
        '/owners': { post: { responses: created({ id: 'string' }) } },
        '/pets': { post: { requestBody: body('application/x-www-form-urlencoded'), responses: created({}) } },
        '/toys': { post: { requestBody: body('application/xml'), responses: created({}) } }
      } });

    expect(_.find(request(result, '2. POST /pets').request.body.urlencoded, { key: 'ownerId' }).value)
      .to.equal('{{ownerId}}');
    expect(labels(result)).to.not.include('POST /toys');
    expect(result.summary.errors).to.eql(['POST /toys has no place for {{ownerId}} in its request body']);
  });

  it('saves a value from any 2xx when the spec declares several success codes', async function () {
    const result = await generate(NESTED),
      script = exec(request(result, '3. POST /specifications/{id}/files'), 'test');

    expect(script).to.include('  if (pm.response.code >= 200 && pm.response.code < 300) {\n    saveFromResponse(');
  });

  it('does not send optional parameters unless a link fills them', async function () {
    const result = await generate(NESTED),
      query = (name, key) => { return _.find(request(result, name).request.url.query, { key }); };

    expect(query('2. GET /specifications/{id}', 'limit')).to.include({ value: 'pageLimit', disabled: true });
    expect(query('6. GET /tasks', 'entityId')).to.include({ disabled: true });
    expect(query('6. GET /tasks', 'type')).to.include({ value: 'collection-generation' });
  });

  it('normalises plurals, id field names, wrappers, 3.1 types, actions and composite keys', async function () {
    const result = await generate(PATTERNS),
      verify = request(result, '4. POST /people/{personId}:verify');

    // `people` -> person, `uuid` typed [string, null], `result.address_id`.
    expect(link(result, 'personId').producer).to.eql({ operation: 'POST /people', value: '$response.body#/uuid' });
    expect(link(result, 'addressId').producer.value).to.equal('$response.body#/result/address_id');

    // `/archive` and `:verify` are actions on a person, not creates of their own resources.
    // They run inside the person flow, right after its read and before the child addresses.
    expect(_.map(requests(result), 'name').slice(2, 6)).to.eql([
      '3. GET /people/{personId}', '4. POST /people/{personId}:verify',
      '5. POST /people/{personId}/archive', '6. POST /people/{personId}/addresses'
    ]);
    expect(verify.request.url.path).to.eql(['people', '{{personId}}:verify']);

    // Nothing creates an order (only a list returns them), and `/repos/{owner}/{repo}` is a composite key.
    expect(inputNames(result)).to.eql(['orderId', 'owner', 'repo']);
    expect(_.map(result.summary.links, 'producer.operation')).to.not.include('GET /stats');
  });

  it('reads allOf-composed schemas, untyped path parameters and readOnly ids', async function () {
    const str = { type: 'string' },
      object = (properties) => { return { type: 'object', properties }; },
      result = await generate({ openapi: '3.0.0', info: { title: 'Shapes', version: '1' }, paths: {
        '/owners': { post: { responses: { 201: { description: 'ok', content: { 'application/json': {
          schema: { allOf: [object({ id: { type: 'string', readOnly: true } }), object({ name: str })] } } } } } } },
        '/pets': { post: { requestBody: { content: { 'application/json': {
          schema: { allOf: [object({ ownerId: str }), object({ name: str })] },
          example: { ownerId: 'o', name: 'R' } } } }, responses: created({ id: 'string' }) } },
        '/pets/{petId}': { get: { parameters: [{ name: 'petId', in: 'path', required: true, schema: {} }],
          responses: { 200: { description: 'ok' } } } },
        '/kinds/{kind}': { get: { parameters: [{ name: 'kind', in: 'path', required: true, schema: { enum: ['a'] } }],
          responses: { 200: { description: 'ok' } } } }
      } });

    expect(link(result, 'ownerId').producer).to.eql({ operation: 'POST /owners', value: '$response.body#/id' });
    expect(link(result, 'ownerId').consumers).to.eql([{ operation: 'POST /pets',
      param: { in: 'body', path: '/ownerId' } }]);
    expect(link(result, 'petId').consumers).to.eql([{ operation: 'GET /pets/{petId}',
      param: { in: 'path', name: 'petId' } }]);
    expect(inputNames(result)).to.eql(['kind']);
  });

  it('counts a name as an identifier only when an identifier word ends it', async function () {
    const flag = { type: 'boolean' },
      result = await generate({ openapi: '3.0.0', info: { title: 'Words', version: '1' }, paths: {
        '/invoices': { post: { parameters: [{ name: 'valid', in: 'query', required: true, schema: flag, example: true },
          { name: 'X-Api-Key', in: 'header', required: true, schema: { type: 'string' }, example: 'k' }],
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { paid: flag,
          owner_id: { type: 'string' }, accountID: { type: 'string' }, bankAccountUUID: { type: 'string' } } },
        example: { paid: true, owner_id: 'o', accountID: 'a', bankAccountUUID: 'b' } } } },
        responses: { 201: { description: 'ok' } } } }
      } });

    expect(inputNames(result)).to.eql(['accountID', 'bankAccountUUID', 'owner_id', 'xApiKey']);
  });

  it('links a body id at any depth the body sends', async function () {
    const nested = (depth) => {
        return depth ? { type: 'object', properties: { n: nested(depth - 1) } } :
          { type: 'object', properties: { ownerId: { type: 'string' } } };
      },
      example = (depth) => { return depth ? { n: example(depth - 1) } : { ownerId: 'o' }; },
      result = await generate({ openapi: '3.0.0', info: { title: 'Deep', version: '1' }, paths: {
        '/owners': { post: { responses: created({ id: 'string' }) } },
        '/deep': { post: { requestBody: { content: { 'application/json': { schema: nested(6), example: example(6) } } },
          responses: created({}) } }
      } });

    expect(link(result, 'ownerId').consumers).to.eql([{ operation: 'POST /deep',
      param: { in: 'body', path: '/n/n/n/n/n/n/ownerId' } }]);
  });

  it('quotes a placeholder for an OAS 3.1 nullable string, and matches query parameter names exactly',
    async function () {
      const result = await generate({ openapi: '3.1.0', info: { title: 'Types', version: '1' }, paths: {
        '/owners': { post: { responses: created({ id: 'string' }) } },
        '/pets': { post: { parameters: [{ name: 'Mode', in: 'query', required: true, schema: { type: 'string' },
          example: 'A' }, { name: 'mode', in: 'query', schema: { type: 'string' }, example: 'b' }],
        requestBody: { content: { 'application/json': { schema: { type: 'object',
          properties: { ownerId: { type: ['string', 'null'] } } }, example: { ownerId: 'o' } } } },
        responses: created({}) } }
      } });

      expect(JSON.parse(request(result, '2. POST /pets').request.body.raw)).to.eql({ ownerId: '{{ownerId}}' });
      expect(_.map(request(result, '2. POST /pets').request.url.query, (q) => { return [q.key, Boolean(q.disabled)]; }))
        .to.eql([['Mode', false], ['mode', true]]);
    });

  it('drops the example kept for an inline path parameter, which the environment overrides by name', async function () {
    const sdk = require('postman-collection'),
      result = await generate({ openapi: '3.0.0', info: { title: 'Inline', version: '1' }, paths: {
        '/people': { post: { responses: created({ id: 'string' }) } },
        '/people/{id}:verify': { post: { parameters: [idParam('id')], responses: { 200: { description: 'ok' } } } }
      } }),
      verify = request(result, '2. POST /people/{id}:verify'),
      sent = new sdk.Request(verify.request);

    // The example would count as a value saved, and be sent if the create failed.
    expect(_.map(result.output[0].data.variable, 'key')).to.eql(['baseUrl']);
    // eslint-disable-next-line no-new-func
    new Function('pm', 'console', exec(verify, 'prerequest'))({ request: sent, environment: { get: (name) => {
      return { id: 'p-1' }[name];
    } }, variables: { get: _.noop }, info: { requestName: 'r' }, execution: { skipRequest: () => {
      throw new Error('skipped');
    } }, test: _.noop }, { warn: _.noop });
    expect(sent.url.path).to.eql(['people', 'p-1:verify']);
  });

  it('keeps a request with several parameters in a segment, or a custom method in any case', async function () {
    const result = await generate({ openapi: '3.2.0', info: { title: 'Keys', version: '1' }, paths: {
      '/files/{file}.{format}': { get: { parameters: [idParam('file'), idParam('format')],
        responses: { 200: { description: 'ok' } } } },
      '/cache': { additionalOperations: { Purge: { responses: { 200: { description: 'ok' } } } } }
    } });

    expect(labels(result)).to.eql(['Purge /cache', 'GET /files/{file}.{format}']);
    expect(request(result, '2. GET /files/{file}.{format}').request.url.path).to.eql(['files', '{{file}}.{{format}}']);
  });

  it('names -ie plurals, counts an id beside a wrapper-named field, and quotes a dotted save path', async function () {
    const str = { type: 'string' },
      object = (properties) => { return { type: 'object', properties }; },
      ok = (schema) => { return { 201: { description: 'ok', content: { 'application/json': { schema } } } }; },
      result = await generate({ openapi: '3.0.0', info: { title: 'Names', version: '1' }, paths: {
        '/movies': { post: { responses: created({ id: 'string' }) } },
        '/movies/{id}': { get: { parameters: [idParam('id')], responses: { 200: { description: 'ok' } } } },
        '/docs': { post: { responses: ok(object({ id: str,
          content: object({ blocks: { type: 'array', items: str } }) })) } },
        '/docs/{docId}': { get: { parameters: [idParam('docId')], responses: { 200: { description: 'ok' } } } },
        '/tags': { post: { responses: ok(object({ data: object({ 'tag.id': str }) })) } },
        '/tags/{tagId}': { get: { parameters: [idParam('tagId')], responses: { 200: { description: 'ok' } } } }
      } });

    expect(link(result, 'movieId').producer.operation).to.equal('POST /movies');
    expect(link(result, 'docId').producer.value).to.equal('$response.body#/id');
    expect(exec(request(result, '5. POST /tags'), 'test'))
      .to.include('saveFromResponse("tagId", "data[\\"tag.id\\"]")');
  });

  it('tears down children first, deeper paths first, each item delete followed by the read at its path',
    async function () {
      const gone = { 204: { description: 'gone' } },
        ok = { 200: { description: 'ok' } },
        result = await generate({ openapi: '3.0.0', info: { title: 'Teardown', version: '1' }, paths: {
          '/users': { delete: { responses: gone } },
          '/users/{userId}': { get: { parameters: [idParam('userId')], responses: ok },
            delete: { parameters: [idParam('userId')], responses: gone } },
          '/users/{userId}/avatar': { get: { parameters: [idParam('userId')], responses: ok },
            delete: { parameters: [idParam('userId')], responses: gone } },
          '/users/{userId}/keys/{keyId}': { delete: { parameters: [idParam('userId'), idParam('keyId')],
            responses: gone } },
          '/shops/{shopId}/users/{userId}': { get: { parameters: [idParam('shopId'), idParam('userId')],
            responses: ok }, delete: { parameters: [idParam('shopId'), idParam('userId')], responses: gone } }
        } });

      // Nothing creates a user or a key: the key's path is under a user's, so it's deleted first all the same.
      expect(labels(result)).to.eql(['GET /shops/{shopId}/users/{userId}', 'GET /users/{userId}',
        'GET /users/{userId}/avatar', 'DELETE /users/{userId}/keys/{keyId}',
        'DELETE /shops/{shopId}/users/{userId}', 'GET /shops/{shopId}/users/{userId} (expect 404)',
        'DELETE /users/{userId}/avatar', 'DELETE /users/{userId}', 'GET /users/{userId} (expect 404)',
        'DELETE /users']);
    });

  it('handles Swagger 2.0 specs', async function () {
    const result = await generate(SWAGGER2);

    expect(link(result, 'storeId').producer).to.eql({ operation: 'POST /stores', value: '$response.body#/id' });
  });

  it('sends headers on every request and points the credential checks at the credential headers', async function () {
    const headers = [{ name: 'Authorization', value: 'Bearer {{token}}' }, { name: 'X-Tenant-Id', value: 't1' },
        { name: 'X-Api-Key' }],
      result = await generate(PETSTORE, { headers }),
      sent = (name) => {
        return _.map(request(result, name).request.header, (h) => { return `${h.key}: ${h.value}`; });
      };

    expect(result.output[0].data.auth).to.be.undefined;
    // The credential headers replace the spec's auth, so it needs no values.
    expect(result.summary.credentials).to.eql([]);
    expect(sent('5. GET /pets/{petId}'))
      .to.include.members(['Authorization: Bearer {{token}}', 'X-Tenant-Id: t1', 'X-Api-Key: {{xApiKey}}']);
    expect(exec(request(result, '5. GET /pets/{petId}'), 'test')).to.include('checkCredentials(' +
      '"Request | Should reject without credentials", "remove", ' +
      '[{"in":"header","name":"Authorization"},{"in":"header","name":"X-Api-Key"}]);');
  });

  it('keeps the spec\'s auth when only non-credential headers are given', async function () {
    const result = await generate(PETSTORE, { headers: [{ name: 'X-Tenant-Id', value: 't1' }] });

    expect(result.output[0].data.auth).to.include({ type: 'bearer' });
    expect(result.summary.credentials).to.eql([{ auth: 'bearer', in: 'header', name: 'Authorization',
      variables: ['bearerToken'], requests: 8 }]);
    expect(exec(request(result, '5. GET /pets/{petId}'), 'test')).to.include('"remove", ' +
      '[{"in":"header","name":"Authorization"}]);');
    expect(await generate(PETSTORE, { headers: [{ value: 'x' }] })).to.include({ result: false });
  });

  it('links a required identifier header unless the caller sends it', async function () {
    const spec = { openapi: '3.0.0', info: { title: 'Tenants', version: '1' }, paths: {
        '/pets': { get: { parameters: [{ name: 'X-Tenant-Id', in: 'header', required: true,
          schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } } }
      } },
      [plain, sent] = await Promise.all([generate(spec), generate(spec, { headers: [{ name: 'x-tenant-id' }] })]);

    expect(inputNames(plain)).to.eql(['xTenantId']);
    expect(_.find(request(plain, '1. GET /pets').request.header, { key: 'X-Tenant-Id' }).value)
      .to.equal('{{xTenantId}}');
    expect(sent.summary.inputs).to.eql([]);
  });

  it('leaves out excluded operations, given exactly or with *', async function () {
    const result = await generate(PETSTORE, { exclude: ['GET /pets', 'put /pets/*'] });

    expect(result.summary.excluded).to.eql(['GET /pets', 'PUT /pets/{petId}']);
    expect(labels(result)).to.not.include.members(['GET /pets', 'PUT /pets/{petId}']);
    expect(result.summary.errors).to.be.empty;
  });

  it('turns a value into an input when its producer is excluded', async function () {
    const result = await generate(PETSTORE, { exclude: ['POST /owners'] });

    expect(inputNames(result)).to.eql(['ownerId']);
    expect(JSON.parse(request(result, '2. POST /pets').request.body.raw).ownerId).to.equal('{{ownerId}}');
  });

  it('reports an exclude entry that matches no operation, and rejects one that is not a string', async function () {
    expect((await generate(PETSTORE, { exclude: ['DELETE /owners/{ownerId}'] })).summary.errors)
      .to.eql(['exclude "DELETE /owners/{ownerId}" matches no operation']);

    for (const exclude of [[''], [{ operation: 'GET /pets' }], 'GET /pets']) {
      expect(await generate(PETSTORE, { exclude })).to.eql({ result: false,
        reason: 'Each exclude entry is a string: "METHOD /path", where * matches anything' });
    }
  });

  it('asks for one value of a dependency cycle instead of guessing it', async function () {
    const create = (field) => {
        return { post: {
          requestBody: { content: { 'application/json': { schema: { type: 'object', required: [field],
            properties: { [field]: { type: 'string' } } } } } },
          responses: created({ id: 'string' })
        } };
      },
      result = await generate({ openapi: '3.0.0', info: { title: 'Cycle', version: '1' },
        paths: { '/authors': create('editorId'), '/editors': create('authorId') } });

    // Each create needs the other's id: `authorId` comes first alphabetically, so it is the one to set.
    expect(inputNames(result)).to.eql(['authorId']);
    expect(link(result, 'editorId').producer.operation).to.equal('POST /editors');
    expect(_.map(requests(result), 'name').slice(0, 2)).to.eql(['1. POST /editors', '2. POST /authors']);
    expect(result.summary.errors).to.be.empty;
  });

  it('reports a value whose producer cannot run before the request that needs it', async function () {
    const result = await generate({ openapi: '3.0.0', info: { title: 'Order', version: '1' }, paths: {
      '/jobs': { get: { parameters: [{ name: 'runId', in: 'query', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'ok' } } } },
      '/jobs/run': { post: { responses: created({ runId: 'string' }) } }
    } });

    // A list runs before the other requests of its resource, so GET /jobs can't wait for POST /jobs/run.
    expect(result.summary.errors).to.eql(['GET /jobs needs {{runId}} from POST /jobs/run, which cannot run before it']);
  });

  it('rejects input that is not a convertV2WithTypes result made with generateContractTests', function (done) {
    expect(Converter.buildContractTestCollection({ result: false, reason: 'Invalid format' }))
      .to.include({ result: false });
    expect(Converter.buildContractTestCollection(undefined)).to.include({ result: false });
    Converter.convertV2WithTypes({ type: 'json', data: _.cloneDeep(PETSTORE) }, {}, (err, conversion) => {
      expect(Converter.buildContractTestCollection(conversion)).to.eql({ result: false,
        reason: 'Expected a convertV2WithTypes result made with generateContractTests: true' });
      done(err);
    });
  });

  it('is part of the default export', function () {
    expect(Converter.default.buildContractTestCollection).to.equal(Converter.buildContractTestCollection);
  });

  it('keeps an operation\'s own server, spec example UUIDs and distinct paths that read alike', async function () {
    const uuid = '3fa85f64-5717-4562-b3fc-2c963f66afa6',
      ok = { 200: { description: 'ok' } },
      result = await generate({ openapi: '3.0.0', info: { title: 'Paths', version: '1' }, paths: {
        '/pets': { get: { responses: ok,
          servers: [{ url: 'https://api.example.com/{version}', variables: { version: { default: 'v3' } } }] } },
        '/foo-bar': { get: { responses: ok } },
        '/foo_bar': { get: { responses: ok } },
        '/things': { post: { responses: ok, requestBody: { content: { 'application/json': {
          schema: { type: 'object', properties: { ref: { type: 'string', example: uuid } } } } } } } }
      } }),
      things = requests(result)[labels(result).indexOf('POST /things')],
      pets = requests(result)[labels(result).indexOf('GET /pets')];

    expect(labels(result)).to.include.members(['GET /pets', 'GET /foo-bar', 'GET /foo_bar', 'POST /things']);
    expect(pets.request.url.host).to.eql(['{{baseUrl1}}']);
    expect(JSON.parse(things.request.body.raw).ref).to.equal(uuid);
  });

  it('skips a request whose value is missing, treating 0 as set, and fails a test for a missing input', function () {
    const sdk = require('postman-collection'),
      requestUsing = (name) => {
        return new sdk.Request({ method: 'GET', url: `https://api.example.com/pets/{{${name}}}` });
      },
      run = (guard, values, request) => {
        const outcome = { skipped: false, tests: [] };

        // eslint-disable-next-line no-new-func
        new Function('pm', 'console', guard.join('\n'))({ variables: { get: (name) => { return values[name]; } },
          request, info: { requestName: 'r' }, execution: { skipRequest: () => { outcome.skipped = true; } },
          test: (name) => { outcome.tests.push(name); } }, { warn: _.noop });

        return outcome;
      };

    expect([0, 'abc', undefined, null, ''].map((value) => {
      return run(scripts.guard({ petId: 'reason' }), { petId: value }, requestUsing('petId')).skipped;
    })).to.eql([false, false, true, true, true]);
    expect(run(scripts.guard({ petId: 'saved', tenantId: 'set it' }, ['tenantId']), {}, requestUsing('tenantId')))
      .to.eql({ skipped: true, tests: ['Request | tenantId is set'] });
    // An environment override replaced {{petId}}, so the request no longer needs it.
    expect(run(scripts.guard({ petId: 'saved' }), {}, requestUsing('other')).skipped).to.equal(false);
  });

  it('replaces every sent value whose exact name is set in the environment', function () {
    const sdk = require('postman-collection'),
      request = new sdk.Request({
        method: 'POST',
        url: { host: ['{{baseUrl}}'], path: ['specifications', ':id'],
          query: [{ key: 'containerId', value: '{{containerId}}' }, { key: 'limit', value: '10', disabled: true }],
          variable: [{ key: 'id', value: '{{specificationId}}' }] },
        header: [{ key: 'X-Tenant-Id', value: 'example' }, { key: 'x-tenant-id', value: 'lower' }],
        body: { mode: 'raw', options: { raw: { language: 'json' } }, raw: JSON.stringify({ name: 'Rex',
          owner: { ownerId: 'a' }, items: [{ ownerId: 'b' }], count: '__COUNT__', size: 3, other: '__OTHER__' })
          .replace('"__COUNT__"', '{{count}}').replace('"__OTHER__"', '{{other}}') }
      }),
      environment = { id: 'spec-1', containerId: 'ws-1', limit: '5', 'X-Tenant-Id': 'acme', ownerId: 'o-1',
        count: '7', size: '4', name: '' };

    // eslint-disable-next-line no-new-func
    new Function('pm', scripts.overrideFromEnvironment.join('\n'))({ request,
      environment: { get: (name) => { return environment[name]; } } });

    expect(request.url.variables.get('id')).to.equal('spec-1');
    // A disabled parameter isn't sent, so it isn't overridden; header names match exactly.
    expect(request.url.query.all().map((param) => { return [param.key, param.value]; }))
      .to.eql([['containerId', 'ws-1'], ['limit', '10']]);
    expect(request.headers.all().map((header) => { return [header.key, header.value]; }))
      .to.eql([['X-Tenant-Id', 'acme'], ['x-tenant-id', 'lower']]);
    // Types are kept, an empty value replaces nothing, and an unrelated placeholder stays.
    expect(request.body.raw).to.include('"other": {{other}}');
    expect(JSON.parse(request.body.raw.replace('{{other}}', 'null'))).to.eql({ name: 'Rex',
      owner: { ownerId: 'o-1' }, items: [{ ownerId: 'o-1' }], count: 7, size: 4, other: null });
  });

  it('wraps every generated script in the marker block and gives every request a unique name', async function () {
    const result = await generate(PETSTORE),
      names = _.map(requests(result), (item) => { return item.name.replace(/^\d+\. /, ''); });

    requests(result).concat([result.output[0].data]).forEach((item) => {
      _.forEach(item.event, (event) => {
        expect(event.script.exec.slice(0, 2)).to.eql(['// BEGIN postman spec contract-test (auto-generated: ' +
          'anything between these lines is rewritten on every run)', '// Add your code outside this block.']);
        expect(_.last(event.script.exec)).to.equal(scripts.BLOCK_END);
      });
    });
    expect(_.uniq(names)).to.have.length(names.length);
  });

  it('applies environment overrides in the collection\'s pre-request, before request scripts', async function () {
    const collection = (await generate(PETSTORE)).output[0].data;

    expect(collection.event[0]).to.eql({ listen: 'prerequest',
      script: { type: 'text/javascript', exec: scripts.generatedBlock(scripts.overrideFromEnvironment) } });
  });
});

describe('buildContractTestCollection invariants', function () {
  const pathOf = (item) => { return item.name.split(' ')[2]; },
    linkShape = (result) => { return _.pick(result.summary, ['links', 'inputs']); },

    // Structural problems in a generated collection; an empty list means every invariant holds.
    violations = (result) => {
      const items = requests(result),
        linked = _.flatMap(result.summary.links, (l) => { return [l.variable, `deleted_${l.variable}`]; }),
        inputs = _.map(result.summary.inputs, 'variable'),
        declared = _.map(result.output[0].data.variable, 'key'),
        saved = new Set(),
        deletes = [],
        problems = [];

      items.forEach((item, index) => {
        const test = exec(item, 'test'),
          guard = exec(item, 'prerequest'),
          used = _.intersection(_.uniq((JSON.stringify(item.request).match(/\{\{\w+\}\}/g) || [])
            .map((v) => { return v.slice(2, -2); })), linked.concat(inputs)),
          deleted = (/\[([^\]]*)\]\.forEach\(function \(name\)/).exec(test);

        if (!item.name.startsWith(`${index + 1}. `)) { problems.push(`${item.name}: not numbered ${index + 1}`); }
        used.forEach((v) => {
          if (!saved.has(v) && !inputs.includes(v)) {
            problems.push(`${item.name}: uses {{${v}}} before any request saves it`);
          }
          if (inputs.includes(v) && declared.includes(v)) {
            problems.push(`${item.name}: input {{${v}}} is declared as a collection variable`);
          }
          if (!guard.includes(`"${v}"`)) { problems.push(`${item.name}: uses {{${v}}} without a guard`); }
        });
        (item.request.url.variable || []).forEach((v) => {
          if (!(/^\{\{\w+\}\}$/).test(v.value)) { problems.push(`${item.name}: path id ${v.key} is not linked`); }
        });
        if (item.name.endsWith('(expect 404)') && !_.some(deletes, { path: pathOf(item) })) {
          problems.push(`${item.name}: no earlier delete of the same resource`);
        }
        (test.match(/saveFromResponse\("\w+"/g) || []).forEach((m) => { saved.add(m.split('"')[1]); });
        if (deleted) { JSON.parse(`[${deleted[1]}]`).forEach((v) => { saved.add(`deleted_${v}`); }); }
        if (item.request.method === 'DELETE') {
          deletes.push({ path: pathOf(item), index });
        }
      });

      // Unique without the run number, so a saved collection can match requests by name.
      _(items).map((item) => { return item.name.replace(/^\d+\. /, ''); }).countBy().forEach((count, name) => {
        if (count > 1) { problems.push(`${name}: used by ${count} requests`); }
      });

      deletes.forEach((parent) => {
        deletes.filter((child) => { return child.path.startsWith(`${parent.path}/`) && child.index > parent.index; })
          .forEach((child) => { problems.push(`DELETE ${child.path} runs after its parent DELETE ${parent.path}`); });
      });

      return problems;
    };

  FIXTURES.forEach(([file, spec]) => {
    describe(file, function () {
      it('saves and guards linked values, links path ids, tears down children first, names requests uniquely',
        async function () {
          expect(violations(await generate(spec))).to.eql([]);
        });

      it('gives the same run order and collection id however the spec is laid out', async function () {
        const shape = (result) => { return [_.map(requests(result), 'name'), result.output[0].data.info._postman_id]; },
          expected = shape(await generate(spec));

        for (const seed of [1, 2, 3, 4, 5]) {
          expect(shape(await generate(shuffled(spec, seed)))).to.eql(expected);
        }
      });

      it('keeps the same links when an unrelated endpoint is added', async function () {
        const extended = _.set(_.cloneDeep(spec), ['paths', '/zz-unrelated-health'],
          { get: { responses: { 200: { description: 'ok' } } } });

        expect(linkShape(await generate(extended))).to.eql(linkShape(await generate(spec)));
      });

      it('ignores summaries, descriptions and tags', async function () {
        const annotated = _.cloneDeep(spec);

        _.forEach(annotated.paths, (item, p) => {
          _.forEach(_.pick(item, ['get', 'post', 'put', 'patch', 'delete']), (op, method) => {
            Object.assign(op, { summary: `Do ${method} ${p}`, description: 'Changed', tags: ['changed'] });
          });
        });

        const [plain, changed] = await Promise.all([generate(spec), generate(annotated)]);

        expect(_.map(requests(changed), 'name')).to.eql(_.map(requests(plain), 'name'));
        expect(linkShape(changed)).to.eql(linkShape(plain));
      });

      // Holds because every fixture gives examples; values without one come from the converter's faker.
      it('produces identical output for identical input', async function () {
        const [a, b] = await Promise.all([generate(spec), generate(spec)]);

        expect(JSON.stringify(a.output)).to.equal(JSON.stringify(b.output));
      });
    });
  });
});
