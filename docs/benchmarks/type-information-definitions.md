# Type-information definitions benchmark

## Summary

The v2 type-information pipeline now represents OpenAPI schema references as local JSON Pointers
and emits each referenced schema once in a body-local `definitions` registry. This replaces repeated
inline expansion with a finite schema graph.

The optimization applies to body type information returned by both public APIs:

- `convertV2WithTypes`
- `syncCollection`

It does **not** change the `extractedTypes` envelope, response-code mapping, string serialization,
parameter/header type representations, or the schemas used to generate concrete collection examples.

Using the Amazon QuickSight OpenAPI document described below, the complete serialized type payload
was reduced from **71.41 MB to 6.55 MB**. This saved
**64.86 MB, a 90.83% reduction**, for both direct generation and sync.

This document uses decimal units: **1 KB = 1,000 bytes** and **1 MB = 1,000,000 bytes**.

## Benchmark setup

| Item | Value |
| --- | --- |
| Fixture | `test/data/quicksight-openapi.json` |
| Specification | Amazon QuickSight, OpenAPI 3.0.2, service version 2018-04-01 |
| Input size | 2.57 MB |
| Operations / extracted operation entries | 212 / 212 |
| Request body type strings | 83 |
| Response body type strings | 1,453 |
| Total body type strings | 1,536 |
| Baseline converter revision | `263a69c7d7d6256923fda223f655e6c9f01c3782` |
| Baseline behavior | Inline schema expansion (`--mode=inline`) |
| Optimized behavior | Body-local refs and definitions (`--mode=definitions`) |
| Measurement APIs | Public `convertV2WithTypes` and `syncCollection` |
| Measurement method | UTF-8 bytes measured with `Buffer.byteLength`, then converted to decimal KB/MB |

The fixture was left unchanged. Before and after measurements were captured from separate checkouts
and separate Node.js processes so one implementation could not share mutable schemas or resolver
state with the other. The baseline and optimized runs used identical public-API options.

### Measurement definitions

- **Full type payload:** the serialized `result.extractedTypes` size in MB, measured with
  `Buffer.byteLength(JSON.stringify(result.extractedTypes))` before unit conversion.
- **Pretty body strings:** the combined size in MB of every `request.body` and
  `response[code].body` string returned by the converter. These strings retain the converter's normal
  pretty-print serialization.
- **Minified body schemas:** parse each returned body type string and measure its compact JSON
  serialization in MB. This separates structural duplication from indentation overhead.
- **Largest body:** the largest individual request or response body type string, shown in MB or KB
  according to its size.
- **Shared-definition approximation:** one registry of distinct projected definitions encountered in
  the returned bodies. This is a reference point, not a guaranteed theoretical minimum or an output
  format used by the converter.

## Results

The optimized `syncCollection` type strings match `convertV2WithTypes` exactly. Consequently, the
following before/after figures apply to both APIs.

| Metric | Before (inline) | After (definitions) | Saved | Reduction | After / before |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full type payload | 71.41 MB | **6.55 MB** | 64.86 MB | **90.83%** | 0.0917 |
| Pretty body strings | 67.95 MB | **5.73 MB** | 62.22 MB | **91.57%** | 0.0843 |
| Minified body schemas | 20.70 MB | **4.07 MB** | 16.63 MB | **80.33%** | 0.1967 |
| Largest individual body | 7.28 MB | **420.64 KB** | 6.86 MB | **94.22%** | 0.0578 |

The largest body is the request for:

```text
post/accounts/{AwsAccountId}/dashboards/{DashboardId}
```

Its optimized representation contains 704 definitions and 1,414 local ref occurrences.

### Output shape and graph metrics

| Metric | Before | After |
| --- | ---: | ---: |
| Generated local refs in body schemas | 0 | 16,219 |
| Per-body definition entries, summed across bodies | 0 | 9,522 |
| Distinct definitions in the shared approximation | 0 | 1,497 |
| Shared projected-definition registry, including its wrapper | 0.02 KB | 706.46 KB |
| Dangling generated local refs | 0 | **0** |
| Original `#/components/...` refs left in generated body types | 0 | **0** |
| Bodies that compile as JSON Schemas with Ajv | 1,536 | **1,536** |

The minified per-body result is approximately **5.76 times** the shared projected-definition
reference. That is expected: the public format deliberately scopes each registry to a single request
or response body, so definitions are not shared across response codes or operations.

### Runtime and memory

A separate performance benchmark compared the baseline revision with the optimized implementation
using **2 warmups and 12 measured runs per API**, alternating baseline and optimized order. Every
conversion ran in a fresh Node.js 22.22.2 process with identical input and options. The runner used a
12-core macOS host with 24 GB RAM; it was under heavy background load, so timing variability is part
of the result, not something to hide.

The performance runner is `scripts/benchmarkTypeGenerationPerformance.js`. It measures elapsed time
with `process.hrtime.bigint()` and samples RSS and `heapUsed` every 2 ms, including after the full
type-payload serialization used for size measurement. **Conversion-only time** is the public API
callback time. **Including serialization** adds `JSON.stringify(result.extractedTypes)`; this is the
more complete end-to-end measure for a consumer that needs a JSON payload. Node module loading and
input JSON parsing happen before the timed section. The memory figures cover the complete worker
conversion, including serialization and its peak allocations.

#### Direct generation: `convertV2WithTypes`

| Metric, mean of 12 runs | Before | After | Change |
| --- | ---: | ---: | ---: |
| Conversion-only time | 5,423.17 ms | 5,686.36 ms | **+4.85%** |
| Time including type-payload serialization | 5,780.61 ms | 5,705.96 ms | **−1.29%** |
| Peak RSS | 859.4 MB | 421.2 MB | **−50.99%** |
| Peak `heapUsed` | 519.6 MB | 323.7 MB | **−37.71%** |

| Timing distribution | Before median | After median | Before p95 | After p95 |
| --- | ---: | ---: | ---: | ---: |
| Conversion-only time | 5,528.95 ms | 5,112.10 ms | 7,519.91 ms | 9,866.00 ms |
| Including serialization | 5,820.51 ms | 5,130.61 ms | 8,107.75 ms | 9,889.10 ms |

#### Specification-to-collection sync: `syncCollection`

| Metric, mean of 12 runs | Before | After | Change |
| --- | ---: | ---: | ---: |
| Conversion-only time | 11,672.22 ms | 11,042.28 ms | **−5.40%** |
| Time including type-payload serialization | 12,124.62 ms | 11,073.09 ms | **−8.67%** |
| Peak RSS | 1,748.1 MB | 1,658.1 MB | **−5.15%** |
| Peak `heapUsed` | 1,573.3 MB | 1,297.9 MB | **−17.51%** |

| Timing distribution | Before median | After median | Before p95 | After p95 |
| --- | ---: | ---: | ---: | ---: |
| Conversion-only time | 10,774.97 ms | 11,198.87 ms | 16,851.08 ms | 12,460.91 ms |
| Including serialization | 11,113.13 ms | 11,283.56 ms | 17,853.67 ms | 12,480.82 ms |

**Conclusion:** there is no demonstrated timing regression in this run, but the evidence does not
support claiming a latency improvement either. The mean direct conversion-only time was 4.85% higher,
while its median was lower and its end-to-end mean was 1.29% lower. Sync means were lower in this
run. Under the observed background load, timing differences are not robust enough to generalize.

Memory does not increase in these measurements: mean peak RSS is approximately **51% lower for
direct generation and 5% lower for sync**, and mean peak `heapUsed` is approximately **38% lower
for direct generation and 18% lower for sync**. The especially large direct-generation reduction
includes avoiding serialization of a 71.41 MB pretty-printed payload as a single large JSON string;
the smaller payload also reduces retained type-data allocations.

For transparency, the approximate 95% confidence intervals of the difference between the optimized
and baseline means (using the Student t multiplier for 12 samples) were:

| Difference, optimized minus baseline | 95% interval |
| --- | ---: |
| Direct conversion-only time | −2,002.53 ms to +2,528.91 ms |
| Direct time including serialization | −2,383.50 ms to +2,234.20 ms |
| Direct peak RSS | −498.7 MB to −377.6 MB |
| Direct peak `heapUsed` | −286.0 MB to −105.9 MB |
| Sync conversion-only time | −3,325.03 ms to +2,065.15 ms |
| Sync time including serialization | −3,890.28 ms to +1,787.23 ms |
| Sync peak RSS | −670.6 MB to +490.6 MB |
| Sync peak `heapUsed` | −873.3 MB to +322.5 MB |

All timing intervals span zero. Direct-generation memory intervals do not; sync memory differences
are directional but not statistically conclusive at this sample size. These intervals are descriptive
for this environment, not a universal performance guarantee. A quiesced CI host or dedicated machine
should be used for a lower-variance timing comparison.

### Conversion issues

Direct generation reported the same **10 pre-existing `BODY_TOO_LARGE` conversion issues** before
and after the change. Those issues concern generated collection example bodies, not the extracted
type-information size. The public `syncCollection` result does not expose `conversionIssues`; its
benchmark summary therefore records zero rather than attributing direct-generation issues to sync.

## How the reduction was achieved

### 1. Replace inline expansion with a body-local graph

Previously, every OpenAPI `$ref` occurrence in a type body was replaced with the referenced schema.
Deeply connected components could therefore be serialized many times in one body.

Now a reference occurrence is projected as:

```json
{
  "type": "array",
  "items": {
    "$ref": "#/definitions/Address"
  },
  "definitions": {
    "Address": {
      "type": "object",
      "properties": {
        "street": { "type": "string" },
        "city": { "type": "string" }
      },
      "required": ["street", "city"]
    }
  }
}
```

A root-level ref follows the same rule. Inline-only bodies do not acquire an empty `definitions`
property, and the JSON string serialization used for each type body remains unchanged.

### 2. Build and drain a per-body ref registry

`processSchemaWithDefinitions` in `libV2/CollectionGeneration/schemaUtils.js` creates a fresh
registry for every body. It traverses the original schema in `TYPES_GENERATION` mode, preserving
`allOf`, `anyOf`, and `oneOf` rather than using the flattened example-generation schema.

The graph builder:

- emits a local pointer at each ref occurrence;
- registers referenced targets before descending into their children;
- processes transitive refs until no registered target remains unresolved;
- reuses one definition for repeated occurrences in that body;
- represents recursive schemas through refs instead of expanding them indefinitely; and
- attaches only reachable definitions to the outermost body schema.

Registry identity is the complete original ref string, not merely its final path segment. Distinct
deep refs with the same display name receive deterministic `_1`, `_2`, and subsequent suffixes.
Names in emitted JSON Pointers are escaped (`~` as `~0`, `/` as `~1`). Chained refs are canonicalized
to their resolved target, while missing refs and alias cycles retain the existing fallback behavior.

### 3. Isolate type metadata from normal conversion

Normal conversion resolves and mutates schemas in place. A raw component snapshot is therefore
captured before request, parameter, server, or body processing. The type graph uses that snapshot,
plus its own schema cache and read/write-property caches, so local refs cannot leak into the normal
`CONVERSION` resolver or the example-generation cache.

A legacy type-resolution warm-up is retained to preserve the existing shared-schema topology used
by normal conversion and `json-schema-faker`. The type projection uses a clone of the original body
schema because that warm-up can mutate inline roots. Its ref-bearing intermediates remain confined
to the type-local context.

The two branches are consequently:

```text
Original OpenAPI schema
  ├─ Type-only graph ──> local refs + definitions ──> extractedTypes
  └─ Normal CONVERSION ──> existing schema faking ──> concrete collection bodies
```

### 4. Preserve both sync directions

For specification-to-collection sync, `syncCollection` regenerates type information with the same
definitions-based path as direct conversion, while merging only concrete collection data.

For collection-to-specification sync, the companion `collection-to-openapi` implementation expands
reached body-local refs into a temporary candidate schema and removes the synthetic root registry.
Stored/transmitted compact strings are not rewritten. Cycle detection and malformed-ref fallbacks
prevent infinite expansion and dangling local refs from leaking into a candidate specification.

The mergers compare that candidate with a dereferenced copy of the current specification, then
restore raw refs from the untouched current specification wherever the effective schema is
unchanged. A real schema edit may affect its corresponding ref; unrelated edits, such as a request
rename, do not expand unchanged refs.

## Functional validation

The implementation was validated with the following results:

| Repository / check | Result |
| --- | --- |
| `openapi-to-postman` unit suite | **1,814 passing** |
| `openapi-to-postman` system suite | **33 passing** |
| `openapi-to-postman` build and lint | Passed |
| `collection-to-openapi` complete suite | **395 passing** |
| `collection-to-openapi` build and lint | Passed |
| Deterministic QuickSight generated-body comparison | **1,665 / 1,665 identical** |
| Existing direct-generation conversion issues | **10 before and after** |

Focused tests cover the exact `Address` shape, shared/transitive/recursive refs, root refs, composite
and map keywords, raw refs across operations, pointer escaping, deep-pointer collisions, missing
refs, alias cycles, inline-only compatibility, and both `syncExamples` modes.

Reverse-sync tests use public `syncSpecification` with compact type-data strings. They cover OAS
2.0, 3.0, 3.1, and 3.2—including `additionalOperations`—plus unchanged-ref preservation, unrelated
operation edits, selective schema changes, nested/shared refs, cycles, malformed refs, input
non-mutation, and idempotence.

### Deterministic example comparison

`json-schema-faker` uses random values and depends on shared-schema object topology. Comparing two
independently generated collections without controlling randomness can therefore report irrelevant
example differences.

For the functional benchmark, baseline and optimized conversions were run in separate processes
with the same seeded `Math.random` sequence. Both runs ended at random state `2920688927`, and all
1,665 request/response body strings matched. The collection-body digest was:

```text
e93cb8af16850e0206f3601612a99601c7176a4fe30403bd87a35966d387ca4a
```

This seeded check complements—not replaces—the ordinary generation/sync regression suites.

## Reproducing the measurements

### Size and schema validation

The diagnostic entry point is `scripts/compareTypeInformationSize.js`. Run it from the checkout
whose built `dist/index.js` should be measured. The `--mode` argument labels the implementation; it
does not switch production behavior.

```sh
# From the baseline checkout
node /path/to/scripts/compareTypeInformationSize.js \
  /path/to/quicksight-openapi.json \
  --mode=inline --output=/tmp/quicksight-types-before.json

# From the optimized checkout
node scripts/compareTypeInformationSize.js test/data/quicksight-openapi.json \
  --mode=definitions --output=/tmp/quicksight-types-after.json

# Compare compact summaries
node scripts/compareTypeInformationSize.js \
  --compare=/tmp/quicksight-types-before.json,/tmp/quicksight-types-after.json
```

For sync, add `--api=syncCollection` to each capture and compare with:

```sh
node scripts/compareTypeInformationSize.js \
  --api=syncCollection --compare-sync \
  --before=/tmp/quicksight-sync-types-before.json \
  --after=/tmp/quicksight-sync-types-after.json
```

`TYPE_COMPARISON_COLLECTION=/path/to/control-collection.json` supplies a fixed control collection
to sync. The input document and control collection are cloned before conversion so a run cannot
reuse mutations from an earlier run.

For deterministic full-collection captures, include the collection and final RNG state in each
capture JSON, then use:

```sh
node scripts/compareTypeInformationSize.js \
  --compare-bodies=/tmp/quicksight-baseline-capture.json,/tmp/quicksight-after-capture.json
```

This mode fails if the final random states or collection-body hashes differ. Unseeded type-summary
comparisons print a reminder instead of treating random example differences as a schema regression.

### Time and memory

Run the performance script from either checkout, pointing `--baseline` and `--optimized` to two
freshly built checkout roots. Use the same script revision on both sides. The worker automatically
uses the checkout's `dist/index.js`, so no package needs to be installed globally.

```sh
node scripts/benchmarkTypeGenerationPerformance.js \
  --baseline=/tmp/openapi-to-postman-baseline \
  --optimized=. \
  --input=test/data/quicksight-openapi.json \
  --control=/tmp/quicksight-control-collection.json \
  --runs=12 --warmup=2 \
  --output=/tmp/type-generation-performance.json
```

The control collection is optional. Omit `--control` to sync against an empty collection, as in the
runs documented here. `--apis=convertV2WithTypes` limits the run to direct generation; the default
covers both public APIs. The output file contains every raw sample and the summary statistics. Run
timing experiments on a quiet machine and avoid concurrently rebuilding either checkout.

## Scope and interpretation

- Definitions are intentionally **per request/response body**, not global across a specification.
  The payload reduction is therefore smaller than a hypothetical whole-document registry, but it
  preserves the established type-data API and allows each body schema to resolve independently.
- Recursive type schemas remain finite graphs. Normal example generation retains its existing
  recursion handling; this work does not attempt to improve recursive examples.
- The shared projected-definition figure is an approximation assembled from emitted definitions,
  not an alternative serialized output or a lower-bound proof.
- Only v2 body type information is affected. Header, query, and path parameter type arrays retain
  their existing representation.
- The benchmark uses one large, reference-heavy specification. Results on other documents depend
  on ref density, nesting, repetition, and the amount of descriptive metadata.
