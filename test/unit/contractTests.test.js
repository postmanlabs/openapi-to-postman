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
        headers: { RequestId: { schema: str } },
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
                'X-RateLimit-Remaining': { schema: { type: 'integer' } },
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

  it('should check every declared response header for the status that came back', function () {
    const valid = run(post, { code: 201, headers: { location: 'https://api.example.com/pets/1',
        'X-RateLimit-Remaining': '42' }, variantCodes: [400, 400, 400, 400] }),
      wrong = run(post, { code: 201, headers: { Location: 'not a uri', 'X-RateLimit-Remaining': 'abc' },
        variantCodes: [400, 400, 400, 400] }),
      absent = run(post, { code: 201, variantCodes: [400, 400, 400, 400] });

    // Content-Type under `headers` is ignored, as OpenAPI says; a $ref header is resolved.
    expect(post).to.not.include(header('Content-Type'));
    expect(post).to.include('if (declaredStatus === 201) {')
      .and.include('else if (declaredStatus === undefined) {\n    checkResponseHeader(' +
        '"Contract | Response header \\"X-Request-Id\\" matches the spec", "X-Request-Id", false, {"type":"string"});');
    expect(valid.passed).to.include.members([header('Location'), header('X-RateLimit-Remaining')]);
    expect(wrong.failed[header('Location')]).to.match(/^Location: "not a uri": .* match format "uri"/);
    expect(wrong.failed[header('X-RateLimit-Remaining')]).to.match(/^X-RateLimit-Remaining: "abc": .* be integer/);
    // Only a required header fails when it isn't sent.
    expect(absent.failed[header('Location')]).to.match(/^Location is required but missing/);
    expect(absent.passed).to.include(header('X-RateLimit-Remaining'));
    // A declared 4XX has no headers: the default's aren't checked for it.
    expect(_.keys(run(post, { code: 400 }).failed).concat(run(post, { code: 400 }).passed))
      .to.not.include(header('X-Request-Id'));
    expect(run(post, { code: 500 }).passed).to.include(header('X-Request-Id'));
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
