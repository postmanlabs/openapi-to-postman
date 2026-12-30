# Sync Options

This document describes the available options for syncing OpenAPI specifications with existing Postman collections using the `syncCollection` functionality.

## Available Sync Options

| id | type | default | description | version |
|---|---|---|---|---|
| syncExamples | boolean | false | Whether to sync response examples from the OpenAPI specification to the collection. When enabled, response examples in the spec will be synced with existing collection responses. | v2 |
| deleteOrphanedRequests | boolean | false | Whether to delete requests and folders that exist in the collection but no longer exist in the OpenAPI specification. When disabled (default), such orphans are preserved to avoid unintentional data loss. | v2 |

### v3 collections

`syncV3Collection(latest, stored, syncOptions, options)` syncs a collection in the Postman v3 model and takes the same sync options. Its extra `options` are `syncAllCollectionVariables` (sync every variable the specification generates, never dropping any, instead of only the `baseUrl*` server variables and those they reference), `collectionId` (the root's id, when `stored` has none), `mintId` (mints the ids of created items) and `maxDeleteTargets` (most targets per `delete` op, an integer from 1 to 400, 400 by default).

## Usage

### CLI Usage

#### Using inline sync options:
```bash
openapi2postmanv2 -s spec.yaml --sync collection.json --sync-options syncExamples=true -o synced.json
```

#### Using sync options config file:
```bash
openapi2postmanv2 -s spec.yaml --sync collection.json --sync-options-config sync-options.json -o synced.json
```

**sync-options.json:**
```json
{
  "syncExamples": true
}
```
