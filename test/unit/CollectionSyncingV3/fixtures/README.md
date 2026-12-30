# v3 sync fixtures

Static fixtures for `syncV3Collection`, run by `../CollectionSyncingV3.test.js`. They are generated, not
hand-written: don't edit them, regenerate them.

## What a fixture is

Each `<group>/<name>.json` holds one sync case:

| Field | What it is |
|---|---|
| `name`, `specificationType` | The case, as named in the v2 fixture it comes from |
| `source` | The v2 fixture (or RAML scenario) it was generated from, and the api-specification-service commit |
| `syncOptions`, `syncAllCollectionVariables` | What the sync is run with |
| `stored` | The collection as stored before the sync (v3, with stable ids) |
| `latest` | The collection generated from the final specification, prepared for the v3 sync (v3, no ids) |
| `expected` | The collection after the sync: the oracle |
| `transforms` | The named v3 differences the round-trip check applied (see below) |

The runner syncs `latest` into `stored`, applies the computed ops and root patch with a client-side stand-in for
collection-service (`../applyV3MutationOps.js`, which rejects what collection-service rejects), and checks:

- the result equals `expected` (ids aside; values collection-service stores the same compare equal; JSON bodies
  compare parsed);
- the sync writes something exactly when `expected` differs from `stored`;
- syncing the result again writes nothing;
- the inputs aren't mutated.

## Where they come from

`latest` can only be produced with `@postman/runtime.models` (the v2.1 → v3 converter collection-service uses),
which this public package can't depend on, so the fixtures are generated in
[api-specification-service](https://github.com/postman-eng/api-specification-service), from its v2 sync fixtures
(`test/unit/CollectionGenerationAndSyncing/fixtures`: OpenAPI 2.0 / 3.0 / 3.1 / 3.2, single- and multi-file), plus
its OpenAPI 3.0 and RAML 1.0 sync scenarios (`OpenAPI3/syncScenarios.js`, `RAML1/syncScenarios.js`: a collection
generated from one spec, edited by the user, synced with another), by
`test/unit/CollectionGenerationAndSyncing/v3Fixtures/generate.js`:

- `stored`: the stored v2 collection (the fixture's `initialState.collection`, or the scenario's edited one),
  normalised like the v2 fixture test does, converted to v3;
- `latest`: the collection the service generates from the final spec, converted to v3 with its type data inline as
  `$type`;
- `expected`: the v2 sync's result for these inputs, converted the same way. For the OpenAPI fixtures it must equal
  the fixture's hand-checked `finalState.collection` under the v2 fixture test's own normalisation, so it is the
  blessed result, in the exact item order the v2 sync produces (which that normalisation hides). Scenarios have no
  hand-made final collection.

The generator never runs `syncV3Collection`: the expected results come from the v2 sync's fixtures, not from the
code under test.

Before writing a fixture the generator checks that:

- for OpenAPI, the v2 sync's result equals `finalState.collection` (the v2 fixture test's assertion);
- `stored` and `expected` convert back to the v2 collections they came from (under the v2 fixture test's
  normalisation, plus the forms a v2 collection holds one value in: description objects and strings, preview
  language case, empty bodies, empty settings, variable types), apart from the named transforms.

A fixture that fails a check is reported with a field-level diff and isn't written.

### Named transforms

| Transform | Why |
|---|---|
| `default-response-coerced-to-200` | v3 requires a status code, so a code-less (OpenAPI `default`) response is stored as `200 OK` |
| `v2-only-raw-header-family-dropped` | `body.options.raw.headerFamily` is a v2-only body option with no v3 field |
| `v3-auth-credential-keys-only` | A v3 auth stores only its type's credential keys, in schema order (e.g. OAuth 2 has no `deviceAuthorizationUrl`) |

## Regenerating

From an api-specification-service checkout next to this one (Node 24, MySQL for its unit bootstrap):

```sh
V3_FIXTURES_OUT_DIR=../openapi-to-postman/test/unit/CollectionSyncingV3/fixtures npm run generate-v3-sync-fixtures
```

`V3_FIXTURES_GREP=<regex>` limits it to matching fixtures. Generation is deterministic apart from values the
converter fakes at random (an enum example in `OpenAPI32/shouldPreserveParamValues.json`), so regenerating unchanged
inputs rewrites identical files otherwise; any other diff means the v2 fixtures, the generated collections or the
conversion changed.
`../generation-report.json` lists every fixture with its node counts and transforms.
