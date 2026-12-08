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
    return saves.length ? [
      '',
      '// Contract flow: save values that later requests need.',
      `var contractSaves = ${JSON.stringify(saves)};`,
      'var contractBody;',
      'try { contractBody = pm.response.json(); } catch (e) { contractBody = undefined; }',
      'contractSaves.forEach(function (save) {',
      '  if (!(pm.response.code >= 200 && pm.response.code < 300)) { return; }',
      '  var value = require("lodash").get(contractBody, save.path);',
      '',
      '  pm.test("Request | Saved " + save.variable + " from the response", function () {',
      '    pm.expect(value, save.path + " not found in response").to.not.be.undefined;',
      '  });',
      '  if (value !== undefined && value !== null) { pm.collectionVariables.set(save.variable, value); }',
      '});'
    ] : [];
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
   * @param {Object[]} keys - { in: query|header, name, label } or { in: 'body', path: [field, ...], label }
   * @returns {String[]} exec lines
   */
  rejectMissingKeys: (keys) => {
    return keys.length ? [
      '',
      '// Each required key left out once: this request sent again without it, one after another.',
      `var contractKeys = ${JSON.stringify(keys)};`,
      'var contractSent = pm.request.toJSON();',
      'var contractSucceeded = pm.response.code >= 200 && pm.response.code < 300;',
      'var contractIs = function (entry, name, ignoreCase) {',
      '  return !entry.disabled && (ignoreCase ? entry.key.toLowerCase() === name.toLowerCase() : entry.key === name);',
      '};',
      '// The request without the key, or undefined when it doesn\'t send it.',
      'var contractWithout = function (key) {',
      '  var url = new (require("postman-collection").Url)(pm.request.url.toString()),',
      '    header = (contractSent.header || []).filter(function (entry) {',
      '      return !entry.disabled && !/^(content-length|host|postman-token)$/i.test(entry.key);',
      '    }),',
      '    body = contractSent.body && JSON.parse(JSON.stringify(contractSent.body)),',
      '    field = key.path && key.path[key.path.length - 1],',
      '    sent = false,',
      '    json,',
      '    parent;',
      '',
      '  if (key.in === "query") {',
      '    sent = url.query.count();',
      '    url.query.remove(function (entry) { return contractIs(entry, key.name); });',
      '    sent = sent !== url.query.count();',
      '  }',
      '  else if (key.in === "header") {',
      '    sent = header.some(function (entry) { return contractIs(entry, key.name, true); });',
      '    header = header.filter(function (entry) { return !contractIs(entry, key.name, true); });',
      '  }',
      '  else if (body && (body.mode === "urlencoded" || body.mode === "formdata")) {',
      '    sent = key.path.length === 1 && (body[body.mode] || []).some(function (entry) {',
      '      return contractIs(entry, field);',
      '    });',
      '    body[body.mode] = (body[body.mode] || []).filter(function (entry) { return !contractIs(entry, field); });',
      '  }',
      '  else if (body && body.mode === "raw") {',
      '    try { json = JSON.parse(body.raw); } catch (e) { json = undefined; }',
      '    parent = key.path.length > 1 ? require("lodash").get(json, key.path.slice(0, -1)) : json;',
      '    sent = Boolean(parent) && typeof parent === "object" && !Array.isArray(parent) &&',
      '      Object.prototype.hasOwnProperty.call(parent, field);',
      '    if (sent) {',
      '      delete parent[field];',
      '      body.raw = JSON.stringify(json, null, 2);',
      '    }',
      '  }',
      '',
      '  return sent ? { method: contractSent.method, url: url.toString(), header: header, body: body } : undefined;',
      '};',
      'var contractCheck = function (index) {',
      '  var key = contractKeys[index];',
      '',
      '  if (!key) { return; }',
      '  var name = "Request | Rejects a missing " + key.label + " (4xx, not 401/403)",',
      '    variant = contractSucceeded ? contractWithout(key) : undefined;',
      '',
      '  if (!variant) {',
      '    pm.test.skip(name, function () {});',
      '',
      '    return contractCheck(index + 1);',
      '  }',
      '  pm.sendRequest(variant, function (error, response) {',
      '    pm.test(name, function () {',
      '      if (error) { pm.expect.fail("the request failed: " + error.message); }',
      '      var code = response.code,',
      '        received = "received " + code + " " + response.status + ": " +',
      '          response.text().replace(/\\s+/g, " ").slice(0, 300);',
      '',
      '      if (code === 401 || code === 403) {',
      '        pm.expect.fail("rejected for auth (" + code + "), not for the missing key; check the credentials: " +',
      '          received);',
      '      }',
      '      if (code >= 200 && code < 300) { pm.expect.fail("accepted without " + key.label + ": " + received); }',
      '      pm.expect(code, received).to.be.within(400, 499);',
      '    });',
      '    contractCheck(index + 1);',
      '  });',
      '};',
      'contractCheck(0);'
    ] : [];
  }
};
