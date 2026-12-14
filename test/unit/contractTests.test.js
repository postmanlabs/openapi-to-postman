const expect = require('chai').expect,
  _ = require('lodash'),
  AjvModule = require('ajv'),
  Ajv = AjvModule.default || AjvModule,
  Converter = require('../../dist/index.js'),
  { getOptions } = require('../../lib/options.js'),
  { CONTRACT_TEST_MARKER } = require('../../libV2/CollectionGeneration/contractTests.js');

/**
 * Recursively collect all leaf request items (items that carry a `request`) from a collection.
 *
 * @param {Array} items - collection `item` array
 * @returns {Array} flat list of request items
 */
function collectRequestItems (items) {
  const requests = [];

  (items || []).forEach((item) => {
    if (item.request) {
      requests.push(item);
    }
    else if (item.item) {
      requests.push(...collectRequestItems(item.item));
    }
  });

  return requests;
}

/**
 * Return the contract-test event (listen: 'test') on an item, identified by the marker, if present.
 *
 * @param {Object} item - a Postman collection request item
 * @returns {Object|undefined} the contract-test event
 */
function getContractTestEvent (item) {
  return (item.event || []).find((event) => {
    return event.listen === 'test' && (event.script.exec[0] || '').indexOf(CONTRACT_TEST_MARKER) === 0;
  });
}

/**
 * Parse the embedded `responseSchemas` object out of a contract-test event's script.
 *
 * @param {Object} item - a Postman collection request item carrying a contract-test event
 * @returns {Object} the status-code -> JSON Schema map embedded in the script
 */
function embeddedResponseSchemas (item) {
  const exec = getContractTestEvent(item).script.exec.join('\n'),
    line = exec.split('\n').find((l) => { return l.indexOf('var responseSchemas = ') === 0; }),
    json = line.replace('var responseSchemas = ', '').replace(/;$/, '');

  return JSON.parse(json);
}

const specWithResponses = {
  openapi: '3.0.0',
  info: { title: 'Contract Test Demo', version: '1.0.0' },
  paths: {
    '/pets/{id}': {
      get: {
        summary: 'Get a pet',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', example: 'p1' } }],
        responses: {
          200: {
            description: 'A pet',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'name'],
                  properties: { id: { type: 'string' }, name: { type: 'string' } }
                }
              }
            }
          },
          404: { description: 'Not found' }
        }
      }
    }
  }
};

describe('generateContractTests option', function () {
  it('should be exposed as a conversion option via getOptions()', function () {
    const option = getOptions().find((opt) => { return opt.id === 'generateContractTests'; });

    expect(option).to.be.an('object');
    expect(option.type).to.equal('boolean');
    expect(option.default).to.equal(false);
    expect(option.usage).to.include('CONVERSION');
  });

  it('should NOT add a contract-test event when the option is off (default)', function (done) {
    Converter.convertV2WithTypes({ type: 'json', data: specWithResponses }, {}, (err, result) => {
      expect(err).to.be.null;
      expect(result.result).to.be.true;

      const requestItems = collectRequestItems(result.output[0].data.item);

      expect(requestItems).to.have.lengthOf(1);
      expect(getContractTestEvent(requestItems[0])).to.be.undefined;
      done();
    });
  });

  it('should add a marked contract-test event asserting status + schema when the option is on', function (done) {
    Converter.convertV2WithTypes(
      { type: 'json', data: specWithResponses },
      { generateContractTests: true },
      (err, result) => {
        expect(err).to.be.null;
        expect(result.result).to.be.true;

        const requestItems = collectRequestItems(result.output[0].data.item);

        expect(requestItems).to.have.lengthOf(1);

        const event = getContractTestEvent(requestItems[0]);

        expect(event, 'contract-test event should be present').to.be.an('object');

        const exec = event.script.exec.join('\n');

        // Status-code assertion covers both declared codes.
        expect(exec).to.include('var declaredStatusCodes = [200,404]');
        expect(exec).to.include('Status code is declared in the API specification');

        // Response-schema assertion embeds the resolved 200 schema and validates via jsonSchema.
        expect(exec).to.include('pm.response.to.have.jsonSchema');
        expect(exec).to.include('"200"');
        expect(exec).to.include('"required":["id","name"]');

        done();
      }
    );
  });

  it('should show the received value next to each schema error', function (done) {
    const options = { generateContractTests: true };

    Converter.convertV2WithTypes({ type: 'json', data: specWithResponses }, options, (err, result) => {
      const exec = getContractTestEvent(collectRequestItems(result.output[0].data.item)[0]).script.exec.join('\n'),
        failures = [],
        // The parts of `pm` the script uses; jsonSchema fails the way Postman's does.
        pm = {
          response: {
            code: 200,
            headers: { get: () => { return 'application/json; charset=utf-8'; } },
            json: () => { return { id: 'p1', name: 42 }; },
            to: { have: { jsonSchema: () => {
              throw new Error('expected data to satisfy schema but found following errors: \n' +
                'data.name should be string, data should have required property \'owner\'');
            } } }
          },
          expect,
          test: (name, run) => {
            try { run(); }
            catch (e) { failures.push(e.message); }
          }
        };

      // eslint-disable-next-line no-new-func
      new Function('pm', 'require', exec)(pm, require);

      expect(err).to.be.null;
      expect(failures).to.eql(['expected data to satisfy schema but found following errors:\n' +
        'data.name should be string (received 42)\n' +
        'data should have required property \'owner\' (received {"id":"p1","name":42})']);
      done();
    });
  });
});

describe('generateContractTests — embedded schema is JSON-Schema compliant', function () {
  const specWithOASKeywords = {
    openapi: '3.0.0',
    info: { title: 'OAS keywords', version: '1.0.0' },
    paths: {
      '/things': {
        get: {
          summary: 'List things',
          responses: {
            200: {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['id'],
                    discriminator: { propertyName: 'kind' },
                    externalDocs: { url: 'https://example.com' },
                    properties: {
                      // Non-standard OpenAPI format that Ajv 6 would throw on.
                      id: { type: 'integer', format: 'int64' },
                      // Standard format must be preserved.
                      email: { type: 'string', format: 'email' },
                      // OAS 3.0 nullable on a typed field.
                      nick: { type: 'string', nullable: true },
                      // `example` (singular, OAS) stripped; `examples` (plural, JSON Schema) kept.
                      kind: { type: 'string', example: 'a', examples: ['a', 'b'] },
                      // Nullable with no `type` (enum only) -> anyOf wrap.
                      status: { enum: ['on', 'off'], nullable: true }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  };

  let schema200;

  before(function (done) {
    Converter.convertV2WithTypes(
      { type: 'json', data: specWithOASKeywords },
      { generateContractTests: true },
      (err, result) => {
        expect(err).to.be.null;

        const requestItems = collectRequestItems(result.output[0].data.item);

        schema200 = embeddedResponseSchemas(requestItems[0])['200'];
        done();
      }
    );
  });

  it('should convert nullable:true on a typed field to a JSON Schema type union', function () {
    expect(schema200.properties.nick).to.not.have.property('nullable');
    expect(schema200.properties.nick.type).to.have.members(['string', 'null']);
  });

  it('should wrap a nullable field that has no type in an anyOf with {type:null}', function () {
    expect(schema200.properties.status).to.not.have.property('nullable');
    expect(schema200.properties.status.anyOf).to.be.an('array');

    const permitsNull = schema200.properties.status.anyOf.some((sub) => { return sub.type === 'null'; }),
      keepsEnum = schema200.properties.status.anyOf.some((sub) => { return Array.isArray(sub.enum); });

    expect(permitsNull, 'anyOf permits null').to.be.true;
    expect(keepsEnum, 'anyOf keeps the original enum').to.be.true;
  });

  it('should drop non-standard formats but keep standard ones', function () {
    expect(schema200.properties.id).to.not.have.property('format');
    expect(schema200.properties.email.format).to.equal('email');
  });

  it('should strip OpenAPI-only keywords but keep JSON Schema `examples`', function () {
    expect(schema200).to.not.have.property('discriminator');
    expect(schema200).to.not.have.property('externalDocs');
    expect(schema200.properties.kind).to.not.have.property('example');
    expect(schema200.properties.kind.examples).to.deep.equal(['a', 'b']);
  });

  it('should produce a schema that compiles under Ajv without throwing', function () {
    const ajv = new Ajv({ strict: false, allErrors: true, logger: false });

    expect(function () { return ajv.compile(schema200); }).to.not.throw();
  });
});

describe('generateContractTests — status ranges, response headers, missing keys and credentials', function () {
  // The sandbox's jsonSchema assertion, which validates any value with Ajv (6 there, with formats built in).
  require('chai').Assertion.addMethod('jsonSchema', function (schema) {
    const validator = require('ajv-formats')(new Ajv({ allErrors: true, logger: false }));

    this.assert(validator.validate(schema, this._obj),
      `expected data to satisfy schema but found following errors: ${validator.errorsText()}`,
      'expected data to not satisfy schema');
  });

  const str = { type: 'string' },
    json = (schema, example) => { return { content: { 'application/json': { schema, example } } }; },
    spec = {
      openapi: '3.0.0',
      info: { title: 'Pets', version: '1.0.0' },
      security: [{ bearer: [] }],
      components: {
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer' },
          key: { type: 'apiKey', in: 'query', name: 'k' } },
        headers: { RequestId: { required: true, schema: str } },
        parameters: { Container: { name: 'containerId', in: 'query', required: true, schema: str, example: 'ws-1' } }
      },
      paths: {
        '/me': { get: { responses: { 200: { description: 'ok' } } } },
        '/keyed': { get: { security: [{ key: [] }], responses: { 200: { description: 'ok' } } } },
        '/pets': {
          post: {
            // Public, so only the missing-key checks.
            security: [],
            parameters: [{ $ref: '#/components/parameters/Container' },
              { name: 'limit', in: 'query', schema: { type: 'integer' }, example: 5 },
              { name: 'x-socket-id', in: 'header', required: true, schema: str, example: 's-1' }],
            requestBody: json({ type: 'object', required: ['name', 'missing'], properties: { name: str, missing: str,
              owner: { type: 'object', required: ['accountId'], properties: { accountId: str } },
              vet: { type: 'object', required: ['vetId'], properties: { vetId: str } },
              tags: { type: 'array', items: { type: 'object', required: ['label'], properties: { label: str } } } } },
            { name: 'Rex', owner: { accountId: 'a-1' }, tags: [{ label: 'x' }] }),
            responses: {
              201: { description: 'created', headers: {
                Location: { required: true, schema: { type: 'string', format: 'uri' } },
                'X-RateLimit-Remaining': { required: true, schema: { type: 'integer' } },
                'X-Trace': { schema: str },
                'Content-Type': { schema: str }
              } },
              '4XX': { description: 'bad' },
              default: { description: 'error', headers: { 'X-Request-Id': { $ref: '#/components/headers/RequestId' } } }
            }
          }
        },
        '/pets/{petId}': {
          delete: {
            parameters: [{ name: 'petId', in: 'path', required: true, schema: str },
              { name: 'reason', in: 'query', required: true, schema: str, example: 'test' }],
            responses: { '2XX': { description: 'deleted', content: { 'application/json': {
              schema: { type: 'object', required: ['deleted'], properties: { deleted: { type: 'boolean' } } } } } } }
          }
        }
      }
    },
    // The parts of `pm` the generated script uses.
    run = (exec, { code, headers = {}, body = {}, variantCodes = [], authorization = 'Bearer tok', deferred,
      url = 'https://api.example.com/pets?containerId=ws-1&limit=5' }) => {
      const outcome = { passed: [], failed: {}, skipped: [], variants: [] },
        test = (name, fn) => {
          try { fn(); outcome.passed.push(name); }
          catch (error) { outcome.failed[name] = error.message; }
        },
        sent = new (require('postman-collection').Request)({
          method: 'POST', url,
          header: [{ key: 'Authorization', value: authorization }, { key: 'x-socket-id', value: 's-1' },
            { key: 'Content-Length', value: '42' }],
          body: { mode: 'raw', raw: JSON.stringify({ name: 'Rex', owner: { accountId: 'a-1' } }) }
        });

      test.skip = (name) => { outcome.skipped.push(name); };
      // eslint-disable-next-line no-new-func
      new Function('pm', 'require', 'setTimeout', exec)({
        test,
        expect,
        request: sent,
        response: { code, json: () => { return body; }, to: { have: { jsonSchema: _.noop } },
          headers: { get: (name) => {
            return _.find(headers, (value, key) => { return _.toLower(key) === _.toLower(name); });
          } } },
        sendRequest: (variant, callback) => {
          const variantCode = variantCodes[outcome.variants.length];

          outcome.variants.push(variant);
          (deferred || _.attempt)(() => {
            callback(null, { code: variantCode, status: String(variantCode), text: () => { return '{}'; } });
          });
        }
      }, require, (send) => { send(); });

      return outcome;
    },
    header = (name) => { return `Contract | Response header "${name}" matches the spec`; },
    missing = (label) => { return `Request | Should reject without ${label}`; };

  let post, del, me, keyed;

  before(function (done) {
    Converter.convertV2WithTypes({ type: 'json', data: spec },
      { generateContractTests: true, parametersResolution: 'Example' }, (err, result) => {
        expect(err).to.be.null;

        const items = collectRequestItems(result.output[0].data.item),
          script = (method, path) => {
            return getContractTestEvent(_.find(items, (item) => {
              return item.request.method === method && (!path || item.request.url.path.join('/') === path);
            })).script.exec.join('\n');
          };

        post = script('POST');
        del = script('DELETE');
        me = script('GET', 'me');
        keyed = script('GET', 'keyed');
        done();
      });
  });

  it('should match a status to its own code, else its range, else default', function () {
    const declared = 'Contract | Status code is declared in the API specification';

    expect(post).to.include('var declaredStatusCodes = [201,"4XX"];');
    // A 2xx other than 200 falls under 2XX, and is checked against its schema.
    expect(del).to.include('var declaredStatusCodes = ["2XX"];')
      .and.include('"2XX":{"type":"object","required":["deleted"]');
    expect(run(del, { code: 204 }).passed).to.include(declared);
    expect(run(del, { code: 302 }).failed[declared]).to.match(/^302 is not one of \["2XX"\]/);
  });

  it('should check the body against the JSON schema only when the response is JSON', function () {
    const body = 'Contract | Response body matches the schema for status 204',
      checked = (headers) => {
        const outcome = run(del, { code: 204, headers });

        return _.keys(outcome.failed).concat(outcome.passed).includes(body);
      };

    expect(checked({ 'Content-Type': 'application/json; charset=utf-8' })).to.equal(true);
    expect(checked({ 'content-type': 'application/problem+json' })).to.equal(true);
    expect(checked({})).to.equal(true);
    expect(checked({ 'Content-Type': 'application/xml' })).to.equal(false);
    expect(checked({ 'Content-Type': 'text/plain' })).to.equal(false);
  });

  it('should check each required response header for the status that came back, and no optional one',
    function () {
      const codes = [400, 400, 400, 400],
        valid = run(post, { code: 201, variantCodes: codes,
          headers: { location: 'https://api.example.com/pets/1', 'X-RateLimit-Remaining': '42' } }),
        wrong = run(post, { code: 201, variantCodes: codes,
          headers: { Location: 'not a uri', 'X-RateLimit-Remaining': 'abc', 'X-Trace': 42 } }),
        absent = run(post, { code: 201, variantCodes: codes }),
        checked = (outcome) => { return _.keys(outcome.failed).concat(outcome.passed); };

      // Optional headers and Content-Type (ignored, as OpenAPI says) get no check; a $ref header is resolved.
      expect(post).to.not.include(header('X-Trace'));
      expect(post).to.not.include(header('Content-Type'));
      expect(post).to.include('if (declaredStatus === 201) {')
        .and.include('else if (declaredStatus === undefined) {\n    checkResponseHeader(' +
          '"Contract | Response header \\"X-Request-Id\\" matches the spec", "X-Request-Id", {"type":"string"});');
      // "42" is read as an integer.
      expect(valid.passed).to.include.members([header('Location'), header('X-RateLimit-Remaining')]);
      expect(wrong.failed[header('Location')]).to.match(/^Location: "not a uri": .* match format "uri"/);
      expect(wrong.failed[header('X-RateLimit-Remaining')]).to.match(/^X-RateLimit-Remaining: "abc": .* be integer/);
      expect(checked(wrong)).to.not.include(header('X-Trace'));
      expect(absent.failed[header('Location')]).to.match(/^Location is required but missing/);
      expect(absent.failed[header('X-RateLimit-Remaining')]).to.match(/^X-RateLimit-Remaining is required but missing/);
      // A declared 4XX has no headers: the default's aren't checked for it.
      expect(checked(run(post, { code: 400 }))).to.not.include(header('X-Request-Id'));
      expect(run(post, { code: 500 }).failed[header('X-Request-Id')]).to.match(/^X-Request-Id is required but missing/);
      expect(run(post, { code: 500, headers: { 'X-Request-Id': 'r-1' } }).passed).to.include(header('X-Request-Id'));
    });

  it('should read a header array\'s items through a $ref', function (done) {
    const idsSpec = { openapi: '3.0.0', info: { title: 'Ids', version: '1' },
      components: { schemas: { Id: { type: 'integer' } } },
      paths: { '/ids': { get: { responses: { 200: { description: 'ok', headers: { 'X-Ids': { required: true,
        schema: { type: 'array', items: { $ref: '#/components/schemas/Id' } } } } } } } } } };

    Converter.convertV2({ type: 'json', data: idsSpec }, { generateContractTests: true }, (err, result) => {
      const exec = getContractTestEvent(collectRequestItems(result.output[0].data.item)[0]).script.exec.join('\n');

      expect(err).to.be.null;
      expect(run(exec, { code: 200, headers: { 'X-Ids': '1, 2' } }).passed).to.include(header('X-Ids'));
      expect(run(exec, { code: 200, headers: { 'X-Ids': '1,x' } }).failed).to.have.property(header('X-Ids'));
      done();
    });
  });

  it('should list each required query, header and body key the request sends, and none for a delete', function () {
    // A $ref parameter is resolved; optional ones, fields the example doesn't send (`missing`), objects it
    // doesn't have (`vet`) and keys inside arrays get no check.
    expect(post.match(/^ {4}checkMissingKey\(.*\);$/gm)).to.eql([
      '    checkMissingKey("Request | Should reject without query param - containerId", ' +
        '{"in":"query","name":"containerId"});',
      '    checkMissingKey("Request | Should reject without header param - x-socket-id", ' +
        '{"in":"header","name":"x-socket-id"});',
      '    checkMissingKey("Request | Should reject without body param - name", {"in":"body","path":["name"]});',
      '    checkMissingKey("Request | Should reject without body param - owner.accountId", ' +
        '{"in":"body","path":["owner","accountId"]});'
    ]);
    expect(del).to.not.include('checkMissingKey(');
  });

  it('should check required body keys at any depth the body sends', function (done) {
    const nested = (depth) => {
        return depth ? { type: 'object', required: ['n'], properties: { n: nested(depth - 1) } } :
          { type: 'object', required: ['leaf'], properties: { leaf: str } };
      },
      example = (depth) => { return depth ? { n: example(depth - 1) } : { leaf: 'x' }; },
      deepSpec = { openapi: '3.0.0', info: { title: 'Deep', version: '1' }, paths: { '/a': { post: {
        requestBody: { content: { 'application/json': { schema: nested(6), example: example(6) } } },
        responses: { 201: { description: 'ok' } } } } } };

    Converter.convertV2WithTypes({ type: 'json', data: deepSpec }, { generateContractTests: true,
      parametersResolution: 'Example' }, (err, result) => {
      const exec = getContractTestEvent(collectRequestItems(result.output[0].data.item)[0]).script.exec.join('\n'),
        paths = (exec.match(/"path":\[[^\]]*\]/g) || []).map((match) => { return JSON.parse(match.slice(7)); });

      expect(err).to.be.null;
      expect(paths).to.have.lengthOf(7);
      expect(_.last(paths)).to.eql(['n', 'n', 'n', 'n', 'n', 'n', 'leaf']);
      done();
    });
  });

  it('should send the request again without each key once it succeeded, expecting a 4xx but not 401/403',
    function () {
      const outcome = run(post, { code: 201, headers: { Location: 'https://api.example.com/pets/1' },
          variantCodes: [400, 422, 401, 201] }),
        names = [missing('query param - containerId'), missing('header param - x-socket-id'),
          missing('body param - name'), missing('body param - owner.accountId')];

      // The request as sent, with one key left out each time and without the headers the runtime computed.
      expect(outcome.variants.map((variant) => {
        return [variant.method, variant.url, _.map(variant.header, 'key'), JSON.parse(variant.body.raw)];
      })).to.eql([
        ['POST', 'https://api.example.com/pets?limit=5', ['Authorization', 'x-socket-id'],
          { name: 'Rex', owner: { accountId: 'a-1' } }],
        ['POST', 'https://api.example.com/pets?containerId=ws-1&limit=5', ['Authorization'],
          { name: 'Rex', owner: { accountId: 'a-1' } }],
        ['POST', 'https://api.example.com/pets?containerId=ws-1&limit=5', ['Authorization', 'x-socket-id'],
          { owner: { accountId: 'a-1' } }],
        ['POST', 'https://api.example.com/pets?containerId=ws-1&limit=5', ['Authorization', 'x-socket-id'],
          { name: 'Rex', owner: {} }]
      ]);
      expect(_.intersection(outcome.passed, names)).to.eql(names.slice(0, 2));
      expect(outcome.failed[names[2]]).to.match(/expected 401 to not be one of \[ 401, 403 \]$/);
      expect(outcome.failed[names[3]]).to.match(/expected 201 to be within 400\.\.499$/);

      // Nothing is sent, and no check is added, when the request itself failed.
      expect(_.pick(run(post, { code: 400 }), ['variants', 'skipped'])).to.eql({ variants: [], skipped: [] });
    });

  it('should check credentials where the request sends them, except for public operations and deletes', function () {
    const lines = (script) => { return script.match(/^ {4}checkCredentials\(.*\);$/gm) || []; };

    expect(lines(me)).to.eql([
      '    checkCredentials("Request | Should reject without credentials", "remove", ' +
        '[{"in":"header","name":"Authorization"}]);',
      '    checkCredentials("Request | Should reject invalid credentials", "replace", ' +
        '[{"in":"header","name":"Authorization"}]);'
    ]);
    expect(lines(keyed)[0]).to.include('[{"in":"query","name":"k"}]');
    expect(lines(post)).to.eql([]);
    expect(lines(del)).to.eql([]);
  });

  it('should leave a credential that is also a required parameter to the credential checks', function (done) {
    const keyed = (location, name) => {
      return { openapi: '3.0.0', info: { title: 'Keys', version: '1' }, security: [{ key: [] }],
        components: { securitySchemes: { key: { type: 'apiKey', in: location, name } } },
        paths: { '/me': { get: { parameters: [{ name: name.toLowerCase(), in: location, required: true, schema: str,
          example: 'k' }, { name: 'q', in: 'query', required: true, schema: str, example: 'x' }],
        responses: { 200: { description: 'ok' } } } } } };
    };

    Promise.all([keyed('header', 'X-Api-Key'), keyed('query', 'api_key')].map((spec) => {
      return new Promise((resolve) => {
        Converter.convertV2({ type: 'json', data: spec }, { generateContractTests: true }, (err, result) => {
          const exec = getContractTestEvent(collectRequestItems(result.output[0].data.item)[0]).script.exec;

          resolve(exec.filter((line) => { return (/^ {4}check(MissingKey|Credentials)\(/).test(line); })
            .map((line) => { return line.trim().split('(')[0] + ' ' + (line.match(/"name":"([^"]+)"/) || [])[1]; }));
        });
      });
    })).then(([header, query]) => {
      // Header names match case-insensitively; the other required key keeps its check.
      expect(header).to.eql(['checkMissingKey q', 'checkCredentials X-Api-Key', 'checkCredentials X-Api-Key']);
      expect(query).to.eql(['checkMissingKey q', 'checkCredentials api_key', 'checkCredentials api_key']);
      done();
    }).catch(done);
  });

  it('should not check credentials when the security allows anonymous access', function (done) {
    const bearer = { components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } } },
      specWith = (rootSecurity, operationSecurity) => {
        return Object.assign({ openapi: '3.0.0', info: { title: 'Anon', version: '1' }, security: rootSecurity,
          paths: { '/me': { get: _.omitBy({ security: operationSecurity, responses: { 200: { description: 'ok' } } },
            _.isUndefined) } } }, bearer);
      },
      // [top-level security, operation security, credential checks expected]
      cases = [[[{ bearer: [] }], undefined, 2], [[{ bearer: [] }, {}], undefined, 0],
        [[{}, { bearer: [] }], undefined, 0], [undefined, [{ bearer: [] }, {}], 0],
        [[{ bearer: [] }, {}], [{ bearer: [] }], 2]];

    Promise.all(cases.map(([rootSecurity, operationSecurity]) => {
      return new Promise((resolve) => {
        Converter.convertV2({ type: 'json', data: specWith(rootSecurity, operationSecurity) },
          { generateContractTests: true }, (err, result) => {
            const item = collectRequestItems(result.output[0].data.item)[0],
              exec = getContractTestEvent(item).script.exec.join('\n');

            resolve((exec.match(/^ {4}checkCredentials\(/gm) || []).length);
          });
      });
    })).then((counts) => {
      // The operation's own security wins over the top-level one.
      expect(counts).to.eql(_.map(cases, 2));
      done();
    }).catch(done);
  });

  it('should send the request again without its credentials and with invalid ones, expecting 401/403', function () {
    const names = ['Request | Should reject without credentials', 'Request | Should reject invalid credentials'],
      bearer = run(me, { code: 200, variantCodes: [401, 200] }),
      basic = run(me, { code: 200, authorization: 'Basic dTpw', variantCodes: [403, 401] }),
      key = run(keyed, { code: 200, url: 'https://api.example.com/keyed?k=secret&limit=5', variantCodes: [401, 401] });

    expect(bearer.variants.map((variant) => { return _.map(variant.header, 'value'); }))
      .to.eql([['s-1'], ['Bearer invalid', 's-1']]);
    expect(bearer.passed).to.include(names[0]);
    expect(bearer.failed[names[1]]).to.match(/expected 200 to be one of \[ 401, 403 \]$/);
    // Basic gets valid base64 of invalid:invalid, so a rejection is about the credentials, not the format.
    expect(basic.variants[1].header[0].value).to.equal('Basic aW52YWxpZDppbnZhbGlk');
    expect(basic.passed).to.include.members(names);
    expect(_.map(key.variants, 'url')).to.eql(['https://api.example.com/keyed?limit=5',
      'https://api.example.com/keyed?k=invalid&limit=5']);
    // Skipped when the request doesn't send them; nothing runs when it failed.
    expect(run(keyed, { code: 200, variantCodes: [] }).skipped).to.eql(names);
    expect(run(me, { code: 401 }).variants).to.eql([]);
  });

  it('should point the credential checks at other credentials', function () {
    const { withCredentials } = require('../../libV2/CollectionGeneration/contractTests.js'),
      changed = withCredentials(me.split('\n'), [{ in: 'header', name: 'X-Api-Key' }]).join('\n');

    expect(changed).to.include('"remove", [{"in":"header","name":"X-Api-Key"}]);')
      .and.include('"replace", [{"in":"header","name":"X-Api-Key"}]);');
    expect(changed).to.not.include('"name":"Authorization"');
  });

  it('should send the copies one at a time, each after the previous response', function () {
    const responses = [],
      outcome = run(me, { code: 200, variantCodes: [401, 401], deferred: (respond) => { responses.push(respond); } });

    // The second copy waits for the first response.
    expect(outcome.variants).to.have.lengthOf(1);
    responses.shift()();
    expect(outcome.variants).to.have.lengthOf(2);
    responses.shift()();
    expect(outcome.passed).to.include.members(['Request | Should reject without credentials',
      'Request | Should reject invalid credentials']);
  });
});

describe('generateContractTests — response schemas are built from the spec as written', function () {
  const str = { type: 'string' },
    validator = () => { return new Ajv({ allErrors: true, strict: false, logger: false }); },
    // The schema the contract test embeds for one response status.
    embedded = (spec, status = '200', convert = 'convertV2') => {
      return new Promise((resolve, reject) => {
        const input = { type: 'json', data: _.cloneDeep(spec) };

        Converter[convert](input, { generateContractTests: true }, (err, result) => {
          if (err) { return reject(err); }
          resolve(embeddedResponseSchemas(collectRequestItems(result.output[0].data.item)[0])[status]);
        });
      });
    },
    respond = (schema) => {
      return { openapi: '3.0.0', info: { title: 'T', version: '1' }, paths: { '/pets': { get: { responses: {
        200: { description: 'ok', content: { 'application/json': { schema } } } } } } } };
    },
    withComponents = (spec, schemas) => { return _.set(spec, 'components.schemas', schemas); };

  it('should keep the keywords beside a oneOf/anyOf', async function () {
    const schema = await embedded(respond({ type: 'object', required: ['id'], properties: { id: str },
        anyOf: [{ properties: { kind: { enum: ['dog'] } } }, { properties: { kind: { enum: ['cat'] } } }] })),
      ajv = validator();

    expect(schema).to.include.keys('required', 'properties', 'anyOf');
    expect(ajv.validate(schema, { id: '1', kind: 'cat' })).to.equal(true);
    expect(ajv.validate(schema, { kind: 'cat' })).to.equal(false);
  });

  it('should keep every branch of a $ref\'d oneOf, though example generation keeps only the first', async function () {
    const spec = withComponents(respond({ $ref: '#/components/schemas/Pet' }), {
      Pet: { type: 'object', properties: { kind: { oneOf: [{ enum: ['dog'] }, { enum: ['cat'] }] } } } });

    for (const convert of ['convertV2', 'convertV2WithTypes']) {
      const schema = await embedded(spec, '200', convert);

      expect(validator().validate(schema, { kind: 'cat' }), convert).to.equal(true);
      expect(validator().validate(schema, { kind: 'cow' }), convert).to.equal(false);
    }
  });

  it('should include each referenced schema once, and allow a schema that refers to itself', async function () {
    const node = { type: 'object', required: ['name'], properties: { name: str,
        children: { type: 'array', items: { $ref: '#/components/schemas/Node' } } } },
      schema = await embedded(withComponents(respond({ type: 'array', items: { $ref: '#/components/schemas/Node' } }),
        { Node: node })),
      ajv = validator();

    expect(_.keys(schema.definitions)).to.eql(['components/schemas/Node']);
    expect(ajv.validate(schema, [{ name: 'a', children: [{ name: 'b', children: [] }] }])).to.equal(true);
    expect(ajv.validate(schema, [{ name: 'a', children: [{ children: [] }] }])).to.equal(false);
  });

  it('should leave out writeOnly properties and their required entries, inline or through a $ref', async function () {
    const schema = await embedded(withComponents(respond({ type: 'object', required: ['name', 'password', 'pin'],
      properties: { name: str, password: { type: 'string', writeOnly: true },
        pin: { $ref: '#/components/schemas/Pin' } } }),
    { Pin: { type: 'string', writeOnly: true } }));

    expect(schema.required).to.eql(['name']);
    expect(_.keys(schema.properties)).to.eql(['name']);
    expect(validator().validate(schema, { name: 'n' })).to.equal(true);
  });

  it('should follow $refs into paths, as a bundled multi-file spec has, and $ref\'d responses and headers',
    async function () {
      const spec = respond({ type: 'object', required: ['id'], properties: { id: str,
        kind: { oneOf: [{ enum: ['dog'] }, { enum: ['cat'] }] } } });

      // The bundler inlines a schema at its first use, and points later uses at it.
      spec.paths['/owners'] = { get: { responses: { 200: { $ref: '#/components/responses/Owner' } } } };
      _.set(spec, 'components.responses.Owner', { description: 'ok',
        headers: { 'X-Id': { $ref: '#/components/headers/Id' } },
        content: { 'application/json': {
          schema: { $ref: '#/paths/~1pets/get/responses/200/content/application~1json/schema' } } } });
      _.set(spec, 'components.headers.Id', { required: true, schema: { $ref: '#/components/schemas/Id' } });
      _.set(spec, 'components.schemas.Id', { type: 'string', format: 'uuid' });

      const result = await new Promise((resolve) => {
          Converter.convertV2({ type: 'json', data: spec }, { generateContractTests: true }, (err, res) => {
            return err ? resolve(null) : resolve(res);
          });
        }),
        owners = getContractTestEvent(_.find(collectRequestItems(result.output[0].data.item), (item) => {
          return item.request.url.path.join('/') === 'owners';
        })).script.exec.join('\n'),
        schema = JSON.parse(owners.split('\n').find((l) => { return l.startsWith('var responseSchemas = '); })
          .replace('var responseSchemas = ', '').replace(/;$/, ''))['200'];

      expect(validator().validate(schema, { id: '1', kind: 'cat' })).to.equal(true);
      expect(validator().validate(schema, { kind: 'cat' })).to.equal(false);
      expect(owners).to.include('checkResponseHeader("Contract | Response header \\"X-Id\\" matches the spec", ' +
        '"X-Id", {"type":"string","format":"uuid"});');
    });

  it('should follow a $ref at the top, so a header check still reads its type', async function () {
    const schema = await embedded(withComponents(respond({ $ref: '#/components/schemas/Count' }),
      { Count: { type: 'integer', minimum: 0 }, Loop: { $ref: '#/components/schemas/Loop' } }));

    expect(schema).to.eql({ type: 'integer', minimum: 0 });
    expect(await embedded(withComponents(respond({ $ref: '#/components/schemas/Loop' }),
      { Loop: { $ref: '#/components/schemas/Loop' } }))).to.eql({});
  });

  it('should turn OAS 3.0 boolean exclusive bounds into draft-07 numeric ones, and keep 3.1 ones', async function () {
    const schema = await embedded(respond({ type: 'number', minimum: 0, exclusiveMinimum: true, maximum: 10,
        exclusiveMaximum: false })),
      numeric = await embedded(Object.assign(respond({ type: 'number', exclusiveMinimum: 0 }), { openapi: '3.1.0' })),
      check = validator().compile(schema);

    expect(schema).to.eql({ type: 'number', exclusiveMinimum: 0, maximum: 10 });
    expect([0, 0.5, 10, 11].map(check)).to.eql([false, true, true, false]);
    expect(numeric).to.eql({ type: 'number', exclusiveMinimum: 0 });
  });

  it('should drop the formats the sandbox\'s Ajv 6 doesn\'t know', async function () {
    const formats = ['duration', 'idn-email', 'idn-hostname', 'iri', 'iri-reference', 'int64', 'email'],
      schema = await embedded(respond({ type: 'object',
        properties: _.zipObject(formats, formats.map((format) => { return { type: 'string', format }; })) }));

    expect(_.pickBy(_.mapValues(schema.properties, 'format'))).to.eql({ email: 'email' });
  });

  it('should write an OAS 3.1 tuple the draft-07 way', async function () {
    const schema = await embedded(Object.assign(respond({ type: 'array', prefixItems: [str, { type: 'integer' }],
        items: false }), { openapi: '3.1.0' })),
      check = validator().compile(schema);

    expect(schema).to.eql({ type: 'array', items: [{ type: 'string' }, { type: 'integer' }], additionalItems: false });
    expect([['a', 1], ['a'], ['a', 1, 2], [1]].map(check)).to.eql([true, true, false, false]);
  });

  it('should sanitize every schema-valued keyword: contains, propertyNames, if, then and else', async function () {
    const int64 = { type: 'string', format: 'int64', example: '1' },
      schema = await embedded(respond({ type: 'object', propertyNames: { format: 'int64' },
        if: { properties: { a: int64 } }, then: { properties: { b: { type: 'string', nullable: true } } },
        else: { default: {} }, properties: { list: { type: 'array', contains: int64 } } }));

    expect(JSON.stringify(schema)).to.not.match(/int64|example|nullable|default/);
    expect(schema.then.properties.b.type).to.eql(['string', 'null']);
    expect(validator().validate(schema, { list: ['x'], b: null })).to.equal(true);
  });

  it('should apply the keywords beside a $ref from OAS 3.1, and not in 3.0', async function () {
    const spec = (version, schema) => {
        return Object.assign(withComponents(respond(schema), { Name: str }), { openapi: version });
      },
      property = { type: 'object', properties: { name: { $ref: '#/components/schemas/Name', minLength: 5 },
        label: { $ref: '#/components/schemas/Name', description: 'an annotation checks nothing', 'x-since': '2' } } },
      v31 = await embedded(spec('3.1.0', property)),
      v30 = await embedded(spec('3.0.0', property)),
      top = await embedded(spec('3.1.0', { $ref: '#/components/schemas/Name', minLength: 5 }));

    expect(v31.properties.label).to.eql({ $ref: '#/definitions/components~1schemas~1Name' });
    expect([{ name: 'abcde' }, { name: 'a' }].map(validator().compile(v31))).to.eql([true, false]);
    expect(validator().validate(v30, { name: 'a' })).to.equal(true);
    // At the top, the type stays visible for a header check.
    expect(top.type).to.equal('string');
    expect(['abcde', 'a'].map(validator().compile(top))).to.eql([true, false]);
  });

  it('should read a $ref\'d path item and a webhook as written, on a SchemaPack\'s later conversions too',
    function (done) {
      const { SchemaPack } = require('../../lib/schemapack.js'),
        operation = () => {
          return { responses: { 200: { description: 'ok', content: { 'application/json': {
            schema: { type: 'object', properties: { pet: { $ref: '#/components/schemas/Pet' } } } } } } } };
        },
        spec = { openapi: '3.1.0', info: { title: 'T', version: '1' },
          components: { schemas: { Pet: { oneOf: [{ type: 'object', required: ['bark'], properties: { bark: str } },
            { type: 'object', required: ['meow'], properties: { meow: str } }] } },
          pathItems: { Pets: { get: operation() } } },
          paths: { '/pets': { $ref: '#/components/pathItems/Pets' } }, webhooks: { petEvent: { post: operation() } } },
        options = { generateContractTests: true, includeWebhooks: true },
        pack = new SchemaPack({ type: 'json', data: spec }, options, 'v2'),
        // Whether each request's schema accepts the second branch, which example generation drops.
        accepts = (result) => {
          return collectRequestItems(result.output[0].data.item).map((item) => {
            return validator().validate(embeddedResponseSchemas(item)['200'], { pet: { meow: 'm' } });
          });
        };

      pack.convertV2((err, first) => {
        pack.convertV2((secondErr, second) => {
          expect([err, secondErr]).to.eql([null, null]);
          expect(accepts(first)).to.eql([true, true]);
          expect(accepts(second)).to.eql([true, true]);
          done();
        });
      });
    });

  it('should leave out what isn\'t a schema, a $ref it can\'t find, and $id', async function () {
    const schema = await embedded(respond({ $id: 'https://example.com/pet', type: 'object',
      properties: { name: str, broken: null, owner: { $ref: '#/components/schemas/Missing' } } }));

    expect(schema).to.not.have.property('$id');
    expect(_.keys(schema.properties)).to.eql(['name', 'owner']);
    expect(schema.definitions['components/schemas/Missing']).to.eql({});
    expect(validator().compile(schema)).to.be.a('function');
  });
});
