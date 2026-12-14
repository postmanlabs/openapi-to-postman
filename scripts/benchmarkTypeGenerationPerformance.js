#!/usr/bin/env node
/* eslint-disable no-console, require-jsdoc, valid-jsdoc, no-use-before-define */
'use strict';

/**
 * Compare generation time and memory from isolated Node processes. Use the same script revision in
 * both checkouts and fresh built dist directories. For example:
 * node scripts/benchmarkTypeGenerationPerformance.js \
 *   --baseline=/tmp/openapi-to-postman-baseline --optimized=. --runs=12 \
 *   --control=/tmp/quicksight-control-collection.json --output=/tmp/type-performance.json
 *
 * --worker is an internal mode; normal callers should not use it.
 */

const fs = require('fs'),
  path = require('path'),
  v8 = require('v8'),
  { promisify } = require('util'),
  { spawn } = require('child_process'),
  { PerformanceObserver } = require('perf_hooks'),
  DEFAULT_INPUT = path.join(__dirname, '../test/data/quicksight-openapi.json');

function parseArguments(argv) {
  const args = { runs: 12, warmup: 2, apis: ['convertV2WithTypes', 'syncCollection'] };

  for (const argument of argv) {
    const match = argument.match(/^--([^=]+)=(.*)$/);

    if (!match || !['baseline', 'optimized', 'input', 'control', 'runs', 'warmup', 'apis', 'output',
      'worker', 'root', 'api'].includes(match[1])) {
      throw new Error('Unknown argument: ' + argument);
    }
    args[match[1]] = match[2];
  }
  args.runs = Number(args.runs);
  args.warmup = Number(args.warmup);
  if (!Number.isInteger(args.runs) || args.runs < 2 || !Number.isInteger(args.warmup) || args.warmup < 0) {
    throw new Error('--runs must be at least 2 and --warmup must be non-negative');
  }
  if (typeof args.apis === 'string') {
    args.apis = args.apis.split(',');
  }
  if (args.apis.some((api) => { return !['convertV2WithTypes', 'syncCollection'].includes(api); })) {
    throw new Error('--apis supports convertV2WithTypes and syncCollection');
  }

  return args;
}

async function worker(root, api, input, controlPath) {
  const Converter = require(path.resolve(root, 'dist/index.js')),
    specification = () => { return JSON.parse(fs.readFileSync(input, 'utf8')); },
    control = controlPath && fs.existsSync(controlPath) ? JSON.parse(fs.readFileSync(controlPath, 'utf8')) : {},
    initialMemory = process.memoryUsage(),
    initialHeap = v8.getHeapStatistics().total_heap_size,
    gcStats = { count: 0, durationMs: 0 },
    observer = new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) {
        gcStats.count++;
        gcStats.durationMs += entry.duration;
      }
    });

  let peakRss = initialMemory.rss,
    peakHeapUsed = initialMemory.heapUsed;

  const sampleMemory = () => {
    const memory = process.memoryUsage();

    peakRss = Math.max(peakRss, memory.rss);
    peakHeapUsed = Math.max(peakHeapUsed, memory.heapUsed);
  };
  const timer = setInterval(sampleMemory, 2);

  timer.unref();
  observer.observe({ entryTypes: ['gc'] });

  const startedAt = process.hrtime.bigint(),
    result = api === 'syncCollection' ?
      await promisify(Converter.syncCollection)({ type: 'json', data: specification() }, {}, control,
        { syncExamples: false }) :
      await promisify(Converter.convertV2WithTypes)({ type: 'json', data: specification() }, {}),
    elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  sampleMemory();
  const serializedTypesBytes = Buffer.byteLength(JSON.stringify(result.extractedTypes || {})),
    elapsedIncludingSerializationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  sampleMemory();
  clearInterval(timer);
  observer.disconnect();

  let bodies = 0;

  for (const type of Object.values(result.extractedTypes || {})) {
    if (type.request && type.request.body !== undefined) {
      bodies++;
    }
    for (const response of Object.values(type.response || {})) {
      if (response.body !== undefined) {
        bodies++;
      }
    }
  }
  const memory = process.memoryUsage(),
    heap = v8.getHeapStatistics();

  return {
    root,
    api,
    result: result.result,
    elapsedMs,
    elapsedIncludingSerializationMs,
    peakRss,
    peakHeapUsed,
    initialRss: initialMemory.rss,
    finalRss: memory.rss,
    finalHeapUsed: memory.heapUsed,
    heapGrowthBytes: heap.total_heap_size - initialHeap,
    gcCount: gcStats.count,
    gcDurationMs: gcStats.durationMs,
    serializedTypesBytes,
    bodies,
    conversionIssueCount: (result.conversionIssues || []).length,
    node: process.version
  };
}

function runOne(root, api, input, control) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, '--worker=1', '--root=' + root, '--api=' + api,
      '--input=' + input, ...(control ? ['--control=' + control] : [])],
    { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '',
      stderr = '';

    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(root + ' ' + api + ' exited ' + code + ':\n' + stderr + '\n' + stdout));
        return;
      }
      try {
        const lines = stdout.trim().split('\n');

        resolve(JSON.parse(lines[lines.length - 1]));
      }
      catch (error) {
        reject(new Error('Could not parse worker result: ' + error.message + '\n' + stdout + '\n' + stderr));
      }
    });
  });
}

function percentile(sorted, fraction) {
  const position = (sorted.length - 1) * fraction,
    lower = Math.floor(position),
    upper = Math.ceil(position);

  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function statistics(values) {
  const sorted = [...values].sort((left, right) => { return left - right; }),
    mean = values.reduce((sum, value) => { return sum + value; }, 0) / values.length,
    standardDeviation = Math.sqrt(values.reduce((sum, value) => { return sum + (value - mean) ** 2; }, 0) /
      (values.length - 1)),
    halfWidth = 2.201 * standardDeviation / Math.sqrt(values.length); // t(0.975, 11) for 12 runs

  return {
    samples: values.length,
    mean,
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    standardDeviation,
    ci95Low: mean - halfWidth,
    ci95High: mean + halfWidth
  };
}

function formatMetric(metric, value) {
  if (['peakRss', 'peakHeapUsed'].includes(metric)) {
    return (value / 1000000).toFixed(1) + ' MB';
  }

  return metric === 'gcCount' ? String(value.toFixed(1)) : value.toFixed(2) + ' ms';
}

async function main() {
  const args = parseArguments(process.argv.slice(2));

  if (args.worker) {
    process.stdout.write(JSON.stringify(await worker(args.root, args.api,
      args.input || DEFAULT_INPUT, args.control)));
    return;
  }
  if (!args.baseline || !args.optimized) {
    throw new Error('Both --baseline and --optimized checkout paths are required');
  }

  const input = args.input || DEFAULT_INPUT,
    results = [];
  let sequence = 0;

  for (const api of args.apis) {
    for (let index = 0; index < args.warmup; index++) {
      for (const root of [args.baseline, args.optimized]) {
        await runOne(root, api, input, args.control);
      }
    }
    for (let index = 0; index < args.runs; index++) {
      const order = sequence++ % 2 === 0 ? [args.baseline, args.optimized] :
        [args.optimized, args.baseline];

      for (const root of order) {
        console.error('Measuring ' + api + ': ' + (root === args.baseline ? 'baseline' : 'optimized') +
          ' ' + (index + 1) + '/' + args.runs);
        const result = await runOne(root, api, input, args.control);

        if (!result.result || result.bodies === 0) {
          throw new Error('Incomplete conversion result');
        }
        results.push(result);
      }
    }
  }

  const summary = [],
    metrics = ['elapsedMs', 'elapsedIncludingSerializationMs', 'peakRss', 'peakHeapUsed',
      'gcDurationMs', 'gcCount'];

  for (const api of args.apis) {
    for (const metric of metrics) {
      const before = statistics(results.filter((result) => {
          return result.api === api && result.root === args.baseline;
        }).map((result) => { return result[metric]; })),
        after = statistics(results.filter((result) => {
          return result.api === api && result.root === args.optimized;
        }).map((result) => { return result[metric]; })),
        difference = {
          mean: after.mean - before.mean,
          meanPercent: 100 * (after.mean - before.mean) / before.mean,
          medianPercent: 100 * (after.median - before.median) / before.median,
          ci95Low: after.ci95Low - before.ci95High,
          ci95High: after.ci95High - before.ci95Low
        };

      summary.push({ api, metric, baseline: before, optimized: after, difference });
      if (metric === 'gcCount' && before.mean === 0 && after.mean === 0) {
        continue;
      }
      console.log(api + ' ' + metric + ': baseline ' + formatMetric(metric, before.mean) +
        ' (median ' + formatMetric(metric, before.median) + ', p95 ' + formatMetric(metric, before.p95) +
        '); optimized ' + formatMetric(metric, after.mean) + ' (median ' +
        formatMetric(metric, after.median) + ', p95 ' + formatMetric(metric, after.p95) +
        '); mean change ' + difference.meanPercent.toFixed(2) + '%; difference 95% CI [' +
        formatMetric(metric, difference.ci95Low) + ', ' + formatMetric(metric, difference.ci95High) + ']');
    }
  }
  if (args.output) {
    fs.writeFileSync(args.output, JSON.stringify({
      configuration: { baseline: args.baseline, optimized: args.optimized, input,
        control: args.control, runs: args.runs, warmup: args.warmup, apis: args.apis },
      summary,
      results
    }, null, 2) + '\n');
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
