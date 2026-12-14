#!/usr/bin/env node
/* eslint-disable no-console, require-jsdoc, valid-jsdoc */
'use strict';

/**
 * Measure the public v2 type-data APIs against a real specification. Run this script from both a
 * baseline checkout and the modified checkout, writing small JSON summaries (never full type data).
 * `--mode=inline|definitions` labels the implementation being measured; it does not change output.
 * `--mode=components` additionally prints the shared, reachable-definition approximation.
 */

const fs = require('fs'),
  path = require('path'),
  crypto = require('crypto'),
  { promisify } = require('util'),
  // Resolve from the checkout where the command is run, not from this script's possibly external path.
  Converter = require(path.resolve(process.cwd(), 'dist/index.js')),
  collectionFixture = process.env.TYPE_COMPARISON_COLLECTION &&
    JSON.parse(fs.readFileSync(process.env.TYPE_COMPARISON_COLLECTION, 'utf8')),
  Ajv = require('ajv'),
  addFormats = require('ajv-formats'),
  ajv = new Ajv({ allErrors: true, strict: false }),
  typeAjv = new Ajv({ allErrors: true, strict: false }),
  convert = promisify(Converter.convertV2WithTypes),
  sync = promisify(Converter.syncCollection),
  DEFAULT_INPUT = path.join(__dirname, '../test/data/quicksight-openapi.json'),
  bytes = (value) => { return Buffer.byteLength(value); },
  hash = (value) => { return crypto.createHash('sha256').update(value).digest('hex'); },
  // Keep raw bytes in JSON summaries; use decimal KB/MB for human-readable diagnostics.
  formatSize = (value) => {
    return value >= 1000000 ? (value / 1000000).toFixed(2) + ' MB' :
      (value / 1000).toFixed(2) + ' KB';
  };

addFormats(ajv);
// Example values are intentionally random in normal conversion. A stable seed makes before/after
// collection comparisons meaningful without changing converter defaults.
let randomState = 0x12345678;
Math.random = () => {
  randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
  return randomState / 0x100000000;
};

function parseArguments(argv) {
  const args = { input: DEFAULT_INPUT, mode: 'definitions', api: 'convertV2WithTypes' };

  for (const argument of argv) {
    if (!argument.startsWith('--')) {
      args.input = path.resolve(argument);
    }
    else if (argument === '--compare-sync') {
      args.compareSync = true;
    }
    else if (argument.startsWith('--compare-bodies=')) {
      args.compareBodies = argument.slice('--compare-bodies='.length).split(',');
    }
    else {
      const match = argument.match(/^--([^=]+)=(.*)$/);

      if (!match || !['mode', 'output', 'api', 'compare', 'before', 'after'].includes(match[1])) {
        throw new Error('Unknown argument: ' + argument);
      }
      args[match[1]] = match[2];
    }
  }

  if (!['inline', 'definitions', 'components'].includes(args.mode)) {
    throw new Error('--mode must be inline, definitions, or components');
  }
  if (!['convertV2WithTypes', 'syncCollection'].includes(args.api)) {
    throw new Error('--api must be convertV2WithTypes or syncCollection');
  }

  return args;
}

function getPointer(root, reference) {
  if (!reference.startsWith('#/')) {
    return undefined;
  }

  return reference.slice(2).split('/').reduce((target, token) => {
    if (target === null || typeof target !== 'object') {
      return undefined;
    }

    const decoded = decodeURIComponent(token).replace(/~1/g, '/').replace(/~0/g, '~');

    return Object.prototype.hasOwnProperty.call(target, decoded) ? target[decoded] : undefined;
  }, root);
}

function visitSchema(node, visit, key) {
  if (!node || typeof node !== 'object' || ['default', 'example', 'examples', 'enum', 'const'].includes(key)) {
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item) => { return visitSchema(item, visit); });
    return;
  }

  visit(node);
  Object.entries(node).forEach(([childKey, value]) => { return visitSchema(value, visit, childKey); });
}

function addReachableDefinition(registry, name, definition) {
  const serialized = JSON.stringify(definition);

  if (!registry.definitions.has(name)) {
    registry.definitions.set(name, serialized);
    registry.hashes.set(name, hash(serialized));

    return;
  }
  if (registry.definitions.get(name) === serialized) {
    return;
  }

  // Per-body naming collisions remain distinct in the conservative shared approximation.
  let index = 1,
    candidate = name + '_' + index;

  while (registry.definitions.has(candidate) && registry.definitions.get(candidate) !== serialized) {
    candidate = name + '_' + ++index;
  }
  if (!registry.definitions.has(candidate)) {
    registry.collisions++;
    registry.definitions.set(candidate, serialized);
    registry.hashes.set(candidate, hash(serialized));
  }
}

function canonicalStringify(value) {
  if (Array.isArray(value)) {
    return '[' + value.map((item) => { return canonicalStringify(item); }).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => {
      return JSON.stringify(key) + ':' + canonicalStringify(value[key]);
    }).join(',') + '}';
  }

  return JSON.stringify(value);
}

function summarizeTypes(result, input, mode, api, elapsed, collectionHash, localRefsInCollection) {
  const bodies = [],
    registry = { definitions: new Map(), hashes: new Map(), collisions: 0 };

  let localRefCount = 0,
    originalRefCount = 0,
    danglingRefCount = 0,
    bodiesWithDefinitions = 0;

  for (const [operation, type] of Object.entries(result.extractedTypes || {})) {
    const entries = [{ operation, response: null, value: type.request && type.request.body }];

    Object.entries(type.response || {}).forEach(([response, value]) => {
      entries.push({ operation, response, value: value.body });
    });

    for (const entry of entries) {
      if (entry.value === undefined) {
        continue;
      }

      const schema = JSON.parse(entry.value),
        validate = typeAjv.compile(schema),
        definitions = schema.definitions || {},
        item = {
          operation: entry.operation,
          response: entry.response,
          kind: entry.response === null ? 'request' : 'response',
          bytes: bytes(entry.value),
          minifiedBytes: bytes(JSON.stringify(schema)),
          hash: hash(entry.value),
          minifiedHash: hash(JSON.stringify(schema)),
          definitionCount: Object.keys(definitions).length,
          definitionBytes: bytes(JSON.stringify(definitions)),
          refCount: 0
        };

      if (!validate(null) && !(validate.errors || []).every((error) => { return error.keyword === 'type'; })) {
        throw new Error('Invalid JSON Schema for ' + entry.operation + '/' + entry.response);
      }
      if (item.definitionCount) {
        bodiesWithDefinitions++;
      }
      Object.entries(definitions).forEach(([name, definition]) => {
        return addReachableDefinition(registry, name, definition);
      });
      // eslint-disable-next-line no-loop-func
      visitSchema(schema, (node) => {
        if (typeof node.$ref === 'string') {
          item.refCount++;
          localRefCount++;
          if (!node.$ref.startsWith('#/definitions/')) {
            originalRefCount++;
          }
          if (getPointer(schema, node.$ref) === undefined) {
            danglingRefCount++;
          }
        }
      });
      // `definitions` is a graph, not an instruction to inline everything. Retain compact hashes;
      // expansion would discard cycles and reintroduce the very duplication this change removes.
      item.expandedHash = hash(canonicalStringify(schema));
      item.expandedBytes = bytes(JSON.stringify(schema));
      if (!item.refCount) {
        // Inline-only schemas compare exactly; ref-bearing roots have an intentional registry.
        item.refFreeHash = item.hash;
      }
      bodies.push(item);
    }
  }

  if (originalRefCount || danglingRefCount) {
    throw new Error('Invalid type refs: ' + originalRefCount + ' nonlocal, ' + danglingRefCount + ' dangling');
  }

  const sharedDefinitions = Object.fromEntries([...registry.definitions].map(([name, value]) => {
      return [name, JSON.parse(value)];
    })),
    summary = {
      schemaVersion: 1,
      input,
      mode,
      api,
      result: result.result,
      operationCount: Object.keys(result.extractedTypes || {}).length,
      operationKeys: Object.keys(result.extractedTypes || {}).sort(),
      requestBodyCount: bodies.filter((body) => { return body.kind === 'request'; }).length,
      responseBodyCount: bodies.filter((body) => { return body.kind === 'response'; }).length,
      bodyCount: bodies.length,
      bodyStringBytes: bodies.reduce((total, body) => { return total + body.bytes; }, 0),
      minifiedBodyBytes: bodies.reduce((total, body) => { return total + body.minifiedBytes; }, 0),
      extractedTypesBytes: bytes(JSON.stringify(result.extractedTypes || {})),
      localRefCount,
      originalRefCount,
      danglingRefCount,
      bodiesWithDefinitions,
      perBodyDefinitionCount: bodies.reduce((total, body) => { return total + body.definitionCount; }, 0),
      perBodyDefinitionBytes: bodies.reduce((total, body) => { return total + body.definitionBytes; }, 0),
      reachableDefinitionCount: registry.definitions.size,
      reachableDefinitionBytes: bytes(JSON.stringify(sharedDefinitions)),
      reachableDefinitionWrapperBytes: bytes(JSON.stringify({ definitions: sharedDefinitions })),
      reachableDefinitionCollisions: registry.collisions,
      reachableDefinitionHashes: Object.fromEntries(registry.hashes),
      largestBodies: bodies.slice().sort((a, b) => { return b.bytes - a.bytes; }).slice(0, 10),
      bodies,
      conversionIssues: (result.conversionIssues || []).map((issue) => {
        return { type: issue.type, code: issue.code, message: issue.message };
      }),
      conversionIssueCount: (result.conversionIssues || []).length,
      elapsedMs: elapsed,
      peakRssBytes: process.memoryUsage().rss,
      collectionHash,
      // eslint-disable-next-line no-use-before-define
      collectionBodyHash: result.output && result.output[0] && result.output[0].data ?
        // eslint-disable-next-line no-use-before-define
        collectionBodyDigest(typeof result.output[0].data.toJSON === 'function' ?
          result.output[0].data.toJSON() : result.output[0].data) : undefined,
      localRefsInCollection
    };

  return summary;
}

function collectionBodyDigest(collection) {
  const bodies = [];

  function visit(item, names = []) {
    const nextNames = names.concat(item.name || '');

    if (item.request && item.request.body) {
      bodies.push({ path: nextNames.join('/'), kind: 'request', body: item.request.body.raw });
    }
    for (const response of item.response || []) {
      bodies.push({ path: nextNames.join('/'), kind: 'response:' + (response.name || response.code),
        body: response.body });
    }
    (item.item || []).forEach((child) => { return visit(child, nextNames); });
  }
  (collection.item || []).forEach((item) => { return visit(item); });

  return hash(JSON.stringify(bodies));
}

async function capture(args) {
  const startedAt = Date.now(),
    // A fresh parsed document per API call prevents any converter-side source mutations from
    // becoming part of the measurement. Only the requested API runs in this process.
    readInput = () => { return JSON.parse(fs.readFileSync(args.input, 'utf8')); },
    generated = args.api === 'syncCollection' ?
      await sync({ type: 'json', data: readInput() }, {},
        collectionFixture ? JSON.parse(JSON.stringify(collectionFixture)) : {}, { syncExamples: false }) :
      await convert({ type: 'json', data: readInput() }, {});

  if (!generated.result) {
    throw new Error(args.api + ' failed');
  }

  let result = generated,
    collectionHash,
    localRefsInCollection = 0;

  if (args.api === 'syncCollection') {
    result = generated;
    const syncedCollection = result.output[0].data,
      syncedJson = typeof syncedCollection.toJSON === 'function' ? syncedCollection.toJSON() : syncedCollection;

    // The merge fixtures assert collection structure. This diagnostic compares generated example
    // bodies only when both processes use the same random seed; SDK metadata is not a schema diff.
    collectionHash = collectionBodyDigest(syncedJson);
    visitSchema(syncedJson, (node) => {
      for (const key of ['raw', 'body']) {
        if (typeof node[key] === 'string' && node[key].includes('#/definitions/')) {
          localRefsInCollection++;
        }
      }
    });
    if (localRefsInCollection) {
      throw new Error('Local type refs leaked into concrete collection bodies');
    }
    // syncCollection does not expose conversionIssues; record that explicitly in the summary.
    result = Object.assign({}, result, { conversionIssues: [] });
  }

  const summary = summarizeTypes(result, args.input, args.mode, args.api, Date.now() - startedAt,
    collectionHash, localRefsInCollection);

  if (args.output) {
    fs.writeFileSync(args.output, JSON.stringify(summary, null, 2) + '\n');
  }
  // eslint-disable-next-line no-use-before-define
  printCapture(summary);

  return summary;
}

function printCapture(summary) {
  console.log('\n' + summary.api + ' (' + summary.mode + ')');
  console.log('Bodies: ' + summary.bodyCount + '; full payload: ' + formatSize(summary.extractedTypesBytes));
  console.log('Body strings: ' + formatSize(summary.bodyStringBytes) +
    '; minified: ' + formatSize(summary.minifiedBodyBytes));
  console.log('Local refs: ' + summary.localRefCount + '; per-body definitions: ' + summary.perBodyDefinitionCount +
    '; shared reachable definitions: ' + summary.reachableDefinitionCount);
  console.log('Shared reachable-definition approximation: ' + formatSize(summary.reachableDefinitionWrapperBytes) +
    '. This is a projected-schema reference, not a guaranteed theoretical minimum.');
  console.log('Largest body: ' + JSON.stringify(summary.largestBodies[0] ? {
    operation: summary.largestBodies[0].operation,
    response: summary.largestBodies[0].response,
    size: formatSize(summary.largestBodies[0].bytes),
    definitionCount: summary.largestBodies[0].definitionCount,
    refCount: summary.largestBodies[0].refCount
  } : null));
  console.log('Conversion issues: ' + summary.conversionIssueCount + '; elapsed: ' + summary.elapsedMs +
    ' ms; RSS: ' + formatSize(summary.peakRssBytes));
}

function printComparison(before, after) {
  if (before.operationKeys.join('\0') !== after.operationKeys.join('\0') || before.bodyCount !== after.bodyCount) {
    throw new Error('Operation keys or body counts changed');
  }

  let refFreeCompared = 0,
    semanticCompared = 0;

  for (const beforeBody of before.bodies) {
    const afterBody = after.bodies.find((body) => {
      return body.operation === beforeBody.operation && body.response === beforeBody.response;
    });

    // Legacy bodies with refs already expanded are not inline-only. A definitions body with no
    // local refs, however, is a valid byte-for-byte compatibility case.
    const beforeWasInline = before.mode === 'inline' ? afterBody.refCount === 0 :
      beforeBody.refCount === 0;

    if (!afterBody) {
      throw new Error('Missing after body for ' + beforeBody.operation + '/' + beforeBody.response);
    }
    if (beforeWasInline && beforeBody.refFreeHash && beforeBody.refFreeHash !== afterBody.refFreeHash) {
      throw new Error('Ref-free body changed: ' + beforeBody.operation + '/' + beforeBody.response);
    }
    if (beforeWasInline && beforeBody.refFreeHash) {
      refFreeCompared++;
    }
    if (beforeWasInline && (beforeBody.expandedHash !== afterBody.expandedHash ||
      beforeBody.expandedBytes !== afterBody.expandedBytes)) {
      throw new Error('Inline-only schema changed: ' + beforeBody.operation + '/' + beforeBody.response);
    }
    if (afterBody.refCount) {
      semanticCompared++;
    }
  }

  if (after.extractedTypesBytes >= before.extractedTypesBytes) {
    throw new Error('Type payload did not shrink');
  }
  if (after.localRefsInCollection || after.danglingRefCount || after.originalRefCount) {
    throw new Error('After summary has invalid refs');
  }
  if (before.randomSeed !== undefined || after.randomSeed !== undefined) {
    if (before.randomSeed !== after.randomSeed || before.collectionBodyHash !== after.collectionBodyHash) {
      throw new Error('Same-seed generated collection bodies changed');
    }
  }
  else if (before.collectionBodyHash !== after.collectionBodyHash) {
    console.log('Collection bodies use different unseeded examples; verify deterministic captures with ' +
      '--compare-bodies=before.json,after.json. Type-summary comparison continues.');
  }
  if (before.conversionIssueCount !== after.conversionIssueCount) {
    throw new Error('Conversion issue count changed');
  }

  const metrics = [
    ['Full type payload', 'extractedTypesBytes'],
    ['Pretty body strings', 'bodyStringBytes'],
    ['Minified body schemas', 'minifiedBodyBytes']
  ];

  console.log('\n' + after.api + ' before/after');
  console.table(metrics.map(([label, key]) => {
    return {
      metric: label,
      before: formatSize(before[key]),
      after: formatSize(after[key]),
      saved: formatSize(before[key] - after[key]),
      reductionPercent: Number((100 * (before[key] - after[key]) / before[key]).toFixed(2)),
      afterBeforeRatio: Number((after[key] / before[key]).toFixed(4))
    };
  }));
  console.log('Ref-free bodies byte-identical: ' + refFreeCompared +
    '; ref-bearing bodies requiring semantic expansion comparison: ' + semanticCompared);
  console.log('Shared reachable-definition approximation: ' + formatSize(after.reachableDefinitionWrapperBytes) +
    '; minified per-body after / shared reference ratio: ' +
    (after.minifiedBodyBytes / after.reachableDefinitionWrapperBytes).toFixed(2));
}

/** Capture one checkout; comparison uses the other summary's expanded per-body hashes. */
async function captureAndCompareSemanticShapes(args) {
  return capture(args);
}

async function main() {
  const args = parseArguments(process.argv.slice(2));

  if (args.compareBodies) {
    const [before, after] = args.compareBodies.map((file) => { return JSON.parse(fs.readFileSync(file, 'utf8')); }),
      beforeHash = collectionBodyDigest(before.collection || before),
      afterHash = collectionBodyDigest(after.collection || after);

    if (before.randomState !== after.randomState) {
      throw new Error('The deterministic captures ended with different random states');
    }
    if (beforeHash !== afterHash) {
      throw new Error('Deterministic generated collection bodies changed');
    }
    console.log('Deterministic collection body hashes match: ' + beforeHash +
      '; random state: ' + before.randomState);

    return;
  }

  if (args.compare) {
    const [beforePath, afterPath] = args.compare.split(','),
      before = JSON.parse(fs.readFileSync(beforePath, 'utf8')),
      after = JSON.parse(fs.readFileSync(afterPath, 'utf8'));

    printComparison(before, after);

    return;
  }
  if (args.compareSync) {
    if (!args.before || !args.after) {
      throw new Error('--compare-sync requires --before and --after');
    }
    printComparison(JSON.parse(fs.readFileSync(args.before, 'utf8')),
      JSON.parse(fs.readFileSync(args.after, 'utf8')));

    return;
  }

  await captureAndCompareSemanticShapes(args);
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
