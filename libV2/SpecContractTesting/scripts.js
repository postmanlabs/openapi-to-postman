// Postman script bodies (`exec` line arrays) used by the contract flows.

// Assertion message with what came back: "received 422 Unprocessable Entity: {"error":...}".
const RECEIVED = '"received " + pm.response.code + " " + pm.response.status + ": " + ' +
  'pm.response.text().replace(/\\s+/g, " ").slice(0, 300)';

module.exports = {
  // Lines that open and close every generated script. A caller that saves the collection replaces only what's
  // between them, so code a user adds outside them is kept.
  // Callers match the start by this prefix, so the explanation after it can change.
  BLOCK_START: '// BEGIN postman spec contract-test',
  BLOCK_END: '// END postman spec contract-test',

  /**
   * Wraps generated script lines in the marker block.
   *
   * @param {String[]} exec - exec lines
   * @returns {String[]} exec lines, or none for an empty script
   */
  generatedBlock: (exec) => {
    return exec.length ? [
      `${module.exports.BLOCK_START} (auto-generated: anything between these lines is rewritten on every run)`,
      '// Add your code outside this block.'
    ].concat(exec, [module.exports.BLOCK_END]) : [];
  },

  /**
   * Collection-level pre-request, so it runs before each request's own scripts: a value set in the
   * environment replaces every value the request sends whose name is exactly the variable's: path
   * variables, enabled query parameters and headers, form fields, and JSON body fields at any depth (keeping
   * numbers, booleans and JSON values typed). Empty environment values replace nothing.
   */
  overrideFromEnvironment: [
    '// Contract tests: a value set in the environment replaces every value with exactly that name.',
    'var contractOverride = function (name) {',
    '  var value = pm.environment.get(name);',
    '',
    '  return value === undefined || value === null || value === "" ? undefined : String(value);',
    '};',
    'var contractReplace = function (entry) {',
    '  var value = entry.disabled ? undefined : contractOverride(entry.key);',
    '',
    '  if (value !== undefined) { entry.value = value; }',
    '};',
    'pm.request.url.variables.each(function (variable) {',
    '  var value = contractOverride(variable.key);',
    '',
    '  if (value !== undefined) { variable.set(value); }',
    '});',
    'pm.request.url.query.each(contractReplace);',
    'pm.request.headers.each(contractReplace);',
    'var contractBody = pm.request.body;',
    '',
    'if (contractBody && (contractBody.mode === "urlencoded" || contractBody.mode === "formdata")) {',
    '  contractBody[contractBody.mode].each(contractReplace);',
    '}',
    'if (contractBody && contractBody.mode === "raw" && contractBody.raw) {',
    '  var contractReplaced = false,',
    '    contractJson;',
    '  // Placeholders for non-string values are unquoted: quote them so the body parses.',
    '  var contractRaw = contractBody.raw.replace(/([:\\[,]\\s*)\\{\\{([^{}]+)\\}\\}/g, function (match, before, name) {',
    '    return before + JSON.stringify("__contract_var__" + name);',
    '  });',
    '  var contractTyped = function (current, value) {',
    '    var unquoted = typeof current === "string" && current.indexOf("__contract_var__") === 0;',
    '',
    '    if (unquoted || (current !== null && typeof current === "object")) {',
    '      try { return JSON.parse(value); } catch (e) { return value; }',
    '    }',
    '    if (typeof current === "number" && value.trim() !== "" && !isNaN(Number(value))) { return Number(value); }',
    '    if (typeof current === "boolean" && (value === "true" || value === "false")) { return value === "true"; }',
    '',
    '    return value;',
    '  };',
    '  var contractWalk = function (node) {',
    '    if (Array.isArray(node)) { return node.forEach(contractWalk); }',
    '    if (node === null || typeof node !== "object") { return; }',
    '    Object.keys(node).forEach(function (key) {',
    '      var value = contractOverride(key);',
    '',
    '      if (value === undefined) { return contractWalk(node[key]); }',
    '      node[key] = contractTyped(node[key], value);',
    '      contractReplaced = true;',
    '    });',
    '  };',
    '',
    '  try { contractJson = JSON.parse(contractRaw); } catch (e) { contractJson = undefined; }',
    '  contractWalk(contractJson);',
    '  if (contractReplaced) {',
    '    contractBody.update({ mode: "raw", options: contractBody.options,',
    '      raw: JSON.stringify(contractJson, null, 2).replace(/"__contract_var__([^"]+)"/g, "{{$1}}") });',
    '  }',
    '}'
  ],

  /**
   * Pre-request: skip the request when a variable it still uses is empty, e.g. because the request
   * that saves it failed, instead of sending a bogus value. A missing input also fails a test: no
   * earlier failure explains it.
   *
   * @param {Object} needs - variable the request uses -> why it would be empty, shown in the skip message
   * @param {String[]} [inputs] - the variables in `needs` that the caller sets
   * @returns {String[]} exec lines
   */
  guard: (needs, inputs = []) => {
    if (!Object.keys(needs).length) { return []; }

    const failInputs = inputs.length ? [
        `  ${JSON.stringify(inputs)}.filter(function (name) { return contractMissing.indexOf(name) !== -1; })`,
        '    .forEach(function (name) {',
        '      pm.test("Request | " + name + " is set", function () {',
        '        pm.expect.fail(name + " is empty: " + contractNeeds[name]);',
        '      });',
        '    });'
      ] : [];

    return [
      `var contractNeeds = ${JSON.stringify(needs)};`,
      '// An environment override may have replaced a variable; only the ones still in the request matter.',
      'var contractRequest = JSON.stringify(pm.request.toJSON());',
      'var contractMissing = Object.keys(contractNeeds).filter(function (name) {',
      '  var value = pm.variables.get(name);',
      '',
      '  return (value === undefined || value === null || value === "") &&',
      '    contractRequest.indexOf("{{" + name + "}}") !== -1;'
    ].concat(
      [
        '});',
        'if (contractMissing.length) {',
        '  console.warn("Skipping " + pm.info.requestName + ": missing " + contractMissing.map(function (name) {',
        '    return name + " (" + contractNeeds[name] + ")";',
        '  }).join(", "));'
      ],
      failInputs,
      ['  pm.execution.skipRequest();', '}']
    );
  },

  expectSuccess: ['', 'pm.test("Request | Succeeds (2xx)", function () {',
    `  pm.expect(pm.response.code, ${RECEIVED}).to.be.within(200, 299);`, '});'],

  /**
   * Post-response: on any 2xx (a spec may declare several success codes with the same body), save
   * each value from the response body into its collection variable.
   *
   * @param {Object[]} saves - { variable, path }: path is a lodash path into the body
   * @returns {String[]} exec lines
   */
  save: (saves) => {
    return saves.length ? [].concat([
      '',
      '// Values later requests use.',
      '(function () {',
      '  function saveFromResponse (variable, path) {',
      '    var responseBody;',
      '',
      '    try { responseBody = pm.response.json(); } catch (e) { return; }',
      '    var value = require("lodash").get(responseBody, path);',
      '',
      '    if (value !== undefined && value !== null) { pm.collectionVariables.set(variable, value); }',
      '  }',
      '',
      '  if (pm.response.code >= 200 && pm.response.code < 300) {'
    ], saves.map(({ variable, path }) => {
      return `    saveFromResponse(${JSON.stringify(variable)}, ${JSON.stringify(path)});`;
    }), [
      '  }',
      '}());'
    ]) : [];
  },

  /**
   * Post-response on a delete: keep the deleted ids as `deleted_<name>` and clear the originals.
   *
   * @param {String[]} variables - id variables the delete used
   * @returns {String[]} exec lines
   */
  markDeleted: (variables) => {
    return variables.length ? [
      '',
      '// Contract flow: remember deleted ids so the next request can check they are gone.',
      'if (pm.response.code >= 200 && pm.response.code < 300) {',
      `  ${JSON.stringify(variables)}.forEach(function (name) {`,
      '    pm.collectionVariables.set("deleted_" + name, pm.collectionVariables.get(name));',
      '    pm.collectionVariables.unset(name);',
      '  });',
      '}'
    ] : [];
  },

  expectGone: ['', 'pm.test("Request | Deleted resource is gone (404)", function () {',
    `  pm.expect(pm.response.code, ${RECEIVED}).to.equal(404);`, '});'],

  expectNoTokenRejected: ['pm.test("Rejects requests without a token (401/403)", function () {',
    `  pm.expect(pm.response.code, ${RECEIVED}).to.be.oneOf([401, 403]);`, '});'],

  /**
   * Post-response: once this request succeeded, send it again once per required key with that key left out,
   * expecting a 4xx other than 401/403 (an auth rejection says nothing about the key). Each copy is the request
   * as it was sent, so it has the same auth, headers and values, without the headers the runtime computed for
   * it. A check is skipped when this request failed, or no longer sends the key. A create that wrongly
   * succeeds isn't cleaned up.
   *
   * @param {Object[]} keys - { in: query|header, name } or { in: 'body', path: [field, ...] }
   * @returns {String[]} exec lines
   */
  rejectMissingKeys: (keys) => {
    return keys.length ? [].concat([
      '',
      '// Missing-key checks: this request sent again without each required key, expecting a 4xx.',
      '(function () {',
      '  function sentRequest () {',
      '    var sent = pm.request.toJSON();',
      '',
      '    return {',
      '      method: sent.method,',
      '      url: new (require("postman-collection").Url)(pm.request.url.toString()),',
      '      // Without the headers the runtime computed for this request.',
      '      header: (sent.header || []).filter(function (header) {',
      '        return !header.disabled && !/^(content-length|host|postman-token)$/i.test(header.key);',
      '      }),',
      '      body: sent.body',
      '    };',
      '  }',
      '',
      '  // Removes the key from the request; false when the request doesn\'t send it.',
      '  function removeKey (request, key) {',
      '    var isKey = function (entry) {',
      '        var name = key.in === "body" ? key.path[0] : key.name;',
      '',
      '        return !entry.disabled && (key.in === "header" ? entry.key.toLowerCase() === name.toLowerCase() :',
      '          entry.key === name);',
      '      },',
      '      body = request.body,',
      '      count;',
      '',
      '    if (key.in === "query") {',
      '      count = request.url.query.count();',
      '      request.url.query.remove(isKey);',
      '',
      '      return request.url.query.count() < count;',
      '    }',
      '    if (key.in === "header") {',
      '      count = request.header.length;',
      '      request.header = request.header.filter(function (entry) { return !isKey(entry); });',
      '',
      '      return request.header.length < count;',
      '    }',
      '    if (body && (body.mode === "urlencoded" || body.mode === "formdata")) {',
      '      count = (body[body.mode] || []).length;',
      '      body[body.mode] = (body[body.mode] || []).filter(function (entry) { return !isKey(entry); });',
      '',
      '      return key.path.length === 1 && body[body.mode].length < count;',
      '    }',
      '',
      '    var json, parent, field = key.path[key.path.length - 1];',
      '',
      '    try { json = JSON.parse(body.raw); } catch (e) { return false; }',
      '    parent = key.path.length > 1 ? require("lodash").get(json, key.path.slice(0, -1)) : json;',
      '    if (!parent || typeof parent !== "object" || Array.isArray(parent) || !(field in parent)) { return false; }',
      '    delete parent[field];',
      '    body.raw = JSON.stringify(json, null, 2);',
      '',
      '    return true;',
      '  }',
      '',
      '  // Sends this request again without the key, once it succeeded.',
      '  function checkMissingKey (name, key) {',
      '    var request = sentRequest();',
      '',
      '    if (!(pm.response.code >= 200 && pm.response.code < 300) || !removeKey(request, key)) {',
      '      return pm.test.skip(name, function () {});',
      '    }',
      '    request.url = request.url.toString();',
      '    pm.sendRequest(request, function (error, response) {',
      '      pm.test(name, function () {',
      '        pm.expect(error).to.equal(null);',
      '        pm.expect(response.code, "received " + response.code + " " + response.status + ": " +',
      '          response.text().slice(0, 300)).to.be.within(400, 499).and.not.be.oneOf([401, 403]);',
      '      });',
      '    });',
      '  }',
      ''
    ], keys.map((key) => {
      const name = `Request | Should reject without ${key.in} param - ` +
        (key.in === 'body' ? key.path.join('.') : key.name);

      return `  checkMissingKey(${JSON.stringify(name)}, ${JSON.stringify(key)});`;
    }), [
      '}());'
    ]) : [];
  }
};
