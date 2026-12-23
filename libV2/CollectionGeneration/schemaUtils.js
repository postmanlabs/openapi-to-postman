const generateAuthForCollectionFromOpenAPI = require('./helpers/collection/generateAuthForCollectionFromOpenAPI.js');
const utils = require('./utils.js');

const schemaFaker = require('../../assets/json-schema-faker.js'),
  _ = require('lodash'),
  mergeAllOf = require('json-schema-merge-allof'),
  xmlFaker = require('../xmlSchemaFaker.js'),
  URLENCODED = 'application/x-www-form-urlencoded',
  { DEFAULT_RESPONSE_CODE_IN_OAS } = require('../../lib/common/schemaUtilsCommon.js'),
  { isOpenApi32, getDefaultMappingRedirect, getPathItemOperation, formatServerSentEvent,
    getQuerystringMediaType, getQuerystringExamples, expandQuerystringParameter: expandQuerystringSchema } =
    require('../../lib/common/oas32Utils.js'),
  APP_JSON = 'application/json',
  APP_JS = 'application/javascript',
  TEXT_XML = 'text/xml',
  APP_XML = 'application/xml',
  TEXT_PLAIN = 'text/plain',
  TEXT_HTML = 'text/html',
  FORM_DATA = 'multipart/form-data',
  HEADER_TYPE = {
    JSON: 'json',
    XML: 'xml',
    INVALID: 'invalid'
  },
  HEADER_TYPE_PREVIEW_LANGUAGE_MAP = {
    [HEADER_TYPE.JSON]: 'json',
    [HEADER_TYPE.XML]: 'xml'
  },
  // These headers are to be validated explicitly
  // As these are not defined under usual parameters object and need special handling
  IMPLICIT_HEADERS = [
    'content-type', // 'content-type' is defined based on content/media-type of req/res body,
    'accept',
    'authorization'
  ],

  SCHEMA_PROPERTIES_TO_EXCLUDE = [
    'default',
    'enum',
    'pattern'
  ],

  // All formats supported by both ajv and json-schema-faker
  SUPPORTED_FORMATS = [
    'date', 'time', 'date-time',
    'uri', 'uri-reference', 'uri-template',
    'email',
    'hostname',
    'ipv4', 'ipv6',
    'regex',
    'uuid', 'uid',
    'binary',
    'json-pointer',
    'base64',
    'int64', 'int32',
    'float',
    'double',
    'url',
    'http-status-code',
    'byte',
    'password'
  ],

  typesMap = {
    integer: {
      int32: '<integer>',
      int64: '<long>'
    },
    number: {
      float: '<float>',
      double: '<double>'
    },
    string: {
      byte: '<byte>',
      binary: '<binary>',
      date: '<date>',
      'date-time': '<dateTime>',
      password: '<password>'
    },
    boolean: '<boolean>',
    array: '<array>',
    object: '<object>'
  },

  // Maximum size of schema till whch we generate 2 elements per array (50 KB)
  SCHEMA_SIZE_OPTIMIZATION_THRESHOLD = 50 * 1024,

  // Global json-schema-faker array cap applied when no tighter budget is in force.
  DEFAULT_ARRAY_MAX_ITEMS = 20,

  /**
   * json-schema-faker's own defaults for `defaultMinItems` / `defaultMaxItems`, used to restore
   * them after a body-specific fan-out tier. Both are process-wide options: leaving a tier's
   * values in place let them leak into whatever was faked next -- parameters, headers, or the
   * next body -- so what a parameter got depended on which body happened to be faked before it.
   */
  FAKER_DEFAULT_MIN_ITEMS = 2,
  FAKER_DEFAULT_MAX_ITEMS = 2,

  /**
   * Hard ceiling on the length of a single generated request/response body, in characters.
   *
   * V8 cannot represent a string longer than `MAX_STRING_LENGTH` (536,870,888 on 64-bit), so
   * `JSON.stringify` throws `RangeError: Invalid string length` past that point. We stay well
   * below it: a body this large is unusable in a collection anyway.
   */
  MAX_GENERATED_BODY_LENGTH = 100 * 1024 * 1024,

  /**
   * Bodies above this projected length are serialised compactly (no indentation) because
   * indentation can multiply the serialised length several times over. Bodies at or below it
   * take the historical indented path, so ordinary specs are byte-for-byte unchanged.
   */
  COMPACT_SERIALIZATION_THRESHOLD = 8 * 1024 * 1024,

  /**
   * Strings at or below this length are measured with `JSON.stringify`. JSON escaping expands a
   * string by at most six times, so the serialised form stays far below V8's string limit and the
   * call cannot throw; longer strings are measured character by character instead.
   */
  SAFE_NATIVE_STRINGIFY_LENGTH = 8 * 1024 * 1024,

  // Placeholder used in place of a body that breached MAX_GENERATED_BODY_LENGTH.
  ERR_BODY_TOO_LARGE = '<Error: The generated body was too large to be included in the collection>',

  // Upper bound on how many conversion issues we accumulate, so a pathological spec
  // cannot turn the issue list itself into a memory problem.
  MAX_CONVERSION_ISSUES = 1000,

  CONVERSION_ISSUE_TYPES = {
    REQUEST_GENERATION_FAILED: 'REQUEST_GENERATION_FAILED',
    BODY_TOO_LARGE: 'BODY_TOO_LARGE',
    ISSUE_LIMIT_REACHED: 'ISSUE_LIMIT_REACHED'
  },

  PROPERTIES_TO_ASSIGN_ON_CASCADE = ['type', 'nullable', 'properties'],
  crypto = require('crypto'),

  // Key under which an OAS 3.2 `additionalOperations` entry is exposed on the
  // operation view used by resolvePostmanRequest. It can't clash with any Path Item field.
  ADDITIONAL_OPERATION_VIEW_KEY = '__postmanAdditionalOperation',

  /**
   * @param {*} rootObject - the object from which you're trying to read a property
   * @param {*} pathArray - each element in this array a property of the previous object
   * @param {*} defValue - what to return if the required path is not found
   * @returns {*} - required property value
   * @description - this is similar to _.get(rootObject, pathArray.join('.')), but also works for cases where
   * there's a . in the property name
   */
  _getEscaped = (rootObject, pathArray, defValue) => {
    if (!(pathArray instanceof Array)) {
      return null;
    }

    if (rootObject === undefined) {
      return defValue;
    }

    if (_.isEmpty(pathArray)) {
      return rootObject;
    }

    return _getEscaped(rootObject[pathArray.shift()], pathArray, defValue);
  },
  getXmlVersionContent = (bodyContent) => {
    const regExp = new RegExp('([<\\?xml]+[\\s{1,}]+[version="\\d.\\d"]+[\\sencoding="]+.{1,15}"\\?>)');
    let xmlBody = bodyContent;

    if (_.isFunction(bodyContent.match) && !bodyContent.match(regExp)) {
      const versionContent = '<?xml version="1.0" encoding="UTF-8"?>\n';
      xmlBody = versionContent + xmlBody;
    }
    return xmlBody;
  };

// See https://github.com/json-schema-faker/json-schema-faker/tree/master/docs#available-options
schemaFaker.option({
  requiredOnly: false,
  optionalsProbability: 1.0, // always add optional fields
  maxLength: 256,
  minItems: 1, // for arrays
  maxItems: DEFAULT_ARRAY_MAX_ITEMS, // limit on maximum number of items faked for (type: arrray)
  useDefaultValue: true,
  ignoreMissingRefs: true,
  avoidExampleItemsLength: true, // option to avoid validating type array schema example's minItems and maxItems props.
  failOnInvalidFormat: false
});

let QUERYPARAM = 'query',
  // OAS 3.2 introduces `in: 'querystring'` as a Parameter Object location
  // describing the ENTIRE query string with one Schema Object. We expand
  // those parameters into per-property `in: 'query'` synthetic parameters
  // before the standard query-param pipeline runs.
  // See https://spec.openapis.org/oas/v3.2.0.html (Parameter Object).
  QUERYSTRING_PARAM = 'querystring',
  CONVERSION = 'conversion',
  TYPES_GENERATION = 'typesGeneration',
  HEADER = 'header',
  PATHPARAM = 'path',
  SCHEMA_TYPES = {
    array: 'array',
    boolean: 'boolean',
    integer: 'integer',
    number: 'number',
    object: 'object',
    string: 'string'
  },
  SCHEMA_FORMATS = {
    DEFAULT: 'default', // used for non-request-body data and json
    XML: 'xml' // used for request-body XMLs
  },
  REF_STACK_LIMIT = 30,
  ERR_TOO_MANY_LEVELS = '<Error: Too many levels of nesting to fake this schema>',

  /**
  * Changes the {} around scheme and path variables to :variable
  * @param {string} url - the url string
  * @returns {string} string after replacing /{pet}/ with /:pet/
  */
  sanitizeUrl = (url) => {
    // URL should always be string so update value if non-string value is found
    if (typeof url !== 'string') {
      return '';
    }

    // This simply replaces all instances of {text} with {{text}}
    // text cannot have any of these 3 chars: /{}
    // {{text}} will not be converted
    const replacer = function (match, p1, offset, string) {
      if (string[offset - 1] === '{' && string[offset + match.length + 1] !== '}') {
        return match;
      }
      return '{' + p1 + '}';
    };

    url = _.isString(url) ? url.replace(/(\{[^\/\{\}]+\})/g, replacer) : '';

    // converts the following:
    // /{{path}}/{{file}}.{{format}}/{{hello}} => /:path/{{file}}.{{format}}/:hello
    let pathVariables = url.match(/(\/\{\{[^\/\{\}]+\}\})(?=\/|$)/g);

    if (pathVariables) {
      pathVariables.forEach((match) => {
        const replaceWith = match.replace(/{{/g, ':').replace(/}}/g, '');
        url = url.replace(match, replaceWith);
      });
    }

    return url;
  },

  filterCollectionAndPathVariables = (url, pathVariables) => {
    // URL should always be string so update value if non-string value is found
    if (typeof url !== 'string') {
      return '';
    }

    // /:path/{{file}}.{{format}}/:hello => only {{file}} and {{format}} will match
    let variables = url.match(/(\{\{[^\/\{\}]+\}\})/g),
      collectionVariables = [],
      collectionVariableMap = {},
      filteredPathVariables = [];

    _.forEach(variables, (variable) => {
      const collVar = variable.replace(/{{/g, '').replace(/}}/g, '');

      collectionVariableMap[collVar] = true;
    });

    // Filter out variables that are to be added as collection variables
    _.forEach(pathVariables, (pathVariable) => {
      if (collectionVariableMap[pathVariable.key]) {
        collectionVariables.push(_.pick(pathVariable, ['key', 'value']));
      }
      else {
        filteredPathVariables.push(pathVariable);
      }
    });

    return {
      collectionVariables,
      pathVariables: filteredPathVariables
    };
  },

  /**
   * Identifies a server for the `baseUrl*` collection variable registry: its URL (without trailing slash)
   * and its variable defaults, since the same URL template with other defaults resolves differently.
   *
   * @param {Object} server Server object
   * @returns {String} Server key
   */
  getServerKey = (server) => {
    const url = utils.fixPathVariablesInUrl(_.get(server, 'url')).replace(/\/+$/, ''),
      defaults = _.sortBy(_.map(_.get(server, 'variables'), (variable, name) => {
        return [name, String(_.get(variable, 'default') || '')];
      }), _.head);

    return JSON.stringify([url, defaults]);
  },

  resolveBaseUrlForPostmanRequest = (operation, pathItem, context) => {
    let servers = _.get(operation, 'servers'),
      serverObj,
      baseUrl = '{{baseUrl}}',
      pathVariables = [],
      collectionVariables = [];

    if (_.isEmpty(servers)) {
      servers = _.get(pathItem, 'servers');
    }

    serverObj = _.get(servers, '0');

    if (!serverObj) {
      return { collectionVariables, pathVariables, baseUrl, serverObj };
    }

    const registeredServer = _.get(context, ['openapi', 'serverVariableRegistry', getServerKey(serverObj)]);

    if (registeredServer) {
      baseUrl = `{{${registeredServer.key}}}`;
      collectionVariables = _.map(registeredServer.variables, _.clone);

      return { collectionVariables, pathVariables, baseUrl, serverObj };
    }

    // No `baseUrl*` variables were generated for this server (e.g. suggested fixes during validation, where
    // the user's collection doesn't have them), so the server URL is written into the request instead.
    // The request path always starts with `/`, so a trailing slash on the server URL would produce `//`.
    const serverVariables = [];

    baseUrl = sanitizeUrl(serverObj.url).replace(/\/+$/, '');
    _.forOwn(serverObj.variables, (value, key) => {
      serverVariables.push({
        key,
        value: _.get(value, 'default') || ''
      });
    });

    ({ collectionVariables, pathVariables } = filterCollectionAndPathVariables(baseUrl, serverVariables));

    return { collectionVariables, pathVariables, baseUrl, serverObj };
  },

  /**
   * @param {Number} stackLimit - Nesting limit the caller asked for
   * @returns {Number} Effective ref resolution depth
   */
  getRefStackLimit = (stackLimit) => {
    if (typeof stackLimit === 'number' && stackLimit > REF_STACK_LIMIT) {
      return stackLimit;
    }
    return REF_STACK_LIMIT;
  },

  /**
   * Records a non-fatal conversion issue on the shared context so that it can be surfaced
   * in the conversion result instead of being silently swallowed.
   *
   * @param {Object} context - Global context object
   * @param {Object} issue - Issue descriptor ({ type, reason, ... })
   * @returns {void}
   */
  recordConversionIssue = (context, issue) => {
    if (!_.isObject(context)) {
      return;
    }

    if (!_.isArray(context.conversionIssues)) {
      context.conversionIssues = [];
    }

    if (context.conversionIssues.length >= MAX_CONVERSION_ISSUES) {
      /**
       * Replace the last entry with a marker the first time we overflow, so a caller can tell
       * "this many failed" from "at least this many failed".
       */
      const last = context.conversionIssues[MAX_CONVERSION_ISSUES - 1];

      if (!last || last.type !== CONVERSION_ISSUE_TYPES.ISSUE_LIMIT_REACHED) {
        context.conversionIssues[MAX_CONVERSION_ISSUES - 1] = {
          type: CONVERSION_ISSUE_TYPES.ISSUE_LIMIT_REACHED,
          reason: 'More than ' + MAX_CONVERSION_ISSUES + ' issues were found; the rest are not listed.'
        };
      }

      return;
    }

    context.conversionIssues.push(Object.assign({}, context.currentOperation, issue));
  },

  /**
   * Computes the length `JSON.stringify(value)` would produce for a string, without building it.
   *
   * A string leaf can on its own be long enough that serialising it overflows V8's string limit,
   * and JSON escaping only makes it longer (a control character costs six characters as `\u00xx`).
   * Measuring by character code keeps the check allocation free, so the measurement itself cannot
   * throw the `RangeError` it exists to predict.
   *
   * @param {String} value - String about to be serialised
   * @returns {Number} Length `JSON.stringify(value)` would return
   */
  measureJsonStringLength = (value) => {
    // Escaping expands a string by at most 6x, so below this length the serialised form is
    // nowhere near V8's limit and the native call cannot throw. It is also much faster, which
    // matters because every object key comes through here.
    if (value.length <= SAFE_NATIVE_STRINGIFY_LENGTH) {
      return JSON.stringify(value).length;
    }

    let total = 2; // surrounding quotes

    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);

      // `"` and `\` take a backslash, as do the five characters with short escapes.
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 ||
        code === 0x0a || code === 0x0c || code === 0x0d) {
        total += 2;
      }
      else if (code < 0x20) {
        total += 6; // \u00xx
      }
      else if (code >= 0xd800 && code <= 0xdbff) {
        // High surrogate. Paired with a low surrogate it serialises as the two code units it
        // already is; unpaired it is escaped as `\udXXX`.
        const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;

        if (next >= 0xdc00 && next <= 0xdfff) {
          total += 2;
          index++;
        }
        else {
          total += 6;
        }
      }
      else if (code >= 0xdc00 && code <= 0xdfff) {
        total += 6; // lone low surrogate
      }
      else {
        total += 1;
      }
    }

    return total;
  },

  /**
   * Computes what `JSON.stringify` would produce for `value`, both compactly and indented, in a
   * single walk. Bails out as soon as the compact total passes `budget`, because that alone
   * decides whether the body is served at all.
   *
   * This lets callers apply a size budget *before* attempting the serialisation, instead of
   * discovering the problem as a `RangeError` thrown from deep inside `JSON.stringify`.
   *
   * @param {*} value - Value that is about to be serialised
   * @param {Number} budget - Compact length past which the exact totals stop mattering
   * @param {Number} indentLength - Width of one indentation level
   * @returns {Object} `compact` and `indented` lengths
   */
  measureJson = (value, budget, indentLength) => {
    let compact = 0,
      // Everything indentation adds on top of the compact form: the newlines, the leading
      // indent on each member or element, and the space after each object key's colon.
      surcharge = 0;

    // Depths are tracked alongside the values rather than as objects on the stack, because
    // indentation cost depends on how deeply nested each value is.
    const stack = [value],
      depths = [0],
      measureIndent = indentLength > 0;

    while (stack.length > 0) {
      if (compact > budget) {
        break;
      }

      const current = stack.pop(),
        depth = depths.pop(),
        type = typeof current;

      if (current === null) {
        compact += 4; // null
        continue;
      }

      if (type === 'string') {
        compact += measureJsonStringLength(current);
        continue;
      }

      if (type === 'number') {
        compact += Number.isFinite(current) ? String(current).length : 4;
        continue;
      }

      if (type === 'boolean') {
        compact += current ? 4 : 5;
        continue;
      }

      // undefined / function / symbol serialise as `null` inside an array and are dropped as
      // object members (handled below), anything exotic is counted as a short literal.
      if (type !== 'object') {
        compact += 4;
        continue;
      }

      // Dates and anything else with a custom serialisation are small leaves - measure directly.
      // `JSON.stringify` already returns the quoted JSON literal here, so its length is the
      // serialised length; a `toJSON` returning `undefined` makes the member disappear instead.
      if (_.isFunction(current.toJSON)) {
        const serialised = JSON.stringify(current);

        compact += _.isUndefined(serialised) ? 0 : serialised.length;
        continue;
      }

      if (_.isArray(current)) {
        if (current.length === 0) {
          compact += 2; // [] is unchanged by indentation
          continue;
        }

        compact += 2 + (current.length - 1); // brackets + separating commas

        if (measureIndent) {
          // A newline and one indent per element, plus the newline and indent before `]`.
          surcharge += current.length * (1 + indentLength * (depth + 1)) + 1 + indentLength * depth;
        }

        for (let index = 0; index < current.length; index++) {
          stack.push(current[index]);
          depths.push(depth + 1);
        }

        continue;
      }

      const keys = Object.keys(current);
      let members = 0;

      compact += 2; // braces

      for (let index = 0; index < keys.length; index++) {
        const memberValue = current[keys[index]],
          memberType = typeof memberValue;

        if (memberType === 'undefined' || memberType === 'function' || memberType === 'symbol') {
          continue;
        }

        members++;
        compact += measureJsonStringLength(keys[index]) + 1; // "key":
        stack.push(memberValue);
        depths.push(depth + 1);
      }

      compact += Math.max(members - 1, 0); // separating commas

      if (measureIndent && members > 0) {
        // A newline, one indent and the space after each colon, plus the newline and indent
        // before `}`.
        surcharge += members * (2 + indentLength * (depth + 1)) + 1 + indentLength * depth;
      }
    }

    return { compact: compact, indented: compact + surcharge };
  },

  /**
   * Length `JSON.stringify` would produce for `value`, compact when `indentLength` is 0.
   *
   * @param {*} value - Value that is about to be serialised
   * @param {Number} budget - Compact length past which the exact total stops mattering
   * @param {Number} indentLength - Width of one indentation level; 0 measures the compact form
   * @returns {Number} Serialised length, or some value greater than `budget`
   */
  measureJsonLength = (value, budget, indentLength = 0) => {
    const measured = measureJson(value, budget, indentLength);

    return indentLength > 0 ? measured.indented : measured.compact;
  },

  /**
   * Serialises a generated body, applying MAX_GENERATED_BODY_LENGTH as a hard ceiling.
   *
   * The budget is evaluated from the already generated object, before any `JSON.stringify` call,
   * so an oversized body yields a clear sentinel rather than a `RangeError`.
   *
   * @param {Object} context - Global context object
   * @param {*} bodyData - Generated body
   * @param {String} indentCharacter - Indentation to apply
   * @param {Object} issueMeta - Extra metadata recorded if the body is dropped
   * @returns {String|undefined} Serialised body
   */
  serialiseGeneratedBody = (context, bodyData, indentCharacter, issueMeta = {}) => {
    const tooLarge = (length) => {
      recordConversionIssue(context, Object.assign({
        type: CONVERSION_ISSUE_TYPES.BODY_TOO_LARGE,
        reason: 'Generated body of ' + length + ' characters exceeded the maximum ' +
          'supported body size of ' + MAX_GENERATED_BODY_LENGTH + ' characters and was omitted.',
        generatedBodyLength: length,
        maxBodyLength: MAX_GENERATED_BODY_LENGTH
      }, issueMeta));

      return ERR_BODY_TOO_LARGE;
    };

    // Raw bodies - XML, and text examples taken verbatim from the spec - are already strings and
    // are never serialised below, so the ceiling has to be applied to them here too.
    if (!_.isObject(bodyData) && _.isFunction(_.get(bodyData, 'toString'))) {
      const rawBody = bodyData.toString();

      return rawBody.length > MAX_GENERATED_BODY_LENGTH ? tooLarge(rawBody.length) : rawBody;
    }

    const indentLength = _.isString(indentCharacter) ? indentCharacter.length : 0,
      // Both forms come out of one walk; the indented length is what the ceiling has to be
      // judged against when we are about to indent.
      projected = measureJson(bodyData, MAX_GENERATED_BODY_LENGTH, indentLength);

    if (projected.compact > MAX_GENERATED_BODY_LENGTH) {
      return tooLarge(projected.compact);
    }

    // Indentation can multiply the serialised length several times over, so anything already
    // this large is serialised compactly. Everything below the threshold - i.e. every body an
    // ordinary spec produces - takes the original indented path untouched.
    if (projected.compact > COMPACT_SERIALIZATION_THRESHOLD) {
      return JSON.stringify(bodyData);
    }

    // Indenting a deeply nested body can cost tens of times its compact length, so a body that
    // is comfortably small compactly can still breach the ceiling once indented. Dropping the
    // indentation is safe here: the compact form is known to be under the compact threshold.
    if (projected.indented > MAX_GENERATED_BODY_LENGTH) {
      return JSON.stringify(bodyData);
    }

    return JSON.stringify(bodyData, null, indentCharacter);
  },

  /**
   * Resets cache storing readOnly and writeOnly property map.
   *
   * @param {Object} context - Global context object
   * @returns {void}
   */
  resetReadWritePropCache = (context) => {
    context.readOnlyPropCache = {};
    context.writeOnlyPropCache = {};
  },

  /**
   * Merges provided readOnly writeOnly properties cache with existing cache present in context
   *
   * @param {Object} context - Global context object
   * @param {Object} readOnlyPropCache - readOnly properties cache to be merged
   * @param {Object} writeOnlyPropCache - writeOnly properties cache to be merged
   * @param {Object} currentPath - Current path (json-pointer) being resolved relative to original schema
   * @returns {void}
   */
  mergeReadWritePropCache = (context, readOnlyPropCache, writeOnlyPropCache, currentPath = '') => {
    _.forOwn(readOnlyPropCache, (value, key) => {
      context.readOnlyPropCache[utils.mergeJsonPath(currentPath, key)] = true;
    });

    _.forOwn(writeOnlyPropCache, (value, key) => {
      context.writeOnlyPropCache[utils.mergeJsonPath(currentPath, key)] = true;
    });
  },

  /**
   * Normalises the seenRef argument of the public resolveSchema() into a Set.
   *
   * Internally seenRef is a Set maintained with add-before-recurse / delete-after-return, but the
   * parameter used to be a plain string -> bool map, so one may still be handed in from outside.
   *
   * @param {Object|Set} seenRef - References already seen, as a Set or as a legacy map
   * @returns {Set} Set of seen references
   */
  toSeenRefSet = (seenRef) => {
    if (seenRef instanceof Set) {
      return seenRef;
    }

    return new Set(_.isObject(seenRef) ? _.keys(seenRef) : []);
  },

  /**
   * Looks up a $ref directly in `context.specComponents` without going
   * through the schema cache. Used by OAS 3.2 features that need to read
   * raw spec metadata (e.g. `discriminator.defaultMapping`) which can be
   * stripped from cached resolutions during composite-schema flattening.
   * Returns `undefined` when the path can't be resolved -- callers must
   * tolerate that.
   *
   * @param {Object} context - Global context object
   * @param {String} $ref - Ref that is to be resolved
   * @returns {Object|undefined} The raw schema fragment from the spec
   */
  lookupSchemaInSpecComponents = (context, $ref) => {
    const { specComponents } = context;
    if (typeof $ref !== 'string' || !_.isObject(specComponents)) {
      return undefined;
    }
    const splitRef = $ref.split('/');
    if (splitRef.length < 4) {
      return undefined;
    }
    const decoded = splitRef.slice(1).map((elem) => {
      return decodeURIComponent(elem.replace(/~1/g, '/').replace(/~0/g, '~'));
    });
    return _getEscaped(specComponents, decoded);
  },

  /**
   * Resolve a given ref from the schema
   * @param {Object} context - Global context object
   * @param {Object} $ref - Ref that is to be resolved
   * @param {Number} stackDepth - Depth of the current stack for Ref resolution
   * @param {Set} seenRef - Set of references seen on the current resolution path
   *
   * @returns {Object} Returns the object that satisfies the schema
   */
  // seenRef is a Set (path-scoped cycle detection, no clone per branch); the ref-stack
  // limit now comes from the whole options object so the governor can lower it.
  resolveRefFromSchema = (context, $ref, stackDepth = 0, seenRef = new Set()) => {
    const { specComponents } = context,
      { stackLimit } = context.computedOptions;

    context.schemaCache = context.schemaCache || {};

    if (stackDepth >= getRefStackLimit(stackLimit)) {
      return { value: ERR_TOO_MANY_LEVELS };
    }

    stackDepth++;

    /**
     * `seenRef` is deliberately NOT mutated here. The mark for `$ref` is only ever consumed by
     * the nested resolution at the bottom of this function, which gets its own branch-scoped
     * copy -- exactly what the `_.cloneDeep(seenRef)` that used to be passed down provided.
     * Leaving the caller's set untouched is what lets it be shared instead of cloned.
     */

    if (context.schemaCache[$ref]) {
      // Also merge readOnly and writeOnly prop cache from schemaCache to global context cache
      mergeReadWritePropCache(context, context.schemaCache[$ref].readOnlyPropCache,
        context.schemaCache[$ref].writeOnlyPropCache);

      return context.schemaCache[$ref].schema;
    }

    if (!_.isFunction($ref.split)) {
      return { value: `reference ${$ref} not found in the OpenAPI spec` };
    }

    let splitRef = $ref.split('/'),
      resolvedSchema;

    // .split should return [#, components, schemas, schemaName]
    // So length should atleast be 4
    if (splitRef.length < 4) {
      // not throwing an error. We didn't find the reference - generate a dummy value
      return { value: `reference ${$ref} not found in the OpenAPI spec` };
    }

    // something like #/components/schemas/PaginationEnvelope/properties/page
    // will be resolved - we don't care about anything before the components part
    // splitRef.slice(1) will return ['components', 'schemas', 'PaginationEnvelope', 'properties', 'page']
    // not using _.get here because that fails if there's a . in the property name (Pagination.Envelope, for example)
    splitRef = splitRef.slice(1).map((elem) => {
      // https://swagger.io/docs/specification/using-ref#escape
      // since / is the default delimiter, slashes are escaped with ~1
      return decodeURIComponent(
        elem
          .replace(/~1/g, '/')
          .replace(/~0/g, '~')
      );
    });

    resolvedSchema = _getEscaped(specComponents, splitRef);

    if (resolvedSchema === undefined) {
      return { value: 'reference ' + $ref + ' not found in the OpenAPI spec' };
    }

    if (_.get(resolvedSchema, '$ref')) {
      // Branch-scoped copy, taken only on this rare nested-$ref path
      const branchSeenRef = new Set(seenRef);

      branchSeenRef.add($ref);

      if (branchSeenRef.has(resolvedSchema.$ref)) {
        return {
          value: '<Circular reference to ' + resolvedSchema.$ref + ' detected>'
        };
      }
      return resolveRefFromSchema(context, resolvedSchema.$ref, stackDepth, branchSeenRef);
    }

    return resolvedSchema;
  },

  /**
   * Resolve a given ref from an example
   * @param {Object} context - Global context object
   * @param {Object} $ref - Ref that is to be resolved
   * @param {Number} stackDepth - Depth of the current stack for Ref resolution
   * @param {Set} seenRef - Set of references seen on the current resolution path
   *
   * @returns {Object} Returns the object that satisfies the schema
   */
  // seenRef is a Set (path-scoped cycle detection, no clone per branch); the ref-stack
  // limit now comes from the whole options object so the governor can lower it.
  resolveRefForExamples = (context, $ref, stackDepth = 0, seenRef = new Set()) => {
    const { specComponents } = context,
      { stackLimit } = context.computedOptions;

    if (stackDepth >= getRefStackLimit(stackLimit)) {
      return { value: ERR_TOO_MANY_LEVELS };
    }

    stackDepth++;

    // See the note in resolveRefFromSchema: the caller's set is left untouched.

    if (context.schemaCache[$ref]) {
      // Also merge readOnly and writeOnly prop cache from schemaCache to global context cache
      mergeReadWritePropCache(context, context.schemaCache[$ref].readOnlyPropCache,
        context.schemaCache[$ref].writeOnlyPropCache);

      return context.schemaCache[$ref].schema;
    }

    if (!_.isFunction($ref.split)) {
      return { value: `reference ${schema.$ref} not found in the OpenAPI spec` };
    }

    let splitRef = $ref.split('/'),
      resolvedExample;

    // .split should return [#, components, schemas, schemaName]
    // So length should atleast be 4
    if (splitRef.length < 4) {
      // not throwing an error. We didn't find the reference - generate a dummy value
      return { value: `reference ${$ref} not found in the OpenAPI spec` };
    }

    // something like #/components/schemas/PaginationEnvelope/properties/page
    // will be resolved - we don't care about anything before the components part
    // splitRef.slice(1) will return ['components', 'schemas', 'PaginationEnvelope', 'properties', 'page']
    // not using _.get here because that fails if there's a . in the property name (Pagination.Envelope, for example)
    splitRef = splitRef.slice(1).map((elem) => {
      // https://swagger.io/docs/specification/using-ref#escape
      // since / is the default delimiter, slashes are escaped with ~1
      return decodeURIComponent(
        elem
          .replace(/~1/g, '/')
          .replace(/~0/g, '~')
      );
    });

    resolvedExample = _getEscaped(specComponents, splitRef);

    if (resolvedExample === undefined) {
      return { value: 'reference ' + $ref + ' not found in the OpenAPI spec' };
    }

    if (_.has(resolvedExample, '$ref')) {
      // Branch-scoped copy, taken only on this rare nested-$ref path
      const branchSeenRef = new Set(seenRef);

      branchSeenRef.add($ref);

      if (branchSeenRef.has(resolvedExample.$ref)) {
        return {
          value: `<Circular reference to ${resolvedExample.$ref} detected>`
        };
      }
      return resolveRefFromSchema(context, resolvedExample.$ref, stackDepth, branchSeenRef);
    }

    // Add the resolved schema to the global schema cache
    context.schemaCache[$ref] = {
      schema: resolvedExample,
      readOnlyPropCache: {},
      writeOnlyPropCache: {}
    };

    return resolvedExample;
  },

  resolveExampleData = (context, exampleData) => {
    if (_.has(exampleData, '$ref')) {
      const resolvedRef = resolveRefForExamples(context, exampleData.$ref);
      exampleData = resolveExampleData(context, resolvedRef);
    }
    else if (typeof exampleData === 'object') {
      _.forOwn(exampleData, (data, key) => {
        exampleData[key] = resolveExampleData(context, data);
      });
    }

    return exampleData;
  },

  /**
   * returns first example in the input map
   * @param {Object} context - Global context object
   * @param {Object} exampleObj - Object defined in the schema
   * @returns {*} first example in the input map type
   */
  getExampleData = (context, exampleObj) => {
    let example = {},
      exampleKey;

    if (!exampleObj || typeof exampleObj !== 'object') {
      return '';
    }

    exampleKey = Object.keys(exampleObj)[0];
    example = exampleObj[exampleKey];

    if (example && example.$ref) {
      example = resolveExampleData(context, example);
    }

    if (_.get(example, 'value')) {
      example = resolveExampleData(context, example.value);
    }

    return example;
  },

  /**
   * Handle resolution of allOf property of schema
   *
   * @param {Object} context - Global context object
   * @param {Object} schema - Schema to be resolved
   * @param {Number} [stack] - Current recursion depth
   * @param {*} resolveFor - resolve refs for flow validation/conversion (value to be one of VALIDATION/CONVERSION)
   * @param {Set} seenRef - Set of references seen on the current resolution path
   * @param {String} currentPath - Current path (json-pointer) being resolved relative to original schema
   *
   * @returns {Object} Resolved schema
   */
  resolveAllOfSchema = (context, schema, stack = 0, resolveFor = CONVERSION, seenRef = new Set(),
    currentPath = '') => {
    /*
      For TYPES_GENERATION, we do not want to merge the allOf schemas
      instead we want to keep them separate so that we can generate types like:
      allOf: [
        { $ref: '#/components/schemas/User' },
        {
          type: 'object',
          properties: {
            timestamp: { type: 'string', format: 'date-time' }
          }
        }
      ]
      If we merge the schemas, we will loose the information that the schema was
      a combination of multiple schemas
    */
    if (resolveFor === TYPES_GENERATION) {
      const result = {
        allOf: _.map(schema.allOf, (schema) => {
          // eslint-disable-next-line no-use-before-define
          return _resolveSchema(context, schema, stack, resolveFor, seenRef, currentPath);
        })
      };
      if (schema.title !== undefined) {
        result.title = schema.title;
      }
      if (schema.description !== undefined) {
        result.description = schema.description;
      }
      if (schema.example !== undefined) {
        result.example = schema.example;
      }
      return result;
    }

    try {
      return mergeAllOf(_.assign(schema, {
        allOf: _.map(schema.allOf, (schema) => {
          // eslint-disable-next-line no-use-before-define
          return _resolveSchema(context, schema, stack, resolveFor, seenRef, currentPath);
        })
      }), {
        // below option is required to make sure schemas with additionalProperties set to false are resolved correctly
        ignoreAdditionalProperties: true,
        resolvers: {
          // for keywords in OpenAPI schema that are not standard defined JSON schema keywords, use default resolver
          defaultResolver: (compacted) => { return compacted[0]; },
          enum: (values) => {
            return _.uniq(_.concat(...values));
          }
        }
      });
    }
    catch (e) {
      console.warn('Error while resolving allOf schema: ', e);
      return { value: '<Error: Could not resolve allOf schema' };
    }
  },

  /**
   * Escape one token for use in a JSON Pointer.
   *
   * @param {String} token - Token to escape
   * @returns {String} Escaped token
   */
  escapeJsonPointerToken = (token) => {
    return String(token).replace(/~/g, '~0').replace(/\//g, '~1');
  },

  /**
   * Get a deterministic, collision-free name for a definition in one body schema.
   * The complete original ref remains the registry identity; the suffix is only a display name.
   *
   * @param {Object} registry - Per-body definition registry
   * @param {String} ref - Original OpenAPI ref
   * @returns {String} Definition name
   */
  getDefinitionName = (registry, ref) => {
    if (registry.namesByRef.has(ref)) {
      return registry.namesByRef.get(ref);
    }

    const decodedRef = ref.split('/').map((part) => {
      try {
        return decodeURIComponent(part.replace(/~1/g, '/').replace(/~0/g, '~'));
      }
      catch (e) {
        return part;
      }
    });
    let baseName = _.last(decodedRef) || 'Schema',
      name = baseName,
      suffix = 1;

    while (registry.refsByName.has(name) && registry.refsByName.get(name) !== ref) {
      name = `${baseName}_${suffix++}`;
    }

    registry.namesByRef.set(ref, name);
    registry.refsByName.set(name, ref);

    return name;
  },

  /**
   * Get the local URI-fragment pointer for a definition name. The JSON Pointer token is also
   * percent-encoded so that characters such as `%` or `#` resolve to the actual definition key.
   *
   * @param {String} name - Definition name
   * @returns {String} Local definition pointer
   */
  getLocalPointerForName = (name) => {
    return '#/definitions/' + encodeURIComponent(escapeJsonPointerToken(name));
  },

  getLocalRefForType = (registry, ref) => {
    return { $ref: getLocalPointerForName(getDefinitionName(registry, ref)) };
  },

  /**
   * Follow a chain of refs to the schema that the legacy inline resolver would have returned.
   * Aliases are followed in the raw components so that every alias of a target shares the
   * terminal ref as its definition. Shared refs inside the resolved target are intentionally
   * left for the type traversal.
   *
   * @param {Object} context - Type-only conversion context
   * @param {String} ref - Original ref
   * @param {Set} seenRef - Refs on the current alias chain
   * @param {Number} stackDepth - Number of aliases followed so far
   * @returns {Object} Ref chain outcome
   */
  resolveTypeRefChain = (context, ref, seenRef = new Set(), stackDepth = 0) => {
    if (seenRef.has(ref)) {
      return { schema: { value: '<Circular reference to ' + ref + ' detected>' } };
    }

    if (stackDepth >= getRefStackLimit(context.computedOptions.stackLimit)) {
      return { schema: { value: ERR_TOO_MANY_LEVELS } };
    }

    const nextRef = _.get(lookupSchemaInSpecComponents(context, ref), '$ref');

    if (_.isString(nextRef)) {
      const nextSeenRef = new Set(seenRef);
      nextSeenRef.add(ref);

      return resolveTypeRefChain(context, nextRef, nextSeenRef, stackDepth + 1);
    }

    const target = resolveRefFromSchema(context, ref);

    if (_.has(target, 'value')) {
      return { schema: target };
    }

    return { schema: target, ref };
  },

  /**
   * Resolve a given ref from the schema
   *
   * @param {Object} context - Global context
   * @param {Object} schema - Schema that is to be resolved
   * @param {Number} [stack] - Current recursion depth
   * @param {String} resolveFor - For which action this resolution is to be done
   * @param {Set} seenRef - Set of references seen on the current resolution path, maintained with
   *   add-before-recurse / delete-after-return. That gives each branch exactly the path-scoped
   *   visibility a cloned map gave it, without cloning once per branch.
   * @param {String} currentPath - Current path (json-pointer) being resolved relative to original schema
   * @todo: Explore using a directed graph/tree for maintaining seen ref
   *
   * @returns {Object} Returns the object that satisfies the schema
   */
  _resolveSchema = (context, schema, stack = 0, resolveFor = CONVERSION, seenRef = new Set(),
    currentPath = '') => {
    if (!schema) {
      return new Error('Schema is empty');
    }

    const { stackLimit } = context.computedOptions;

    if (stack >= getRefStackLimit(stackLimit)) {
      return { value: ERR_TOO_MANY_LEVELS };
    }

    stack++;

    const compositeKeyword = schema.anyOf ? 'anyOf' : 'oneOf',
      { concreteUtils } = context;

    let compositeSchema = schema.anyOf || schema.oneOf;

    if (compositeSchema) {
      compositeSchema = _.map(compositeSchema, (schemaElement) => {
        const isSchemaFullyResolved = _.get(schemaElement, 'value') === ERR_TOO_MANY_LEVELS &&
          !_.startsWith(_.get(schemaElement, 'value', ''), '<Circular reference to ');

        /**
         * elements of composite schema may not have resolved fully,
         * we want to avoid assigning these properties to schema element in such cases
         */
        PROPERTIES_TO_ASSIGN_ON_CASCADE.forEach((prop) => {
          if (_.isNil(schemaElement[prop]) && !_.isNil(schema[prop]) && isSchemaFullyResolved) {
            schemaElement[prop] = schema[prop];
          }
        });
        return schemaElement;
      });

      if (resolveFor === CONVERSION) {
        // OAS 3.2 introduces `discriminator.defaultMapping` -- a $ref-style
        // pointer to the schema that should be used as the fallback when no
        // explicit discriminator mapping matches. For collection generation
        // there's no concrete discriminator value to dispatch on, so the
        // declared "unknown / catch-all" branch is the most representative
        // shape to fake. Prefer it when present.
        // See https://spec.openapis.org/oas/v3.2.0.html (Discriminator
        // Object, `defaultMapping` field).
        // Redirect is skipped if the target is already being resolved (e.g. a bare component
        // name pointing back to this schema); the first union member is faked instead.
        const defaultMappingRedirect = getDefaultMappingRedirect(schema, isOpenApi32(context.openapi), seenRef);
        if (defaultMappingRedirect) {
          return _resolveSchema(context, { $ref: defaultMappingRedirect }, stack, resolveFor,
            seenRef, currentPath);
        }
        return _resolveSchema(context, compositeSchema[0], stack, resolveFor, seenRef, currentPath);
      }

      const result = {
        [compositeKeyword]: _.map(compositeSchema, (schemaElement, index) => {
          return _resolveSchema(context, schemaElement, stack, resolveFor, seenRef,
            utils.addToJsonPath(currentPath, [compositeKeyword, index]));
        })
      };

      if (schema.title !== undefined) {
        result.title = schema.title;
      }
      if (schema.description !== undefined) {
        result.description = schema.description;
      }
      if (schema.example !== undefined) {
        result.example = schema.example;
      }

      return result;
    }

    if (schema.allOf) {
      return resolveAllOfSchema(context, schema, stack, resolveFor, seenRef, currentPath);
    }

    if (schema.$ref) {
      const schemaRef = schema.$ref;

      if (resolveFor === TYPES_GENERATION && context.typeDefinitions) {
        const outcome = resolveTypeRefChain(context, schemaRef);

        if (_.has(outcome.schema, 'value')) {
          return outcome.schema;
        }

        if (outcome.ref) {
          return getLocalRefForType(context.typeDefinitions, outcome.ref);
        }

        return outcome.schema;
      }

      if (seenRef.has(schemaRef)) {
        return {
          value: '<Circular reference to ' + schemaRef + ' detected>'
        };
      }

      /**
       * Mark this ref for the duration of the branch below and unwind it on the way out, which
       * gives siblings exactly the view a freshly cloned map used to give them. The unwind is in a
       * `finally` so a throw from deeper down (which resolveAllOfSchema catches and continues past)
       * cannot leave a stale mark behind and make a later, legitimate reference look circular.
       */
      seenRef.add(schemaRef);

      try {
        // OAS 3.2: if the referenced schema is a discriminated polymorphic
        // schema with a `defaultMapping` fallback, redirect to that fallback
        // before consulting the cache. The cache may otherwise return a
        // schema that's already been collapsed for `typesGeneration`
        // (oneOf array preserved without `discriminator`), masking the
        // 3.2 fallback intent during a subsequent CONVERSION resolution.
        // We have to peek at the *original* spec rather than the cached
        // resolution because the cached schema may have been stripped of
        // its `discriminator` field by a prior TYPES_GENERATION pass.
        // See https://spec.openapis.org/oas/v3.2.0.html (Discriminator
        // Object, `defaultMapping` field).
        // Same decision as the oneOf/anyOf branch above; seenRef already holds schemaRef here,
        // and the `finally` below unwinds it once the redirected resolution has returned.
        if (resolveFor === CONVERSION && isOpenApi32(context.openapi)) {
          const defaultMappingRedirect = getDefaultMappingRedirect(
            lookupSchemaInSpecComponents(context, schemaRef), true, seenRef);

          if (defaultMappingRedirect) {
            return _resolveSchema(context, { $ref: defaultMappingRedirect }, stack, resolveFor,
              seenRef, currentPath);
          }
        }

        if (context.schemaCache[schemaRef]) {
          // Also merge readOnly and writeOnly prop cache from schemaCache to global context cache
          mergeReadWritePropCache(context, context.schemaCache[schemaRef].readOnlyPropCache,
            context.schemaCache[schemaRef].writeOnlyPropCache, currentPath);

          schema = context.schemaCache[schemaRef].schema;
        }
        else {
          const existingReadPropCache = context.readOnlyPropCache,
            existingWritePropCache = context.writeOnlyPropCache;

          schema = resolveRefFromSchema(context, schemaRef, stack, seenRef);

          /**
           * Reset readOnly and writeOnly prop cache before resolving schema to make sure
           * we have fresh cache for $ref resolution which will be stored as part of schemaCache
           */
          resetReadWritePropCache(context);
          schema = _resolveSchema(context, schema, stack, resolveFor, seenRef, '');

          // Add the resolved schema to the global schema cache
          context.schemaCache[schemaRef] = {
            schema,
            readOnlyPropCache: context.readOnlyPropCache,
            writeOnlyPropCache: context.writeOnlyPropCache
          };

          const newReadPropCache = context.readOnlyPropCache,
            newWritePropCache = context.writeOnlyPropCache;

          // Assign existing readOnly and writeOnly prop cache back to global context cache
          context.readOnlyPropCache = existingReadPropCache;
          context.writeOnlyPropCache = existingWritePropCache;

          // Merge existing and current cache to make sure we have all the properties in cache
          mergeReadWritePropCache(context, newReadPropCache, newWritePropCache, currentPath);
        }
      }
      finally {
        seenRef.delete(schemaRef);
      }

      return schema;
    }

    // Discard format if not supported by both json-schema-faker and ajv or pattern is also defined
    if (!_.includes(SUPPORTED_FORMATS, schema.format) || (schema.pattern && schema.format)) {
      schema.format && (delete schema.format);
    }

    if (
      concreteUtils.compareTypes(schema.type, SCHEMA_TYPES.object) ||
      schema.hasOwnProperty('properties')
    ) {
      let resolvedSchemaProps = {},
        { includeDeprecated } = context.computedOptions;

      // Only process properties if the schema has a properties field
      if (schema.hasOwnProperty('properties')) {
        _.forOwn(schema.properties, (property, propertyName) => {
          // Skip property resolution if it's not schema object
          if (!_.isObject(property)) {
            return;
          }

          if (
            property.format === 'decimal' ||
            property.format === 'byte' ||
            property.format === 'password' ||
            property.format === 'unix-time'
          ) {
            delete property.format;
          }

          // Skip addition of deprecated properties based on provided options
          if (!includeDeprecated && property.deprecated) {
            return;
          }

          const currentPropPath = utils.addToJsonPath(currentPath, ['properties', propertyName]);

          resolvedSchemaProps[propertyName] = _resolveSchema(context, property, stack, resolveFor,
            seenRef, currentPropPath);
        });

        schema.properties = resolvedSchemaProps;
      }

      schema.type = schema.type || SCHEMA_TYPES.object;
    }
    // If schema is of type array
    else if (concreteUtils.compareTypes(schema.type, SCHEMA_TYPES.array) && schema.items) {
      schema.items = _resolveSchema(context, schema.items, stack, resolveFor, seenRef,
        utils.addToJsonPath(currentPath, ['items']));
    }
    // Any properties to ignored should not be available in schema
    else if (_.every(SCHEMA_PROPERTIES_TO_EXCLUDE, (schemaKey) => { return !schema.hasOwnProperty(schemaKey); })) {
      if (schema.hasOwnProperty('type')) {
        let { parametersResolution } = context.computedOptions;

        // Override default value to schema for CONVERSION only for parmeter resolution set to schema
        if ((resolveFor === CONVERSION || resolveFor === TYPES_GENERATION) && parametersResolution === 'schema') {
          if (!schema.hasOwnProperty('format')) {
            schema.default = '<' + schema.type + '>';
          }
          else if (typesMap.hasOwnProperty(schema.type)) {
            schema.default = typesMap[schema.type][schema.format];

            // in case the format is a custom format (email, hostname etc.)
            // https://swagger.io/docs/specification/data-models/data-types/#string
            // eslint-disable-next-line max-depth
            if (!schema.default && schema.format) {
              // Use non defined format only for schema of type string
              schema.default = '<' + (schema.type === SCHEMA_TYPES.string ? schema.format : schema.type) + '>';
            }
          }
          else {
            schema.default = '<' + schema.type + (schema.format ? ('-' + schema.format) : '') + '>';
          }
        }
      }
    }

    if (schema.hasOwnProperty('additionalProperties')) {
      // _.isEmpty check is needed to handle the case where additional properties is set as empty object.
      // which is valid as per OAS and means that additional properties are allowed (i.e it is equivalent to true)
      if (_.isBoolean(schema.additionalProperties) || _.isEmpty(schema.additionalProperties)) {
        schema.additionalProperties = Boolean(schema.additionalProperties);
      }
      else {
        schema.additionalProperties = _resolveSchema(context, schema.additionalProperties, stack, resolveFor,
          seenRef, utils.addToJsonPath(currentPath, ['additionalProperties']));
      }

      schema.type = schema.type || SCHEMA_TYPES.object;
    }

    // propertyNames is only supported from OAS 3.1 (JSON Schema 2020-12) onwards
    if (schema.hasOwnProperty('propertyNames') &&
      !_.includes(['3.1.x', '3.2.x'], _.get(concreteUtils, 'version'))) {
      delete schema.propertyNames;
    }

    // propertyNames can be a boolean (left as is) or a schema that may contain references
    if (_.isPlainObject(schema.propertyNames) && !_.isEmpty(schema.propertyNames)) {
      schema.propertyNames = _resolveSchema(context, schema.propertyNames, stack, resolveFor,
        seenRef, utils.addToJsonPath(currentPath, ['propertyNames']));
    }

    // Resolve refs inside enums to value
    if (schema.hasOwnProperty('enum')) {
      _.forEach(schema.enum, (item, index) => {
        if (item && item.hasOwnProperty('$ref')) {
          schema.enum[index] = resolveRefFromSchema(
            context, item.$ref, stack, seenRef
          );
        }
      });
    }

    // Keep track of readOnly and writeOnly properties to resolve request and responses accordingly later.
    if (schema.readOnly) {
      context.readOnlyPropCache[currentPath] = true;
    }

    if (schema.writeOnly) {
      context.writeOnlyPropCache[currentPath] = true;
    }

    return schema;
  },

  /**
   * Copies map-related keywords (additionalProperties, propertyNames) of an object schema
   * to its processed type details, processing nested schemas recursively.
   *
   * @param {Object} source - The resolved object schema
   * @param {Object} target - The processed schema details to add keywords to
   * @returns {Object} The target with map-related keywords added
   */
  addObjectMapKeywords = (source, target) => {
    if (source.hasOwnProperty('additionalProperties')) {
      target.additionalProperties = _.isBoolean(source.additionalProperties) ?
        source.additionalProperties :
        processSchema(source.additionalProperties); // eslint-disable-line no-use-before-define
    }

    if (_.isBoolean(source.propertyNames)) {
      target.propertyNames = source.propertyNames;
    }
    else if (_.isPlainObject(source.propertyNames)) {
      target.propertyNames = processSchema(source.propertyNames); // eslint-disable-line no-use-before-define
    }

    return target;
  },

  /**
 * Processes and resolves types from Nested JSON schema structure.
 *
 * @param {Object} resolvedSchema - The resolved JSON schema to process for type extraction.
 * @returns {Object} The processed schema details.
 */
  processSchema = (resolvedSchema) => {
    if (resolvedSchema.$ref) {
      return _.assign({}, resolvedSchema);
    }

    if (resolvedSchema.anyOf) {
      return {
        title: resolvedSchema.title,
        description: resolvedSchema.description,
        example: resolvedSchema.example,
        format: resolvedSchema.format,
        anyOf: resolvedSchema.anyOf.map((schema) => {
          return processSchema(schema);
        })
      };
    }

    if (resolvedSchema.oneOf) {
      return {
        title: resolvedSchema.title,
        description: resolvedSchema.description,
        example: resolvedSchema.example,
        format: resolvedSchema.format,
        oneOf: resolvedSchema.oneOf.map((schema) => {
          return processSchema(schema);
        })
      };
    }

    if (resolvedSchema.allOf) {
      return {
        title: resolvedSchema.title,
        description: resolvedSchema.description,
        example: resolvedSchema.example,
        format: resolvedSchema.format,
        allOf: resolvedSchema.allOf.map((schema) => {
          return processSchema(schema);
        })
      };
    }

    if (resolvedSchema.type === 'object') {
      const schemaDetails = {
        description: resolvedSchema.description,
        title: resolvedSchema.title,
        type: resolvedSchema.type,
        example: resolvedSchema.example,
        format: resolvedSchema.format
      };

      // Only include properties if they exist in the original schema
      if (resolvedSchema.hasOwnProperty('properties')) {
        schemaDetails.properties = {};

        for (let [propName, propValue] of Object.entries(resolvedSchema.properties)) {
          // Keep untyped properties (e.g. {} or enum-only) so closed objects still accept them
          if (!propValue.type && !propValue.$ref && !propValue.anyOf && !propValue.oneOf && !propValue.allOf) {
            schemaDetails.properties[propName] = processSchema(propValue);
            continue;
          }
          const propertyDetails = {
            type: propValue.type,
            $ref: propValue.$ref,
            deprecated: propValue.deprecated,
            enum: propValue.enum || undefined,
            minLength: propValue.minLength,
            maxLength: propValue.maxLength,
            minimum: propValue.minimum,
            maximum: propValue.maximum,
            pattern: propValue.pattern,
            example: propValue.example,
            title: propValue.title,
            description: propValue.description,
            format: propValue.format
          };

          if (propValue.anyOf) {
            propertyDetails.anyOf = propValue.anyOf.map((schema) => {
              return processSchema(schema);
            });
          }
          else if (propValue.oneOf) {
            propertyDetails.oneOf = propValue.oneOf.map((schema) => {
              return processSchema(schema);
            });
          }
          else if (propValue.allOf) {
            propertyDetails.allOf = propValue.allOf.map((schema) => {
              return processSchema(schema);
            });
          }
          else if (propValue.properties) {
            let processedProperties = processSchema(propValue);
            propertyDetails.properties = processedProperties.properties;
            // eslint-disable-next-line max-depth
            if (processedProperties.required) {
              propertyDetails.required = processedProperties.required;
            }
          }
          else if (propValue.type === 'array' && propValue.items) {
            propertyDetails.items = processSchema(propValue.items);
          }

          if (propValue.type === 'object') {
            addObjectMapKeywords(propValue, propertyDetails);
          }

          schemaDetails.properties[propName] = propertyDetails;
        }
      }

      if (resolvedSchema.required) {
        schemaDetails.required = resolvedSchema.required;
      }

      return addObjectMapKeywords(resolvedSchema, schemaDetails);
    }
    else if (resolvedSchema.type === 'array' && resolvedSchema.items) {
      const arrayDetails = {
        type: resolvedSchema.type,
        description: resolvedSchema.description,
        title: resolvedSchema.title,
        example: resolvedSchema.example,
        items: processSchema(resolvedSchema.items)
      };
      if (resolvedSchema.minItems !== undefined) { arrayDetails.minItems = resolvedSchema.minItems; }
      if (resolvedSchema.maxItems !== undefined) { arrayDetails.maxItems = resolvedSchema.maxItems; }
      return arrayDetails;
    }
    return {
      type: resolvedSchema.type,
      description: resolvedSchema.description,
      title: resolvedSchema.title,
      example: resolvedSchema.example,
      format: resolvedSchema.format,
      enum: resolvedSchema.enum || undefined,
      minLength: resolvedSchema.minLength,
      maxLength: resolvedSchema.maxLength,
      minimum: resolvedSchema.minimum,
      maximum: resolvedSchema.maximum,
      pattern: resolvedSchema.pattern
    };
  },

  /**
   * Removes properties that reference a readOnly definition from a processed type schema.
   *
   * @param {Object} schema - Processed type schema, modified in place
   * @param {Set} readOnlyPointers - Local pointers of definitions whose root is readOnly
   * @returns {void}
   */
  removeReadOnlyRefProperties = (schema, readOnlyPointers) => {
    if (!_.isPlainObject(schema)) {
      return;
    }

    if (_.isPlainObject(schema.properties)) {
      _.forOwn(schema.properties, (property, propertyName) => {
        if (readOnlyPointers.has(_.get(property, '$ref'))) {
          delete schema.properties[propertyName];
        }
        else {
          removeReadOnlyRefProperties(property, readOnlyPointers);
        }
      });
    }

    _.forEach(['anyOf', 'oneOf', 'allOf'], (keyword) => {
      _.forEach(schema[keyword], (subSchema) => {
        removeReadOnlyRefProperties(subSchema, readOnlyPointers);
      });
    });

    removeReadOnlyRefProperties(schema.items, readOnlyPointers);
    removeReadOnlyRefProperties(schema.additionalProperties, readOnlyPointers);
  },

  /**
   * Project one body schema into type information with local refs and a per-body definition graph.
   * A separate context keeps these ref-bearing intermediates out of the cache used by CONVERSION.
   *
   * @param {Object} context - Global conversion context
   * @param {Object} originalSchema - OpenAPI schema to project
   * @returns {Object} Type schema with root definitions for every reachable ref
   */
  processSchemaWithDefinitions = (context, originalSchema) => {
    const registry = {
        namesByRef: new Map(),
        refsByName: new Map(),
        entriesByRef: new Map()
      },
      typeContext = Object.assign({}, context, {
        schemaCache: {},
        readOnlyPropCache: {},
        writeOnlyPropCache: {},
        specComponents: context.typeSpecComponents || context.specComponents,
        typeDefinitions: registry
      }),
      pendingRefs = [],
      readOnlyPointers = new Set(),
      // eslint-disable-next-line no-use-before-define
      resolvedSchema = resolveSchema(typeContext, _.cloneDeep(originalSchema), {
        resolveFor: TYPES_GENERATION
      });

    let processedSchema;

    if (resolvedSchema.type || resolvedSchema.$ref || resolvedSchema.anyOf || resolvedSchema.oneOf ||
      resolvedSchema.allOf) {
      processedSchema = processSchema(resolvedSchema);
    }

    pendingRefs.push(...registry.namesByRef.keys());

    // Register every name before resolving targets. A later deep-pointer collision must never
    // change a name that was already emitted at an earlier ref occurrence.
    for (const ref of pendingRefs) {
      registry.entriesByRef.set(ref, getDefinitionName(registry, ref));
    }

    for (let index = 0; index < pendingRefs.length; index++) {
      const ref = pendingRefs[index],
        target = resolveRefFromSchema(typeContext, ref),
        // resolveSchema() drops readOnly properties nested in the target, as the legacy inline
        // projection did for every body
        // eslint-disable-next-line no-use-before-define
        resolvedTarget = resolveSchema(typeContext, _.cloneDeep(target), { resolveFor: TYPES_GENERATION }),
        definition = processSchema(resolvedTarget);

      // A readOnly target root can't be unset from within its own definition, so properties
      // that reference it are dropped from the referencing schemas below
      if (typeContext.readOnlyPropCache['']) {
        readOnlyPointers.add(getLocalPointerForName(getDefinitionName(registry, ref)));
      }

      if (resolvedTarget.deprecated !== undefined) {
        definition.deprecated = resolvedTarget.deprecated;
      }

      registry.entriesByRef.set(ref, definition);

      for (const nestedRef of registry.namesByRef.keys()) {
        if (!registry.entriesByRef.has(nestedRef)) {
          registry.entriesByRef.set(nestedRef, getDefinitionName(registry, nestedRef));
          pendingRefs.push(nestedRef);
        }
      }
    }

    // Prototype-free so that a definition named `__proto__` is stored as an own key
    const definitions = Object.create(null);

    for (const ref of pendingRefs) {
      definitions[getDefinitionName(registry, ref)] = registry.entriesByRef.get(ref);
    }

    if (readOnlyPointers.size) {
      removeReadOnlyRefProperties(processedSchema, readOnlyPointers);
      _.forEach(Object.keys(definitions), (name) => {
        removeReadOnlyRefProperties(definitions[name], readOnlyPointers);
      });
    }

    if (processedSchema && !_.isEmpty(definitions)) {
      processedSchema.definitions = definitions;
    }

    return processedSchema;
  },

  /**
   * Wrapper around _resolveSchema which resolves a given schema
   *
   * @param {Object} context - Global context
   * @param {Object} schema - Schema that is to be resolved
   * @param {Object} resolutionMeta - Metadata of resolution taking place
   * @param {Number} resolutionMeta.stack - Current recursion depth
   * @param {String} resolutionMeta.resolveFor - For which action this resolution is to be done
   * @param {Object|Set} resolutionMeta.seenRef - References already seen. A plain string -> bool
   *   map is still accepted for backwards compatibility and converted to a Set.
   * @param {Boolean} resolutionMeta.isResponseSchema - Whether schema is from response or not
   *
   * @returns {Object} Returns the object that satisfies the schema
   */
  resolveSchema = (context, schema,
    { stack = 0, resolveFor = CONVERSION, seenRef, isResponseSchema = false } = {}
  ) => {
    // reset readOnly and writeOnly prop cache before resolving schema to make sure we have fresh cache
    resetReadWritePropCache(context);

    let resolvedSchema = _resolveSchema(context, schema, stack, resolveFor, toSeenRefSet(seenRef));

    /**
     * If readOnly or writeOnly properties are present in the schema, we need to clone original schema first.
     * Because we modify original resolved schema and delete readOnly or writeOnly properties from it
     * depending upon if schema belongs to Request or Response.
     * This is done to avoid modifying original schema object and to keep it intact for future use.
     */
    if (!_.isEmpty(context.readOnlyPropCache) || !_.isEmpty(context.writeOnlyPropCache)) {
      resolvedSchema = _.cloneDeep(resolvedSchema);
    }

    if (isResponseSchema) {
      _.forOwn(context.writeOnlyPropCache, (value, key) => {
        // We need to make sure to remove empty strings via _.compact that are added while forming json-pointer
        _.unset(resolvedSchema, utils.getJsonPathArray(key));
      });
    }
    else {
      _.forOwn(context.readOnlyPropCache, (value, key) => {
        // We need to make sure to remove empty strings via _.compact that are added while forming json-pointer
        _.unset(resolvedSchema, utils.getJsonPathArray(key));
      });
    }

    return resolvedSchema;
  },

  /**
   * Provides information regarding serialisation of param
   *
   * @param {Object} context - Required context from related SchemaPack function
   * @param {Object} param - OpenAPI Parameter object
   * @param {Object} options - Options object
   * @param {Boolean} options.isResponseSchema - Whether schema is from response or not
   * @returns {Object} - Information regarding parameter serialisation. Contains following properties.
   * {
   *  style - style property defined/inferred from schema
   *  explode - explode property defined/inferred from schema
   *  startValue - starting value that is prepended to serialised value
   *  propSeparator - Character that separates two properties or values in serialised string of respective param
   *  keyValueSeparator - Character that separates key from values in serialised string of respective param
   *  isExplodable - whether params can be exploded (serialised value can contain key and value)
   * }
   */
  getParamSerialisationInfo = (context, param, { isResponseSchema = false } = {}) => {
    let paramName = _.get(param, 'name'),
      paramSchema,
      style, // style property defined/inferred from schema
      explode, // explode property defined/inferred from schema
      propSeparator, // separates two properties or values
      keyValueSeparator, // separats key from value
      startValue = '', // starting value that is unique to each style
      // following prop represents whether param can be truly exploded, as for some style even when explode is true,
      // serialisation doesn't separate key-value
      isExplodable;

    // for invalid param object return null
    if (!_.isObject(param)) {
      return {};
    }

    // Resolve the ref and composite schemas
    paramSchema = resolveSchema(context, param.schema, { isResponseSchema });

    isExplodable = paramSchema.type === 'object';

    // decide allowed / default style for respective param location
    switch (param.in) {
      case 'path':
        style = _.includes(['matrix', 'label', 'simple'], param.style) ? param.style : 'simple';
        break;
      case 'query':
        style = _.includes(['form', 'spaceDelimited', 'pipeDelimited', 'deepObject'], param.style) ?
          param.style : 'form';
        break;
      case 'header':
        style = 'simple';
        break;
      default:
        style = 'simple';
        break;
    }

    // decide allowed / default explode property for respective param location
    explode = (_.isBoolean(param.explode) ? param.explode : (_.includes(['form', 'deepObject'], style)));

    // decide explodable params, starting value and separators between key-value and properties for serialisation
    switch (style) {
      case 'matrix':
        isExplodable = paramSchema.type === 'object' || explode;
        startValue = ';' + ((paramSchema.type === 'object' && explode) ? '' : (paramName + '='));
        propSeparator = explode ? ';' : ',';
        keyValueSeparator = explode ? '=' : ',';
        break;
      case 'label':
        startValue = '.';
        propSeparator = '.';
        keyValueSeparator = explode ? '=' : '.';
        break;
      case 'form':
        // for 'form' when explode is true, query is devided into different key-value pairs
        propSeparator = keyValueSeparator = ',';
        break;
      case 'simple':
        propSeparator = ',';
        keyValueSeparator = explode ? '=' : ',';
        break;
      case 'spaceDelimited':
        explode = false;
        propSeparator = keyValueSeparator = '%20';
        break;
      case 'pipeDelimited':
        explode = false;
        propSeparator = keyValueSeparator = '|';
        break;
      case 'deepObject':
        // for 'deepObject' query is devided into different key-value pairs
        explode = true;
        break;
      default:
        break;
    }

    return { style, explode, startValue, propSeparator, keyValueSeparator, isExplodable };
  },

  /**
   *
   * @param {*} input - input string that needs to be hashed
   * @returns {*} sha1 hash of the string
   */
  hash = (input) => {
    return crypto.createHash('sha1').update(input).digest('base64');
  },

  fakeSchema = (context, schema, shouldGenerateFromExample = true) => {
    try {
      let stringifiedSchema = typeof schema === 'object' && (JSON.stringify(schema)),
        key = hash(stringifiedSchema),
        restrictArrayItems = typeof stringifiedSchema === 'string' &&
          (stringifiedSchema.length > SCHEMA_SIZE_OPTIMIZATION_THRESHOLD),
        fakedSchema;

      // unassign potentially larger string data after calculation as not required
      stringifiedSchema = null;

      if (context.schemaFakerCache[key]) {
        return context.schemaFakerCache[key];
      }

      schemaFaker.option({
        useExamplesValue: shouldGenerateFromExample,
        defaultMinItems: restrictArrayItems ? 1 : 2,
        defaultMaxItems: restrictArrayItems ? 1 : 2,

        /**
         * Gated on the same 50 KB threshold as `restrictArrayItems`, which already trades
         * example fidelity for size above that line. Below it, generation is fast and every
         * occurrence of a repeated sub-schema keeps its own independently faked value.
         *
         * IMPORTANT: when this is on, the returned value graph is ALIASED. A sub-schema reached
         * from several places yields the same object in all of them, so mutating a generated
         * body in place would change every occurrence at once. Callers must treat the result as
         * read-only and serialise it, which is all they do today.
         */
        reuseIdenticalSubSchemas: restrictArrayItems
      });

      try {
        fakedSchema = schemaFaker(schema, null, context.schemaValidationCache || {});
      }
      finally {
        /**
         * These are process-wide json-schema-faker options, shared with the V1 conversion path.
         * Restore every one this call set, so they cannot leak into whatever is faked next.
         */
        schemaFaker.option({
          defaultMinItems: FAKER_DEFAULT_MIN_ITEMS,
          defaultMaxItems: FAKER_DEFAULT_MAX_ITEMS,
          reuseIdenticalSubSchemas: false
        });
      }

      context.schemaFakerCache[key] = fakedSchema;

      return fakedSchema;
    }
    catch (error) {
      console.warn(
        'Error faking a schema. Not faking this schema. Schema:', schema,
        'Error', error
      );
      return null;
    }
  },

  /**
   * Resolve value of a given parameter
   *
   * @param {Object} context - Required context from related SchemaPack function
   * @param {Object} param - Parameter that is to be resolved from schema
   * @param {Object} options - Addition options
   * @param {String} options.schemaFormat - Corresponding schema format (can be one of xml/default)
   * @param {Boolean} options.isResponseSchema - Whether schema is from response or not
   * @returns {*} Value of the parameter
   */
  resolveValueOfParameter = (context, param,
    { schemaFormat = SCHEMA_FORMATS.DEFAULT, isResponseSchema = false, exampleKey } = {}
  ) => {
    if (!param || !param.hasOwnProperty('schema')) {
      return '';
    }

    const { indentCharacter } = context.computedOptions,
      resolvedSchema = resolveSchema(context, param.schema, { isResponseSchema }),
      { parametersResolution } = context.computedOptions,
      shouldGenerateFromExample = parametersResolution === 'example',
      hasExample = param.example !== undefined ||
        param.schema.example !== undefined ||
        param.examples !== undefined ||
        param.schema.examples !== undefined;

    if (shouldGenerateFromExample && hasExample) {
      /**
       * Here it could be example or examples (plural)
       * For examples, we'll pick the first example
       *
       * When an `exampleKey` is supplied (multi-example matching-key pairing), we resolve the
       * parameter value with the same fallback precedence used for request bodies:
       *   1. param.examples[exampleKey] (case-insensitive)
       *   2. else param.example (singular)
       *   3. else param.examples[firstKey] (first by key order)
       *   4. else schema-derived default (handled by the faker below)
       */
      let example;

      if (exampleKey !== undefined && _.isObject(param.examples)) {
        const matchedKey = _.findKey(param.examples, (exampleValue, key) => {
          return _.toLower(key) === _.toLower(exampleKey);
        });

        if (matchedKey !== undefined) {
          return getExampleData(context, { [matchedKey]: param.examples[matchedKey] });
        }
      }

      if (param.example !== undefined) {
        example = param.example;
      }
      else if (param.schema.example !== undefined) {
        example = _.has(param.schema.example, 'value') ? param.schema.example.value : param.schema.example;
      }
      else {
        example = getExampleData(context, param.examples || param.schema.examples);
      }

      return example;
    }

    /**
     * State the array bounds explicitly rather than inheriting whatever the last `fakeSchema`
     * call happened to leave behind.
     */
    schemaFaker.option({
      useExamplesValue: true,
      defaultMinItems: FAKER_DEFAULT_MIN_ITEMS,
      defaultMaxItems: FAKER_DEFAULT_MAX_ITEMS,
      maxItems: DEFAULT_ARRAY_MAX_ITEMS
    });

    if (resolvedSchema.properties) {
      // If any property exists with format:binary (and type: string) schemaFaker crashes
      // we just delete based on format=binary
      for (const prop in resolvedSchema.properties) {
        if (resolvedSchema.properties.hasOwnProperty(prop)) {
          if (
            resolvedSchema.properties[prop].format === 'byte' ||
            resolvedSchema.properties[prop].format === 'decimal'
          ) {
            delete resolvedSchema.properties[prop].format;
          }
        }
      }
    }

    try {
      if (schemaFormat === SCHEMA_FORMATS.XML) {
        return xmlFaker(null, resolvedSchema, indentCharacter, parametersResolution);
      }

      // for JSON, the indentCharacter will be applied in the JSON.stringify step later on
      return fakeSchema(context, resolvedSchema, shouldGenerateFromExample);
    }
    catch (e) {
      console.warn(
        'Error faking a schema. Not faking this schema. Schema:', resolvedSchema,
        'Error', e
      );

      return '';
    }
  },

  /**
   * Resolve the url of the Postman request from the operation item
   * @param {Object} operationPath - Exact path of the operation defined in the schema
   * @returns {String} Url of the request
   */
  resolveUrlForPostmanRequest = (operationPath) => {
    return sanitizeUrl(operationPath);
  },

  /**
   * Recursively extracts key-value pair from deep objects.
   *
   * @param {Object} deepObject - Deep object
   * @param {String} objectKey - key associated with deep object
   * @returns {Array} array of param key-value pairs
   */
  extractDeepObjectParams = (deepObject, objectKey) => {
    let extractedParams = [];

    _.keys(deepObject).forEach((key) => {
      let value = deepObject[key];
      if (value && typeof value === 'object') {
        extractedParams = _.concat(extractedParams, extractDeepObjectParams(value, objectKey + '[' + key + ']'));
      }
      else {
        extractedParams.push({ key: objectKey + '[' + key + ']', value });
      }
    });
    return extractedParams;
  },

  /**
   * Gets the description of the parameter.
   * If the parameter is required, it prepends a `(Requried)` before the parameter description
   * If the parameter type is enum, it appends the possible enum values
   * @param {object} context - Global context object controlling behavior
   * @param {object} parameter - input param for which description needs to be returned
   * @returns {string} description of the parameters
   */
  getParameterDescription = (context, parameter) => {
    if (!_.isObject(parameter)) {
      return '';
    }

    const requiredPrefix = (context && !context.enableTypeFetching && parameter.required ? '(Required) ' : ''),
      desc = parameter.description || '';

    let enumDescription = '';
    if (parameter && parameter.schema && parameter.schema.enum && !(context && context.enableTypeFetching)) {
      enumDescription = ' (This can only be one of ' + parameter.schema.enum + ')';
    }

    return requiredPrefix + desc + enumDescription;
  },

  /**
   * Serialise Param based on mentioned style field in schema object
   *
   * @param {Object} context - Global context object
   * @param {Object} param - OpenAPI Parameter object
   * @param {*} paramValue - Value of the parameter
   * @param {Object} options - Additional options for serialisation
   * @param {Boolean} options.isResponseSchema - Whether schema is from response or not
   * @returns {Array} - Array of key-value pairs for the parameter
   */
  serialiseParamsBasedOnStyle = (context, param, paramValue, { isResponseSchema = false } = {}) => {
    const { style, explode, startValue, propSeparator, keyValueSeparator, isExplodable } =
      getParamSerialisationInfo(context, param, { isResponseSchema }),
      { enableOptionalParameters } = context.computedOptions;

    let serialisedValue = '',
      description = getParameterDescription(context, param),
      paramName = _.get(param, 'name'),
      disabled = !enableOptionalParameters && _.get(param, 'required') !== true,
      pmParams = [],
      isNotSerializable = false;

    // decide explodable params, starting value and separators between key-value and properties for serialisation
    // Ref: https://github.com/OAI/OpenAPI-Specification/blob/main/versions/3.0.2.md#style-examples
    switch (style) {
      case 'form':
        if (explode && _.isObject(paramValue)) {
          const isArrayValue = _.isArray(paramValue);

          _.forEach(paramValue, (value, key) => {
            pmParams.push({
              key: isArrayValue ? paramName : key,
              value: (value === undefined ? '' : _.toString(value)),
              description,
              disabled
            });
          });

          return pmParams;
        }

        break;
      case 'deepObject':
        if (_.isObject(paramValue) && !_.isArray(paramValue)) {
          let extractedParams = extractDeepObjectParams(paramValue, paramName);

          _.forEach(extractedParams, (extractedParam) => {
            pmParams.push({
              key: extractedParam.key,
              value: _.toString(extractedParam.value) || '',
              description,
              disabled
            });
          });

          return pmParams;
        }
        else if (_.isArray(paramValue)) {
          isNotSerializable = true;
          pmParams.push({
            key: paramName,
            value: '<Error: Not supported in OAS>',
            disabled
          });
        }

        break;
      default:
        break;
    }

    if (isNotSerializable) {
      return pmParams;
    }

    if (_.isObject(paramValue)) {
      _.forEach(paramValue, (value, key) => {
        // add property separator for all index/keys except first
        !_.isEmpty(serialisedValue) && (serialisedValue += propSeparator);

        // append key for param that can be exploded
        isExplodable && (serialisedValue += (key + keyValueSeparator));
        serialisedValue += (value === undefined ? '' : _.toString(value));
      });
    }
    // for non-object and non-empty value append value as is to string
    else if (!_.isNil(paramValue)) {
      serialisedValue += paramValue;
    }

    // prepend starting value to serialised value (valid for empty value also)
    serialisedValue = startValue + serialisedValue;
    pmParams.push({
      key: paramName,
      value: _.toString(serialisedValue),
      description,
      disabled
    });

    return pmParams;
  },

  getTypeOfContent = (content) => {
    if (_.isArray(content)) {
      return SCHEMA_TYPES.array;
    }

    return typeof content;
  },

  /**
   * Parses media type from given content-type header or media type
   * from content object into type and subtype
   *
   * @param {String} str - string to be parsed
   * @returns {Object} - Parsed media type into type and subtype
   */
  parseMediaType = (str) => {
    let simpleMediaTypeRegExp = /^\s*([^\s\/;]+)\/([^;\s]+)\s*(?:;(.*))?$/,
      match = simpleMediaTypeRegExp.exec(str),
      type = '',
      subtype = '';

    if (match) {
      // as mediatype name are case-insensitive keep it in lower case for uniformity
      type = _.toLower(match[1]);
      subtype = _.toLower(match[2]);
    }

    return { type, subtype };
  },

  /**
  * Get the format of content type header
  * @param {string} cTypeHeader - the content type header string
  * @returns {string} type of content type header
  */
  getHeaderFamily = (cTypeHeader) => {
    let mediaType = parseMediaType(cTypeHeader);

    if (mediaType.type === 'application' &&
      (mediaType.subtype === 'json' || _.endsWith(mediaType.subtype, '+json'))) {
      return HEADER_TYPE.JSON;
    }
    if ((mediaType.type === 'application' || mediaType.type === 'text') &&
      (mediaType.subtype === 'xml' || _.endsWith(mediaType.subtype, '+xml'))) {
      return HEADER_TYPE.XML;
    }
    return HEADER_TYPE.INVALID;
  },

  /**
   * Gets XML Example data in correct format based on schema
   *
   * @param {Object} context - Global context object
   * @param {Object} exampleData - Example data to be used
   * @param {Object} requestBodySchema - Schema of the request body
   * @returns {String} XML Example data
   */
  getXMLExampleData = (context, exampleData, requestBodySchema) => {
    const { parametersResolution, indentCharacter } = context.computedOptions;

    let reqBodySchemaWithExample = requestBodySchema;

    // Assign example at schema level to be faked by xmlSchemaFaker
    if (typeof requestBodySchema === 'object') {
      reqBodySchemaWithExample = Object.assign({}, requestBodySchema, { example: exampleData });
    }

    return xmlFaker(null, reqBodySchemaWithExample, indentCharacter, parametersResolution);
  },

  /**
   * Generates postman equivalent examples which contains request and response mappings of
   * each example based on examples mentioned in definition
   *
   * This matching between request bodies and response bodies are done in following order.
   * 1. Try matching keys from request and response examples
   *
   *    (We'll also be considering any request body example with response code as key
   *    that's matching default response body example if present
   *    See fro example - test/data/valid_openapi/multiExampleResponseCodeMatching.json)
   *
   * 2. If any key matching is found, we'll generate example from it and ignore non-matching keys
   *
   * 3. If no matching key is found, we'll generate examples based on positional matching.
   *
   * Positional matching means first example in request body will be matched with first example
   * in response body and so on. Any left over request or response body for which
   * positional matching is not found, we'll use first req/res example.
   *
   * @param {Object} context - Global context object
   * @param {Object} responseExamples - Examples defined in the response
   * @param {Object} requestBodyExamples - Examples defined in the request body
   * @param {Object} responseBodySchema - Schema of the response body
   * @param {Boolean} isXMLExample - Whether the example is XML example
   * @param {Array<String>} parameterExampleKeys - Parameter example keys (set P) for matching-key pairing
   * @returns {Array} Examples for corresponding operation
   */
  generateExamples = (context, responseExamples, requestBodyExamples, responseBodySchema, isXMLExample,
    parameterExampleKeys = []) => {
    const pmExamples = [],
      responseExampleKeys = _.map(responseExamples, 'key'),
      requestBodyExampleKeys = _.map(requestBodyExamples, 'key'),
      // The request side is the union of request body example keys (B) and parameter example
      // keys (P). Matching ANY request-side component key anchors a saved-response pair.
      requestSideExampleKeys = _.concat(requestBodyExampleKeys, parameterExampleKeys),
      exampleKeyComparator = (example, key) => {
        return _.toLower(example.key) === _.toLower(key);
      };

    const getResponseExampleName = (responseExample) => {
      if (!_.isObject(responseExample)) {
        return undefined;
      }
      return _.get(responseExample, 'value.description') ||
        _.get(responseExample, 'value.summary') ||
        (responseExample.key !== '_default' && responseExample.key) ||
        (!_.isNil(responseExample.responseCode) ? String(responseExample.responseCode) : undefined);
    };

    // pair strictly by matching example key names between the response examples (R) and the
    // union of request body (B) and parameter (P) example keys. falls back to first-only if no
    // matching keys are found. matchedKeys are returned in R's key order.
    const matchedKeys = _.intersectionBy(responseExampleKeys, requestSideExampleKeys, _.toLower);

    // Do keys matching first and ignore any leftover req/res body for which matching is not found
    if (matchedKeys.length) {
      _.forEach(matchedKeys, (key) => {
        const matchedRequestExamples = _.filter(requestBodyExamples, (example) => {
            return exampleKeyComparator(example, key);
          }),
          responseExample = _.find(responseExamples, (example) => {
            return exampleKeyComparator(example, key);
          });

        let requestExample = _.find(matchedRequestExamples, ['contentType', _.get(responseExample, 'contentType')]),
          responseExampleData;

        if (!requestExample) {
          requestExample = _.head(matchedRequestExamples);
        }

        // The matched key may belong to a parameter only (not the request body). In that case the
        // body falls back to its first example (matching-key precedence), or is omitted entirely
        // when the operation defines no request body examples at all.
        if (!requestExample) {
          requestExample = _.head(requestBodyExamples);
        }

        responseExampleData = getExampleData(context, { [responseExample.key]: responseExample.value });

        if (isXMLExample) {
          responseExampleData = getXMLExampleData(context, responseExampleData, responseBodySchema);
        }

        pmExamples.push({
          request: requestExample ?
            getExampleData(context, { [requestExample.key]: requestExample.value }) :
            undefined,
          // The request example is paired by key and may well be declared under a different
          // content type than the response, so record its own rather than inferring it later.
          requestContentType: _.get(requestExample, 'contentType'),
          response: responseExampleData,
          name: getResponseExampleName(responseExample) || 'Example',
          // carries the OAS example key so callers can resolve per-key parameter values for the
          // saved response's originalRequest (query/path/header).
          exampleKey: responseExample.key
        });
      });

      return pmExamples;
    }

    // No matching keys were found between request and response examples.
    // MVP scope (matching-key pairing only): fall back to the legacy behavior of using the
    // first request example and the first response example. No positional matching is done.
    const firstResponseExample = _.find(responseExamples, _.isObject);

    if (firstResponseExample) {
      let firstResponseExampleData = getExampleData(context,
        { [firstResponseExample.key]: firstResponseExample.value });

      if (isXMLExample) {
        firstResponseExampleData = getXMLExampleData(context, firstResponseExampleData, responseBodySchema);
      }

      const firstExample = {
        response: firstResponseExampleData,
        name: getResponseExampleName(firstResponseExample) || 'Example'
      };

      const firstRequestExample = _.head(requestBodyExamples);

      // Only attach a request body if the operation actually defines request examples
      if (firstRequestExample) {
        firstExample.request = getExampleData(context,
          { [firstRequestExample.key]: firstRequestExample.value });
        firstExample.requestContentType = _.get(firstRequestExample, 'contentType');
      }

      pmExamples.push(firstExample);
    }

    return pmExamples;
  },

  /**
   * Resolves the request/response body data
   *
   * @param {Object} context - Global context object
   * @param {Object} requestBodySchema - Schema of the request / response body
   * @param {String} bodyType - Content type of the body
   * @param {Boolean} isExampleBody - Whether the body is example body
   * @param {String} responseCode - Response code
   * @param {Object} requestBodyExamples - Examples defined in the request body
   * @param {Array<String>} parameterExampleKeys - Parameter example keys (set P) for matching-key pairing
   * @returns {Array} Request / Response body data
   */
  resolveBodyData = (context, requestBodySchema, bodyType, isExampleBody = false,
    responseCode = null, requestBodyExamples = {}, parameterExampleKeys = []
  ) => {
    let { parametersResolution, indentCharacter } = context.computedOptions,
      headerFamily = getHeaderFamily(bodyType),
      bodyData = '',
      shouldGenerateFromExample = parametersResolution === 'example',
      isBodyTypeXML = bodyType === APP_XML || bodyType === TEXT_XML || headerFamily === HEADER_TYPE.XML,
      bodyKey = isExampleBody ? 'response' : 'request',
      responseExamples,
      example,
      examples,
      resolvedSchemaTypes = [];

    if (_.isEmpty(requestBodySchema)) {
      return [{ [bodyKey]: bodyData }];
    }

    // For type fetching, process the original schema before any modifications
    // This is done to preserve the anyOf, oneOf etc in the original schema
    // since they are otherwise flattened while resolving the schema
    if (context.enableTypeFetching && requestBodySchema) {
      const originalSchema = requestBodySchema.schema || requestBodySchema;

      if (!context.typeSpecComponents) {
        context.typeSpecComponents = _.cloneDeep(context.specComponents);
      }

      if (!context.typeSchemaSnapshots) {
        context.typeSchemaSnapshots = new WeakMap();
      }

      // The legacy warm-up mutates inline roots in place. Keep their original refs for the
      // definitions projection while leaving that warm-up's collection-facing behavior intact.
      // Bodies shared via components.requestBodies / components.responses resolve to the same
      // object for every operation, so the snapshot taken on first sight is reused for later ones.
      let typeSchema = context.typeSchemaSnapshots.get(originalSchema);

      if (!typeSchema) {
        typeSchema = _.cloneDeep(originalSchema);
        _.isObject(originalSchema) && context.typeSchemaSnapshots.set(originalSchema, typeSchema);
      }

      // Preserve the existing cache topology consumed by CONVERSION and schema-faker. The legacy
      // pass warms only normal inline schemas; local-ref intermediates stay in typeContext's cache.
      // Its return value is deliberately discarded in favor of the definitions-based projection.
      resolveSchema(context, originalSchema, { resolveFor: TYPES_GENERATION });

      const processedSchema = processSchemaWithDefinitions(context, typeSchema);

      if (processedSchema) {
        resolvedSchemaTypes.push(processedSchema);
      }
    }

    if (requestBodySchema.$ref) {
      requestBodySchema = resolveSchema(
        context,
        requestBodySchema,
        { isResponseSchema: isExampleBody }
      );
    }

    /**
     * We'll be picking up example data from `value` only if
     * `value` is the only key present at the root level;
     * e.g: {
     *  example: {
     *    value: {
     *      a: 1,
     *      b: 1
     *    }
     *  }
     * }
     * In the above case example should be :{
     *      a: 1,
     *      b: 1
     *    }
     * example: {
     *    value: 1,
     *    a: 1,
     *    b: 2
     *  }
     * But for this example it should be {
     *    value: 1,
     *    a: 1,
     *    b: 2
     *  }
     */

    if (requestBodySchema.example !== undefined) {
      const shouldResolveValueKey = _.has(requestBodySchema.example, 'value') &&
        _.keys(requestBodySchema.example).length <= 1;

      example = shouldResolveValueKey ?
        requestBodySchema.example.value :
        requestBodySchema.example;
    }
    else if (_.get(requestBodySchema, 'schema.example') !== undefined) {
      const shouldResolveValueKey = _.has(requestBodySchema.schema.example, 'value') &&
        _.keys(requestBodySchema.schema.example).length <= 1;

      example = shouldResolveValueKey ?
        requestBodySchema.schema.example.value :
        requestBodySchema.schema.example;
    }

    examples = requestBodySchema.examples || _.get(requestBodySchema, 'schema.examples');

    requestBodySchema = requestBodySchema.schema || requestBodySchema;
    requestBodySchema = resolveSchema(
      context,
      requestBodySchema,
      { isResponseSchema: isExampleBody });

    // If schema object has example defined, try to use that if no example is defiend at request body level
    if (example === undefined && _.get(requestBodySchema, 'example') !== undefined) {
      example = requestBodySchema.example;
    }

    if (shouldGenerateFromExample && (example !== undefined || examples)) {
      /**
       * Here it could be example or examples (plural)
       * For examples, we'll pick the first example
       */
      const exampleData = example || getExampleData(context, examples);

      if (isBodyTypeXML) {
        bodyData = getXMLExampleData(context, exampleData, requestBodySchema);
      }
      else {
        bodyData = exampleData;
      }
    }
    else if (requestBodySchema) {
      requestBodySchema = requestBodySchema.schema || requestBodySchema;

      if (requestBodySchema.$ref) {
        requestBodySchema = resolveSchema(
          context,
          requestBodySchema,
          { isResponseSchema: isExampleBody });
      }

      if (isBodyTypeXML) {
        bodyData = xmlFaker(null, requestBodySchema, indentCharacter, parametersResolution);
      }
      else {
        if (requestBodySchema.properties) {
          // If any property exists with format:binary or byte schemaFaker crashes
          // we just delete based on that format

          // TODO: This could have properties inside properties which needs to be handled
          // That's why for some properties we are not deleting the format
          _.forOwn(requestBodySchema.properties, (schema, prop) => {
            if (!_.isObject(requestBodySchema.properties[prop])) {
              return;
            }

            if (
              requestBodySchema.properties[prop].format === 'byte' ||
              requestBodySchema.properties[prop].format === 'decimal'
            ) {
              delete requestBodySchema.properties[prop].format;
            }
          });
        }

        // This is to handle cases when the jsf throws errors on finding unsupported types/formats
        try {
          bodyData = fakeSchema(context, requestBodySchema, shouldGenerateFromExample);
        }
        catch (e) {
          console.warn(
            'Error faking a schema. Not faking this schema. Schema:', requestBodySchema,
            'Error', e.message
          );

          bodyData = '';
        }
      }

    }

    // Generate examples when either request or response contains examples
    if (
      isExampleBody &&
      shouldGenerateFromExample &&
      (_.size(examples) > 0 || _.size(requestBodyExamples) > 0)
    ) {
      responseExamples = [{
        key: '_default',
        value: bodyData,
        contentType: bodyType,
        responseCode
      }];

      if (!_.isEmpty(examples)) {
        // Pass every named response example through; generateExamples decides how they
        // pair with request examples (matching-key pairing, else first-only fallback).
        responseExamples = _.map(Object.keys(examples), (exampleKey) => {
          return {
            key: exampleKey,
            value: examples[exampleKey],
            contentType: bodyType
          };
        });
      }

      let matchedRequestBodyExamples = _.filter(requestBodyExamples, ['contentType', bodyType]);

      // If content-types are not matching, match with any present content-types
      if (_.isEmpty(matchedRequestBodyExamples)) {
        matchedRequestBodyExamples = requestBodyExamples;
      }

      const generatedBody = generateExamples(
        context, responseExamples, matchedRequestBodyExamples, requestBodySchema, isBodyTypeXML,
        parameterExampleKeys);

      return {
        generatedBody,
        resolvedSchemaType: resolvedSchemaTypes[0]
      };
    }

    return {
      generatedBody: [{ [bodyKey]: bodyData }],
      resolvedSchemaType: resolvedSchemaTypes[0]
    };
  },

  resolveUrlEncodedRequestBodyForPostmanRequest = (context, requestBodyContent, exampleData) => {
    let bodyData = '',
      urlEncodedParams = [],
      requestBodyData = {
        mode: 'urlencoded',
        urlencoded: urlEncodedParams
      },
      resolvedBody,
      resolvedBodyResult,
      resolvedSchemaTypeObject,
      requestBodySchema;

    if (_.isEmpty(requestBodyContent)) {
      return requestBodyData;
    }

    // Resolve into a local so that resolveBodyData still receives the raw schema, keeping its refs
    // for type generation
    requestBodySchema = _.has(requestBodyContent, 'schema.$ref') ?
      resolveSchema(context, requestBodyContent.schema) :
      requestBodyContent.schema;

    if (exampleData !== undefined) {
      bodyData = exampleData;
    }
    else {
      resolvedBodyResult = resolveBodyData(context, requestBodyContent, URLENCODED);
      resolvedBody = _.get(resolvedBodyResult, 'generatedBody[0]');
      resolvedSchemaTypeObject = resolvedBodyResult && resolvedBodyResult.resolvedSchemaType;
      resolvedBody && (bodyData = resolvedBody.request);
    }

    const encoding = requestBodyContent.encoding || {};

    // Serialise the data
    _.forOwn(bodyData, (value, key) => {
      let description,
        required;

      if (requestBodySchema) {
        description = _.get(requestBodySchema, ['properties', key, 'description'], '');
        required = _.has(requestBodySchema, 'required') ?
          _.indexOf(requestBodySchema.required, key) !== -1 :
          _.get(requestBodyContent, ['schema.properties', key], false);
      }

      const param = Object.assign({}, encoding[key]);

      param.name = key;
      param.schema = { type: getTypeOfContent(value) };
      // Since serialisation of urlencoded body is same as query param
      // Setting .in property as query param
      param.in = 'query';
      param.description = description;
      param.required = required;

      urlEncodedParams.push(...serialiseParamsBasedOnStyle(context, param, value));
    });

    return {
      body: requestBodyData,
      headers: [{
        key: 'Content-Type',
        value: URLENCODED
      }],
      resolvedSchemaTypeObject
    };
  },

  resolveFormDataRequestBodyForPostmanRequest = (context, requestBodyContent) => {
    let bodyData = '',
      formDataParams = [],
      encoding = {},
      requestBodyData = {
        mode: 'formdata',
        formdata: formDataParams
      },
      resolvedBody,
      resolvedBodyResult,
      resolvedSchemaTypeObject;

    if (_.isEmpty(requestBodyContent)) {
      return requestBodyData;
    }

    resolvedBodyResult = resolveBodyData(context, requestBodyContent.schema);
    resolvedBody =
      resolvedBodyResult &&
      Array.isArray(resolvedBodyResult.generatedBody) &&
      resolvedBodyResult.generatedBody[0];

    resolvedSchemaTypeObject = resolvedBodyResult && resolvedBodyResult.resolvedSchemaType;

    resolvedBody && (bodyData = resolvedBody.request);

    encoding = _.get(requestBodyContent, 'encoding', {});

    _.forOwn(bodyData, (value, key) => {
      let requestBodySchema,
        contentType = null,
        paramSchema,
        description,
        param;

      requestBodySchema = _.has(requestBodyContent, 'schema.$ref') ?
        resolveSchema(context, requestBodyContent.schema) :
        _.get(requestBodyContent, 'schema');

      paramSchema = _.get(requestBodySchema, ['properties', key], {});

      // Handle `required` array found the schema
      paramSchema.required = _.has(paramSchema, 'required') ?
        paramSchema.required :
        _.indexOf(requestBodySchema.required, key) !== -1;
      description = getParameterDescription(context, paramSchema);

      if (typeof _.get(encoding, `[${key}].contentType`) === 'string') {
        contentType = encoding[key].contentType;
      }

      // TODO: Add handling for headers from encoding

      if (paramSchema && paramSchema.type === 'string' && paramSchema.format === 'binary') {
        param = {
          key,
          value: '',
          type: 'file'
        };
      }
      else {
        param = {
          key,
          value: _.toString(value),
          type: 'text'
        };
      }

      param.description = description;
      if (contentType) {
        param.contentType = contentType;
      }

      formDataParams.push(param);
    });

    return {
      body: requestBodyData,
      headers: [{
        key: 'Content-Type',
        value: FORM_DATA
      }],
      resolvedSchemaTypeObject
    };
  },

  getRawBodyType = (content) => {
    let bodyType;

    // checking for all possible raw types
    if (content.hasOwnProperty(APP_JS)) { bodyType = APP_JS; }
    else if (content.hasOwnProperty(APP_JSON)) { bodyType = APP_JSON; }
    else if (content.hasOwnProperty(TEXT_HTML)) { bodyType = TEXT_HTML; }
    else if (content.hasOwnProperty(TEXT_PLAIN)) { bodyType = TEXT_PLAIN; }
    else if (content.hasOwnProperty(APP_XML)) { bodyType = APP_XML; }
    else if (content.hasOwnProperty(TEXT_XML)) { bodyType = TEXT_XML; }
    else {
      // prefer JSON type of body if available
      _.forOwn(content, (value, key) => {
        if (content.hasOwnProperty(key) && getHeaderFamily(key) === HEADER_TYPE.JSON) {
          bodyType = key;
          return false;
        }
      });

      // use first available type of body if no JSON or XML body is available
      if (!bodyType) {
        // take the first property it has
        // types like image/png etc
        for (const cType in content) {
          if (content.hasOwnProperty(cType)) {
            bodyType = cType;
            break;
          }
        }
      }
    }

    return bodyType;
  },

  resolveRawModeRequestBodyForPostmanRequest = (context, requestContent) => {
    let bodyType = getRawBodyType(requestContent),
      bodyData,
      headerFamily,
      dataToBeReturned = {},
      { concreteUtils } = context,
      resolvedBody,
      resolvedBodyResult,
      resolvedSchemaTypeObject;

    headerFamily = getHeaderFamily(bodyType);

    if (concreteUtils.isBinaryContentType(bodyType, requestContent)) {
      dataToBeReturned = {
        mode: 'file'
      };
    }
    // Handling for Raw mode data
    else {
      resolvedBodyResult = resolveBodyData(context, requestContent[bodyType], bodyType);
      resolvedBody =
        resolvedBodyResult &&
        Array.isArray(resolvedBodyResult.generatedBody) &&
        resolvedBodyResult.generatedBody[0];

      resolvedSchemaTypeObject = resolvedBodyResult && resolvedBodyResult.resolvedSchemaType;

      resolvedBody && (bodyData = resolvedBody.request);

      if ((bodyType === TEXT_XML || bodyType === APP_XML || headerFamily === HEADER_TYPE.XML)) {
        bodyData = getXmlVersionContent(bodyData);
      }

      const { indentCharacter } = context.computedOptions,
        rawModeData = serialiseGeneratedBody(context, bodyData, indentCharacter, {
          in: 'request',
          contentType: bodyType
        });

      dataToBeReturned = {
        mode: 'raw',
        raw: rawModeData
      };
    }

    if (headerFamily !== HEADER_TYPE.INVALID) {
      dataToBeReturned.options = {
        raw: {
          headerFamily,
          language: headerFamily
        }
      };
    }

    return {
      body: dataToBeReturned,
      headers: [{
        key: 'Content-Type',
        value: bodyType
      }],
      resolvedSchemaTypeObject
    };
  },

  resolveRequestBodyForPostmanRequest = (context, operationItem) => {
    let requestBody = operationItem.requestBody,
      requestContent,
      encodedRequestBody,
      formDataRequestBody,
      rawModeRequestBody;

    const { preferredRequestBodyType: optionRequestBodyType } = context.computedOptions,
      preferredRequestBodyType = optionRequestBodyType || 'first-listed';

    if (!requestBody) {
      return requestBody;
    }

    if (requestBody.$ref) {
      requestBody = resolveSchema(context, requestBody);
    }

    requestContent = requestBody.content;

    if (!_.isObject(requestContent)) {
      return {
        body: '',
        headers: []
      };
    }

    for (const contentType in requestContent) {
      if (contentType === URLENCODED) {
        encodedRequestBody = resolveUrlEncodedRequestBodyForPostmanRequest(context, requestContent[contentType]);
        if (preferredRequestBodyType === 'first-listed') {
          return encodedRequestBody;
        }
      }
      else if (contentType === FORM_DATA) {
        formDataRequestBody = resolveFormDataRequestBodyForPostmanRequest(context, requestContent[contentType]);
        if (preferredRequestBodyType === 'first-listed') {
          return formDataRequestBody;
        }
      }
      else {
        rawModeRequestBody = resolveRawModeRequestBodyForPostmanRequest(context, requestContent);
        if (preferredRequestBodyType === 'first-listed') {
          return rawModeRequestBody;
        }
      }
    }

    // Check if preferredRequestBodyType is provided and return the corresponding request body if available
    if (preferredRequestBodyType) {
      if (preferredRequestBodyType === 'x-www-form-urlencoded' && encodedRequestBody) {
        return encodedRequestBody;
      }
      else if (preferredRequestBodyType === 'form-data' && formDataRequestBody) {
        return formDataRequestBody;
      }
    }

    return rawModeRequestBody;
  },

  resolvePathItemParams = (context, operationParam, pathParam) => {
    if (!Array.isArray(operationParam)) {
      operationParam = [];
    }
    if (!Array.isArray(pathParam)) {
      pathParam = [];
    }

    pathParam.forEach((param, index, arr) => {
      if (_.has(param, '$ref')) {
        arr[index] = resolveSchema(context, param);
      }
    });

    operationParam.forEach((param, index, arr) => {
      if (_.has(param, '$ref')) {
        arr[index] = resolveSchema(context, param);
      }
    });

    if (_.isEmpty(pathParam)) {
      return operationParam;
    }
    else if (_.isEmpty(operationParam)) {
      return pathParam;
    }

    // If both path and operation params exist,
    // we need to de-duplicate
    // A param with the same name and 'in' value from operationParam
    // will get precedence
    var reqParam = operationParam.slice();
    pathParam.forEach((param) => {
      var dupParamIndex = operationParam.findIndex(function(element) {
        return element.name === param.name && element.in === param.in &&
        // the below two conditions because undefined === undefined returns true
          element.name && param.name &&
          element.in && param.in;
      });
      if (dupParamIndex === -1) {
        // if there's no duplicate param in operationParam,
        // use the one from the common pathParam list
        // this ensures that operationParam is given precedence
        reqParam.push(param);
      }
      else {
        // duplicate exists; prefer operation-level param but fallback description from path-level
        var opParam = reqParam[dupParamIndex];
        // If operation-level description not present, copy from path-level parameter
        if (!_.get(opParam, 'description') && _.get(param, 'description')) {
          opParam.description = param.description;
        }
      }
    });
    return reqParam;
  },

  createProperties = (param) => {
    const { schema } = param;

    // Handle union types (OpenAPI 3.1.x supports arrays of types like ["string", "integer"])
    // Pick the first type if it's a union of types, but only if array is not empty
    const resolvedType = Array.isArray(schema.type) ?
      (schema.type.length > 0 ? schema.type[0] : undefined) :
      schema.type;

    return {
      description: schema.description,
      title: schema.title,
      type: resolvedType,
      format: schema.format,
      default: schema.default,
      required: param.required,
      deprecated: param.deprecated,
      enum: schema.enum || undefined,
      minLength: schema.minLength,
      maxLength: schema.maxLength,
      minimum: schema.minimum,
      maximum: schema.maximum,
      pattern: schema.pattern,
      example: schema.example
    };
  },

  /**
   * Expands an OAS 3.2 `in: 'querystring'` Parameter Object into synthetic
   * per-property Parameter Objects (`in: 'query'`), so the rest of the
   * query-param pipeline can treat them like ordinary 3.0/3.1 query
   * parameters. The querystring parameter describes the ENTIRE query string
   * as a single Schema Object; each top-level property of that schema
   * becomes one Postman query row.
   *
   * Returns an array (possibly empty) of expanded query params. Returns the
   * original parameter back unchanged when it isn't a querystring parameter
   * or when its schema isn't expandable (no `properties`).
   *
   * See https://spec.openapis.org/oas/v3.2.0.html (Parameter Object,
   * `in: querystring` value).
   */
  expandQuerystringParameter = (context, param) => {
    if (!_.isObject(param)) {
      return [param];
    }

    if (_.has(param, '$ref')) {
      param = resolveSchema(context, param);
    }

    if (!_.isObject(param) || param.in !== QUERYSTRING_PARAM) {
      return [param];
    }

    if (!isOpenApi32(context.openapi)) {
      return [];
    }

    let schema = getQuerystringMediaType(param).schema;
    if (_.isObject(schema) && (_.has(schema, '$ref') || _.has(schema, 'anyOf') ||
        _.has(schema, 'oneOf') || _.has(schema, 'allOf'))) {
      schema = resolveSchema(context, schema);
    }

    // Without a `properties` object on the schema there's nothing to enumerate, so the
    // parameter is dropped rather than emitting a single row for the whole query string.
    return expandQuerystringSchema(param, schema);
  },

  resolveQueryParamsForPostmanRequest = (context, operationItem, method, { exampleKey } = {}) => {
    const rawParams = resolvePathItemParams(context, operationItem[method].parameters, operationItem.parameters),
      // Expand OAS 3.2 `in: 'querystring'` parameters into per-property
      // synthetic `in: 'query'` parameters so the rest of the pipeline
      // doesn't need to know about querystring.
      params = _.flatMap(rawParams, (param) => {
        return expandQuerystringParameter(context, param);
      }),
      pmParams = [],
      queryParamTypes = [],
      { includeDeprecated } = context.computedOptions;

    _.forEach(params, (param) => {
      if (!_.isObject(param)) {
        return;
      }

      if (_.has(param, '$ref')) {
        param = resolveSchema(context, param);
      }

      if (param.in !== QUERYPARAM || (!includeDeprecated && param.deprecated)) {
        return;
      }

      const shouldResolveSchema = _.has(param, 'schema') &&
        (_.has(param.schema, '$ref') || _.has(param.schema, 'anyOf') ||
          _.has(param.schema, 'oneOf') || _.has(param.schema, 'allOf'));

      if (shouldResolveSchema) {
        param.schema = resolveSchema(context, param.schema);
      }

      let queryParamTypeInfo = {},
        properties = {},
        paramValue = resolveValueOfParameter(context, param, { exampleKey });

      if (param && param.name && param.schema && param.schema.type) {
        properties = createProperties(param);
        queryParamTypeInfo = { keyName: param.name, properties };
        queryParamTypes.push(queryParamTypeInfo);
      }

      if (typeof paramValue === 'number' || typeof paramValue === 'boolean') {
        // the SDK will keep the number-ness,
        // which will be rejected by the collection v2 schema
        // converting to string to prevent issues like
        // https://github.com/postmanlabs/postman-app-support/issues/6500
        paramValue = paramValue.toString();
      }

      const deserialisedParams = serialiseParamsBasedOnStyle(context, param, paramValue);

      pmParams.push(...deserialisedParams);

    });

    return { queryParamTypes, queryParams: pmParams };
  },

  resolvePathParamsForPostmanRequest = (context, operationItem, method, { exampleKey } = {}) => {
    const params = resolvePathItemParams(context, operationItem[method].parameters, operationItem.parameters),
      pmParams = [],
      pathParamTypes = [];

    _.forEach(params, (param) => {
      if (!_.isObject(param)) {
        return;
      }

      if (_.has(param, '$ref')) {
        param = resolveSchema(context, param);
      }

      if (param.in !== PATHPARAM) {
        return;
      }


      const shouldResolveSchema = _.has(param, 'schema') &&
        (_.has(param.schema, '$ref') || _.has(param.schema, 'anyOf') ||
          _.has(param.schema, 'oneOf') || _.has(param.schema, 'allOf'));

      if (shouldResolveSchema) {
        param.schema = resolveSchema(context, param.schema);
      }

      let pathParamTypeInfo = {},
        properties = {},
        paramValue = resolveValueOfParameter(context, param, { exampleKey });

      if (param && param.name && param.schema && param.schema.type) {
        properties = createProperties(param);
        pathParamTypeInfo = { keyName: param.name, properties };
        pathParamTypes.push(pathParamTypeInfo);
      }

      if (typeof paramValue === 'number' || typeof paramValue === 'boolean') {
        // the SDK will keep the number-ness,
        // which will be rejected by the collection v2 schema
        // converting to string to prevent issues like
        // https://github.com/postmanlabs/postman-app-support/issues/6500
        paramValue = paramValue.toString();
      }

      const deserialisedParams = serialiseParamsBasedOnStyle(context, param, paramValue);

      pmParams.push(...deserialisedParams);
    });

    return { pathParamTypes, pathParams: pmParams };
  },

  resolveNameForPostmanReqeust = (context, operationItem, requestUrl) => {
    let reqName,
      { requestNameSource } = context.computedOptions;

    switch (requestNameSource) {
      case 'fallback' : {
        // operationId is usually camelcase or snake case
        reqName = operationItem.summary ||
            utils.insertSpacesInName(operationItem.operationId) ||
            operationItem.description || requestUrl;
        break;
      }
      case 'url' : {
        reqName = requestUrl;
        break;
      }
      default : {
        reqName = operationItem[requestNameSource] || '';
        break;
      }
    }

    // Request name should be max 256 characters so trim if needed.
    reqName = utils.trimRequestName(reqName);

    return reqName;
  },

  resolveHeadersForPostmanRequest = (context, operationItem, method, { exampleKey } = {}) => {
    const params = resolvePathItemParams(context, operationItem[method].parameters, operationItem.parameters),
      pmParams = [],
      headerTypes = [],
      { keepImplicitHeaders, includeDeprecated } = context.computedOptions;

    _.forEach(params, (param) => {
      if (!_.isObject(param)) {
        return;
      }

      if (_.has(param, '$ref')) {
        param = resolveSchema(context, param);
      }

      if (param.in !== HEADER || (!includeDeprecated && param.deprecated)) {
        return;
      }

      const shouldResolveSchema = _.has(param, 'schema') &&
        (_.has(param.schema, '$ref') || _.has(param.schema, 'anyOf') ||
          _.has(param.schema, 'oneOf') || _.has(param.schema, 'allOf'));

      if (shouldResolveSchema) {
        param.schema = resolveSchema(context, param.schema);
      }

      if (!keepImplicitHeaders && _.includes(IMPLICIT_HEADERS, _.toLower(_.get(param, 'name')))) {
        return;
      }

      let headerTypeInfo = {},
        properties = {},
        paramValue = resolveValueOfParameter(context, param, { exampleKey });

      if (param && param.name && param.schema && param.schema.type) {
        properties = createProperties(param);
        headerTypeInfo = { keyName: param.name, properties };
        headerTypes.push(headerTypeInfo);
      }

      if (typeof paramValue === 'number' || typeof paramValue === 'boolean') {
        // the SDK will keep the number-ness,
        // which will be rejected by the collection v2 schema
        // converting to string to prevent issues like
        // https://github.com/postmanlabs/postman-app-support/issues/6500
        paramValue = paramValue.toString();
      }

      const deserialisedParams = serialiseParamsBasedOnStyle(context, param, paramValue);

      pmParams.push(...deserialisedParams);
    });

    return { headerTypes, headers: pmParams };
  },

  /**
   * Frames a single faked response body as one chunk of an OAS 3.2 streaming
   * response. SSE fields (`event`, `id`, `retry`, `data`) are serialized
   * separately, JSON Lines/NDJSON get a compact value plus newline,
   * `application/json-seq` uses record-separator framing, and multipart
   * streams get a single boundary-delimited part. Other media types keep
   * the original raw body.
   *
   * See https://spec.openapis.org/oas/v3.2.0.html (Media Type Object,
   * `itemSchema` field) and https://html.spec.whatwg.org/multipage/server-sent-events.html
   * for SSE framing rules.
   *
   * @param {String} bodyType - The Media Type (Content-Type) of the response
   * @param {*} responseBodyData - Faked body before stringification (object/string)
   * @param {String} responseRawModeData - Stringified faked body
   * @returns {String} Streaming-framed body
   */
  wrapStreamingItemBody = (bodyType, responseBodyData, responseRawModeData) => {
    const mediaType = bodyType.split(';')[0].trim().toLowerCase(),
      compactJson = JSON.stringify(responseBodyData) || 'null';
    if (mediaType === 'application/jsonl' || mediaType === 'application/x-ndjson' ||
        mediaType === 'application/ndjson') {
      return { body: compactJson + '\n', contentType: bodyType };
    }
    if (mediaType === 'application/json-seq') {
      return { body: '\x1e' + compactJson + '\n', contentType: bodyType };
    }
    if (mediaType.startsWith('multipart/')) {
      const boundaryMatch = (/(?:^|;)\s*boundary="?([^";]+)"?/i).exec(bodyType),
        boundary = boundaryMatch ? boundaryMatch[1] : 'postman-openapi-stream',
        contentType = boundaryMatch ? bodyType : bodyType + '; boundary=' + boundary;
      return {
        body: '--' + boundary + '\r\n' +
          (mediaType === 'multipart/form-data' ? 'Content-Disposition: form-data; name="item"\r\n' : '') +
          'Content-Type: application/json\r\n\r\n' +
          compactJson + '\r\n--' + boundary + '--\r\n',
        contentType
      };
    }
    if (mediaType !== 'text/event-stream') {
      return { body: responseRawModeData, contentType: bodyType };
    }

    return { body: formatServerSentEvent(responseBodyData), contentType: bodyType };
  },

  /**
   * Collects the union of plural `examples` keys defined across an operation's query, path and
   * header parameters (set P in the matching-key model). These keys participate in the
   * response<->request example pairing: M = R ∩ (B ∪ P).
   *
   * Only the parameter-level plural `examples` map contributes keys; a singular `example` (or a
   * JSON-schema `examples` array) has no stable key and is only used as a fallback value.
   *
   * @param {Object} context - Global context object
   * @param {Object} operationItem - Path item object (contains path-level and method-level params)
   * @param {String} method - HTTP method
   * @returns {Array<String>} - Ordered, de-duplicated list of parameter example keys
   */
  getParameterExampleKeys = (context, operationItem, method) => {
    const params = resolvePathItemParams(context, operationItem[method].parameters, operationItem.parameters),
      keys = [];

    _.forEach(params, (param) => {
      if (!_.isObject(param)) {
        return;
      }

      if (_.has(param, '$ref')) {
        param = resolveSchema(context, param);
      }

      if (param.in !== QUERYPARAM && param.in !== PATHPARAM && param.in !== HEADER &&
          param.in !== QUERYSTRING_PARAM) {
        return;
      }

      // Use the same example lookup as expandQuerystringParameter so that keys match
      const examples = param.in === QUERYSTRING_PARAM ? getQuerystringExamples(param) : param.examples;
      if (_.isObject(examples)) {
        keys.push(...Object.keys(examples));
      }
    });

    return _.uniq(keys);
  },

  /**
   * Resolve the responses from definition which will be converted to request examples.
   * This includes both request and response body of corresponding example.
   *
   * @param {Object} context - Global context object
   * @param {Object} responseBody - Response body schema
   * @param {Object} requestBodyExamples - Examples defined in the request body of corresponding operation
   * @param {String} code - Response code
   * @param {Array<String>} parameterExampleKeys - Parameter example keys (set P) for matching-key pairing
   * @returns {Array} - Postman examples
   */
  resolveResponseBody = (context, responseBody = {}, requestBodyExamples = {}, code = null,
    parameterExampleKeys = []) => {
    let responseContent,
      bodyType,
      allBodyData,
      headerFamily,
      acceptHeader,
      emptyResponse = [{
        body: undefined
      }],
      resolvedResponseBodyResult,
      resolvedResponseBodyTypes;

    if (_.isEmpty(responseBody)) {
      return emptyResponse;
    }

    if (responseBody.$ref) {
      responseBody = resolveSchema(context, responseBody, { isResponseSchema: true });
    }

    responseContent = responseBody.content;

    if (_.isEmpty(responseContent)) {
      return emptyResponse;
    }

    bodyType = getRawBodyType(responseContent);
    headerFamily = getHeaderFamily(bodyType);

    // OAS 3.2: Media Type Object may declare `itemSchema` (the shape of one
    // frame in a streaming sequence) instead of `schema` (the shape of the
    // entire body). For collection-generation faking purposes there's no
    // meaningful "entire stream" body to emit, so we treat the itemSchema as
    // a single-item schema for the purposes of producing one example frame.
    // The streaming-format wrapping (e.g. SSE `event:`/`data:` framing) is
    // applied after the body is generated, below.
    // See https://spec.openapis.org/oas/v3.2.0.html (Media Type Object,
    // `itemSchema` field).
    const mediaTypeObject = responseContent[bodyType];
    let responseMediaTypeObject = mediaTypeObject,
      usingItemSchema = false;
    if (
      isOpenApi32(context.openapi) &&
      _.isObject(mediaTypeObject) &&
      _.isObject(mediaTypeObject.itemSchema)
    ) {
      responseMediaTypeObject = Object.assign({}, mediaTypeObject, { schema: mediaTypeObject.itemSchema });
      usingItemSchema = !(context.computedOptions.parametersResolution === 'example' &&
        (mediaTypeObject.example !== undefined || !_.isEmpty(mediaTypeObject.examples)));
    }

    resolvedResponseBodyResult = resolveBodyData(
      context, responseMediaTypeObject, bodyType, true, code, requestBodyExamples, parameterExampleKeys);
    allBodyData = resolvedResponseBodyResult.generatedBody;
    resolvedResponseBodyTypes = resolvedResponseBodyResult.resolvedSchemaType;

    return _.map(allBodyData, (bodyData) => {
      let requestBodyData = bodyData.request,
        responseBodyData = bodyData.response,
        exampleName = bodyData.name,
        exampleKey = bodyData.exampleKey;

      if ((bodyType === TEXT_XML || bodyType === APP_XML || headerFamily === HEADER_TYPE.XML)) {
        responseBodyData && (responseBodyData = getXmlVersionContent(responseBodyData));
      }

      const { indentCharacter } = context.computedOptions,
        getRawModeData = (data, position, contentType) => {
          return serialiseGeneratedBody(context, data, indentCharacter, {
            in: position,
            responseCode: code,
            exampleName,
            contentType
          });
        },
        // `bodyType` is the response's content type; the paired request body may have been
        // declared under a different one, so report whichever actually produced each body.
        requestRawModeData = getRawModeData(requestBodyData, 'response~request',
          bodyData.requestContentType || bodyType);

      // Reassigned by the streaming wrap below, so these cannot join the `const` list above.
      let responseRawModeData = getRawModeData(responseBodyData, 'response', bodyType);
      const responseMediaTypes = _.keys(responseContent);

      // OAS 3.2 streaming wrap: when the response body was faked from
      // `itemSchema`, frame it according to the media type so the example
      // body looks like an actual stream chunk a client would receive.
      if (usingItemSchema && responseRawModeData) {
        const framedBody = wrapStreamingItemBody(bodyType, responseBodyData, responseRawModeData);
        responseRawModeData = framedBody.body;
        bodyType = framedBody.contentType;
      }

      if (responseMediaTypes.length > 0) {
        acceptHeader = [{
          key: 'Accept',
          value: responseMediaTypes[0]
        }];
      }

      return {
        request: {
          body: requestRawModeData,
          urlEncodedExample: bodyData.requestContentType === URLENCODED &&
            requestRawModeData !== ERR_BODY_TOO_LARGE && _.isPlainObject(requestBodyData) ?
            requestBodyData : undefined
        },
        body: responseRawModeData,
        contentHeader: [{
          key: 'Content-Type',
          value: bodyType
        }],
        name: exampleName,
        exampleKey,
        bodyType,
        acceptHeader,
        resolvedResponseBodyTypes: resolvedResponseBodyTypes
      };
    });
  },

  resolveResponseHeaders = (context, responseHeaders) => {
    const headers = [],
      { includeDeprecated } = context.computedOptions,
      headerTypes = [];

    if (_.has(responseHeaders, '$ref')) {
      responseHeaders = resolveSchema(context, responseHeaders, { isResponseSchema: true });
    }

    _.forOwn(responseHeaders, (value, headerName) => {
      if (_.has(value, '$ref')) {
        value = resolveSchema(context, value, { isResponseSchema: true });
      }

      if (!_.isObject(value)) {
        return;
      }

      if (!includeDeprecated && value.deprecated) {
        return;
      }

      let headerValue = resolveValueOfParameter(context, value, { isResponseSchema: true }),
        headerTypeInfo = {},
        properties = {};

      if (typeof headerValue === 'number' || typeof headerValue === 'boolean') {
        // the SDK will keep the number-ness,
        // which will be rejected by the collection v2 schema
        // converting to string to prevent issues like
        // https://github.com/postmanlabs/postman-app-support/issues/6500
        headerValue = headerValue.toString();
      }

      const headerData = Object.assign({}, value, { name: headerName }),
        serialisedHeader = serialiseParamsBasedOnStyle(context, headerData, headerValue, { isResponseSchema: true });

      headers.push(...serialisedHeader);

      if (headerData && headerData.name && headerData.schema) {
        let { schema } = headerData;
        const shouldResolveSchema = _.has(schema, '$ref') || _.has(schema, 'anyOf') ||
          _.has(schema, 'oneOf') || _.has(schema, 'allOf');

        if (shouldResolveSchema) {
          schema = resolveSchema(context, schema);
        }

        if (!schema.type) {
          return;
        }

        // Handle union types (OpenAPI 3.1.x supports arrays of types like ["string", "integer"])
        // Pick the first type if it's a union of types, but only if array is not empty
        const resolvedType = Array.isArray(schema.type) ?
          (schema.type.length > 0 ? schema.type[0] : undefined) :
          schema.type;

        properties = {
          type: resolvedType,
          description: schema.description,
          title: schema.title,
          format: schema.format,
          default: schema.default,
          required: schema.required,
          deprecated: schema.deprecated,
          enum: schema.enum || undefined,
          minLength: schema.minLength,
          maxLength: schema.maxLength,
          minimum: schema.minimum,
          maximum: schema.maximum,
          pattern: schema.pattern,
          example: schema.example
        };

        headerTypeInfo = { keyName: headerData.name, properties };
        headerTypes.push(headerTypeInfo);
      }
    });

    return { resolvedHeaderTypes: headerTypes, headers };
  },

  getPreviewLangugaForResponseBody = (bodyType) => {
    const headerFamily = getHeaderFamily(bodyType);

    return HEADER_TYPE_PREVIEW_LANGUAGE_MAP[headerFamily] || 'text';
  },

  /**
   * Generates Auth helper for response, params (query, headers) in helper object is added in
   * request (originalRequest) part of example.
   *
   * @param {*} requestAuthHelper - Auth helper object of corresponding request
   * @returns {Object} - Response Auth helper object containing params to be added
   */
  getResponseAuthHelper = (requestAuthHelper) => {
    var responseAuthHelper = {
        query: [],
        header: []
      },
      getValueFromHelper = function (authParams, keyName) {
        return _.find(authParams, { key: keyName }).value;
      },
      paramLocation,
      description;

    if (!_.isObject(requestAuthHelper)) {
      return responseAuthHelper;
    }
    description = 'Added as a part of security scheme: ' + requestAuthHelper.type;

    switch (requestAuthHelper.type) {
      case 'apikey':
        // find location of parameter from auth helper
        paramLocation = getValueFromHelper(requestAuthHelper.apikey, 'in');
        responseAuthHelper[paramLocation].push({
          key: getValueFromHelper(requestAuthHelper.apikey, 'key'),
          value: '<API Key>',
          description
        });
        break;
      case 'basic':
        responseAuthHelper.header.push({
          key: 'Authorization',
          value: 'Basic <credentials>',
          description
        });
        break;
      case 'bearer':
        responseAuthHelper.header.push({
          key: 'Authorization',
          value: 'Bearer <token>',
          description
        });
        break;
      case 'digest':
        responseAuthHelper.header.push({
          key: 'Authorization',
          value: 'Digest <credentials>',
          description
        });
        break;
      case 'oauth1':
        responseAuthHelper.header.push({
          key: 'Authorization',
          value: 'OAuth <credentials>',
          description
        });
        break;
      case 'oauth2':
        responseAuthHelper.header.push({
          key: 'Authorization',
          value: '<token>',
          description
        });
        break;
      default:
        break;
    }
    return responseAuthHelper;
  },

  resolveResponseForPostmanRequest = (context, operationItem, request, paramExamples = {}) => {
    let responses = [],
      requestBodyExamples = [],
      requestAcceptHeader,
      parameterExampleKeys = _.get(paramExamples, 'keys', []),
      resolveParamsForExampleKey = _.get(paramExamples, 'resolveForKey'),
      requestBody = operationItem.requestBody,
      requestContent,
      rawBodyType,
      headerFamily,
      isBodyTypeXML,
      resolvedExamplesObject = {},
      responseTypes = {};

    // store all request examples which will be used for creation of examples with correct request and response matching
    if (typeof requestBody === 'object') {
      if (requestBody.$ref) {
        requestBody = resolveSchema(context, requestBody, { isResponseSchema: true });
      }

      requestContent = requestBody.content;

      if (typeof requestContent === 'object') {
        rawBodyType = getRawBodyType(requestContent);
        headerFamily = getHeaderFamily(rawBodyType);
        isBodyTypeXML = rawBodyType === APP_XML || rawBodyType === TEXT_XML || headerFamily === HEADER_TYPE.XML;

        _.forEach(requestContent, (content, contentType) => {
          if (_.has(content, 'examples')) {
            // Collect every request example so it can be paired with a response example
            // by matching key (generateExamples). Non-matching ones fall back to first-only.
            _.forEach(Object.keys(content.examples), (name) => {
              const example = content.examples[name];
              const exampleObj = example;

              if (isBodyTypeXML && exampleObj.value) {
                const exampleData = getExampleData(context, { [name]: exampleObj });

                if (isBodyTypeXML) {
                  let bodyData = getXMLExampleData(context, exampleData, resolveSchema(context, content.schema,
                    { isResponseSchema: true }));

                  exampleObj.value = getXmlVersionContent(bodyData);
                }
              }

              requestBodyExamples.push({
                contentType,
                key: name,
                value: example
              });
            });
          }
        });
      }
    }

    _.forOwn(operationItem.responses, (responseObj, code) => {
      let responseSchema = _.has(responseObj, '$ref') ?
          resolveSchema(context, responseObj, { isResponseSchema: true }) : responseObj,
        { includeAuthInfoInExample } = context.computedOptions,
        auth = request.auth,
        resolvedExamples = resolveResponseBody(context, responseSchema, requestBodyExamples, code,
          parameterExampleKeys) || {},
        { resolvedHeaderTypes, headers } = resolveResponseHeaders(context, responseSchema.headers),
        responseBodyHeaderObj;

      /* since resolvedExamples is a list of objects, we are picking the head element everytime
      as the types are generated per example and since we have response having same status code,
      so their type would be also same */

      resolvedExamplesObject = resolvedExamples[0] && resolvedExamples[0].resolvedResponseBodyTypes;

      responseBodyHeaderObj =
        {
          body: JSON.stringify(resolvedExamplesObject, null, 2),
          headers: JSON.stringify(resolvedHeaderTypes, null, 2)
        };

      // replace 'X' char in code with '0' | E.g. 5xx -> 500
      code = code.replace(/X|x/g, '0');
      code = code === DEFAULT_RESPONSE_CODE_IN_OAS ? undefined : _.toSafeInteger(code);

      Object.assign(responseTypes, { [code || DEFAULT_RESPONSE_CODE_IN_OAS]: responseBodyHeaderObj });

      // Emit one saved response per resolved example. With matching-key pairing there may be
      // multiple examples for a single status code; without a match there is exactly one.
      _.forEach(resolvedExamples, (resolvedExample) => {
        if (!resolvedExample) {
          return;
        }

        let { body, contentHeader = [], bodyType, acceptHeader, name, exampleKey } = resolvedExample,
          resolvedRequestBody = _.get(resolvedExample, 'request.body'),
          urlEncodedExample = _.get(resolvedExample, 'request.urlEncodedExample'),
          originalRequest,
          response,
          responseAuthHelper,
          requestBodyObj = {},
          // Base request-side params/headers for this saved response. When the response example is
          // paired by a matching key, resolve each parameter (query/path/header) for that key via
          // the fallback precedence so the saved response's originalRequest reflects the paired
          // parameter values. Parameters without a matching key fall back to their first
          // example / schema default, so they contribute a single deterministic value.
          keyedParams = (exampleKey && _.isFunction(resolveParamsForExampleKey)) ?
            resolveParamsForExampleKey(exampleKey) : undefined,
          baseHeaders = keyedParams ? keyedParams.headers : request.headers,
          basePathParams = keyedParams ? keyedParams.pathParams : _.get(request, 'params.pathParams', []),
          reqHeaders = _.clone(baseHeaders) || [],
          reqQueryParams = _.clone(keyedParams ? keyedParams.queryParams : _.get(request, 'params.queryParams', []));

        // add Accept header in example's original request headers
        _.isArray(acceptHeader) && (reqHeaders.push(...acceptHeader));

        if (_.get(request, 'body.mode') === 'raw' && !_.isNil(resolvedRequestBody)) {
          requestBodyObj = {
            body: Object.assign({}, request.body, { raw: resolvedRequestBody })
          };
        }

        if (_.get(request, 'body.mode') === 'urlencoded' && urlEncodedExample) {
          requestBodyObj = {
            body: resolveUrlEncodedRequestBodyForPostmanRequest(
              context, requestContent[URLENCODED], urlEncodedExample).body
          };
        }

        if (includeAuthInfoInExample) {
          if (!auth) {
            auth = generateAuthForCollectionFromOpenAPI(context.openapi, context.openapi.security);
          }

          responseAuthHelper = getResponseAuthHelper(auth);

          reqHeaders.push(...responseAuthHelper.header);
          reqQueryParams.push(...responseAuthHelper.query);
        }

        originalRequest = _.assign({}, request, {
          headers: reqHeaders,
          params: _.assign({}, request.params, { queryParams: reqQueryParams, pathParams: basePathParams })
        }, requestBodyObj);

        const responseSummary = _.get(responseSchema, 'summary'),
          responseSummaryTrimmed = _.isString(responseSummary) ? responseSummary.trim() : '',
          responseDescription = _.get(responseSchema, 'description'),
          responseDescriptionTrimmed = _.isString(responseDescription) ? responseDescription.trim() : '',
          codeName = String(!_.isNil(code) ? code : DEFAULT_RESPONSE_CODE_IN_OAS);

        // response-name priority (unchanged from legacy, including for matching-key multi-example):
        // 1) response-level summary, OAS 3.2 only (short label, see
        //    https://spec.openapis.org/oas/v3.2.0.html Response Object)
        // 2) response-level description
        // 3) example-level description/summary/key (baked into `name` by generateExamples)
        // 4) response code
        // The saved-response name maps back to the OAS response `description` during
        // collection -> spec sync, so for 3.0/3.1 it MUST stay tied to the response description to keep
        // two-way sync deterministic. Per-example identity is carried by the example key, not the name.
        name = (isOpenApi32(context.openapi) && responseSummaryTrimmed) || responseDescriptionTrimmed ||
          name || codeName;

        // set accept header value as first found response content's media type
        if (_.isEmpty(requestAcceptHeader)) {
          requestAcceptHeader = acceptHeader;
        }

        response = {
          name,
          body,
          headers: _.concat(contentHeader, headers),
          code,
          originalRequest,
          _postman_previewlanguage: getPreviewLangugaForResponseBody(bodyType)
        };

        responses.push(response);
      });
    });
    return {
      responses,
      acceptHeader: requestAcceptHeader,
      responseTypes: responseTypes
    };
  };

module.exports = {
  resolvePostmanRequest: function (context, pathItem, path, method, requestMethod) {
    /**
     * schemaCache object will be used to cache the already resolved refs
     * in the schema.
     */
    context.schemaCache = context.schemaCache || {};
    context.schemaFakerCache = context.schemaFakerCache || {};

    // OAS 3.2 `additionalOperations` entries are identified by `requestMethod` (the exact map key).
    // They are exposed under a reserved key on a read-only view instead of being added to the path item,
    // so that custom method names can't clash with Path Item fields (e.g. `parameters`).
    const isAdditionalOperation = Boolean(requestMethod) && isOpenApi32(context.openapi),
      operationKey = isAdditionalOperation ? ADDITIONAL_OPERATION_VIEW_KEY : method,
      operationItem = isAdditionalOperation ? {
        parameters: pathItem.parameters,
        [ADDITIONAL_OPERATION_VIEW_KEY]: getPathItemOperation(pathItem, method, requestMethod)
      } : pathItem;

    let url = resolveUrlForPostmanRequest(path),
      baseUrlData = resolveBaseUrlForPostmanRequest(operationItem[operationKey], pathItem, context),
      requestName = resolveNameForPostmanReqeust(context, operationItem[operationKey], url),
      { queryParamTypes, queryParams } = resolveQueryParamsForPostmanRequest(context, operationItem, operationKey),
      { headerTypes, headers } = resolveHeadersForPostmanRequest(context, operationItem, operationKey),
      { pathParamTypes, pathParams } = resolvePathParamsForPostmanRequest(context, operationItem, operationKey),
      { pathVariables, collectionVariables } = filterCollectionAndPathVariables(url, pathParams),
      requestBody = resolveRequestBodyForPostmanRequest(context, operationItem[operationKey]),
      requestBodyTypes = requestBody && requestBody.resolvedSchemaTypeObject,
      request,
      securitySchema = _.get(operationItem, [operationKey, 'security']),
      authHelper = generateAuthForCollectionFromOpenAPI(context.openapi, securitySchema),
      { alwaysInheritAuthentication } = context.computedOptions,
      requestIdentifier,
      requestTypesObject = {};
    headers.push(..._.get(requestBody, 'headers', []));
    pathVariables.push(...baseUrlData.pathVariables);
    collectionVariables.push(...baseUrlData.collectionVariables);

    // url at this point is still the path portion (pre base-url). Capture it so per-example
    // parameter resolution can filter path variables against the same url as the base request.
    const preBaseUrl = url;

    url = _.get(baseUrlData, 'baseUrl', '') + url;

    // Parameter example keys (set P) and a per-key resolver used for matching-key multi-example
    // pairing. The resolver mirrors the base query/path/header resolution above but resolves each
    // parameter's value for a specific example key (fallback: examples[key] -> example ->
    // examples[firstKey] -> schema default).
    const parameterExampleKeys = getParameterExampleKeys(context, operationItem, operationKey),
      resolveParamsForExampleKey = (exampleKey) => {
        const keyedQueryParams = resolveQueryParamsForPostmanRequest(
            context, operationItem, operationKey, { exampleKey }).queryParams,
          keyedHeaders = resolveHeadersForPostmanRequest(
            context, operationItem, operationKey, { exampleKey }).headers,
          keyedPathParams = resolvePathParamsForPostmanRequest(
            context, operationItem, operationKey, { exampleKey }).pathParams,
          { pathVariables: keyedPathVariables } = filterCollectionAndPathVariables(preBaseUrl, keyedPathParams);

        keyedHeaders.push(..._.get(requestBody, 'headers', []));
        keyedPathVariables.push(...baseUrlData.pathVariables);

        return {
          queryParams: keyedQueryParams,
          headers: keyedHeaders,
          pathParams: keyedPathVariables
        };
      };

    request = {
      description: operationItem[operationKey].description,
      url,
      name: requestName,
      method: requestMethod || method.toUpperCase(),
      params: {
        queryParams,
        pathParams: pathVariables
      },
      headers,
      body: _.get(requestBody, 'body'),
      auth: alwaysInheritAuthentication ? undefined : authHelper
    };

    const requestTypes = {
        body: JSON.stringify(requestBodyTypes, null, 2),
        headers: JSON.stringify(headerTypes, null, 2),
        pathParam: JSON.stringify(pathParamTypes, null, 2),
        queryParam: JSON.stringify(queryParamTypes, null, 2)
      },

      {
        responses,
        acceptHeader,
        responseTypes
      } = resolveResponseForPostmanRequest(context, operationItem[operationKey], request, {
        keys: parameterExampleKeys,
        resolveForKey: resolveParamsForExampleKey
      });

    // The request URL doesn't include the query string or fragment of the path key (e.g. "/pets?limit=1"),
    // so they're left out of the identifier too. If a spec has both "/pets" and "/pets?limit=1" for the same
    // method, both get the same identifier and the types of the later one are kept.
    requestIdentifier = method + path.split(/[?#]/)[0];
    Object.assign(requestTypesObject,
      { [requestIdentifier]: { request: requestTypes, response: responseTypes } });

    // add accept header if found and not present already
    if (!_.isEmpty(acceptHeader)) {
      request.headers = _.concat(request.headers, acceptHeader);
    }

    return {
      request: {
        name: requestName,
        request: Object.assign({}, request, {
          responses
        })
      },
      collectionVariables,
      requestTypesObject
    };
  },

  resolveResponseForPostmanRequest,
  resolveRequestBodyForPostmanRequest,
  resolveRefFromSchema,
  getServerKey,
  resolveSchema,
  recordConversionIssue,
  measureJsonLength,
  serialiseGeneratedBody,
  CONVERSION_ISSUE_TYPES,
  MAX_CONVERSION_ISSUES,
  MAX_GENERATED_BODY_LENGTH,
  COMPACT_SERIALIZATION_THRESHOLD,
  ERR_BODY_TOO_LARGE
};
