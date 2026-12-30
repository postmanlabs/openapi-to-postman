/*
  Runs syncV3Collection over every generated v3 sync fixture (fixtures/<group>/<name>.json; see fixtures/README.md
  for how they were made). For each one, the computed writes applied to `stored` (with a client-side stand-in for
  collection-service that rejects what it rejects) must give `expected`, and syncing that result again must write
  nothing.
*/
const fs = require('fs'),
  path = require('path'),
  { expect } = require('chai'),
  { syncV3Collection } = require('../../../dist/index.js'),
  { applyOps } = require('./applyV3MutationOps.js'),
  { canonical, differences } = require('./canonical.js'),
  FIXTURES_DIR = path.join(__dirname, 'fixtures'),
  groups = fs.readdirSync(FIXTURES_DIR).filter((entry) => {
    return fs.statSync(path.join(FIXTURES_DIR, entry)).isDirectory();
  }),
  mintIds = () => {
    let counter = 0;

    return () => {
      counter += 1;

      return `new${String(counter).padStart(21, '0')}`;
    };
  },
  sync = (fixture, latest, stored) => {
    return syncV3Collection(latest, stored, fixture.syncOptions, {
      syncAllCollectionVariables: fixture.syncAllCollectionVariables,
      mintId: mintIds()
    });
  };

describe('syncV3Collection fixtures', function () {
  it('has fixtures to run', function () {
    expect(groups).to.not.be.empty;
  });

  groups.forEach((group) => {
    describe(group, function () {
      fs.readdirSync(path.join(FIXTURES_DIR, group))
        .filter((file) => {
          return file.endsWith('.json');
        })
        .sort()
        .forEach((file) => {
          const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, group, file), 'utf8'));

          describe(`[${fixture.specificationType}] ${fixture.name}`, function () {
            const { ops, rootPatch } = sync(fixture, fixture.latest, fixture.stored),
              synced = applyOps(fixture.stored, ops, rootPatch);

            it('syncs the stored collection to the expected one', function () {
              const diff = differences(canonical(fixture.expected), canonical(synced));

              expect(diff, `synced collection differs from the expected one:\n  ${diff.join('\n  ')}`).to.be.empty;
            });

            it('writes something exactly when the collection changes', function () {
              const changes = differences(canonical(fixture.stored), canonical(fixture.expected)).length > 0;

              expect(ops.length + rootPatch.length > 0).to.equal(changes);
            });

            it('writes nothing when synced again', function () {
              const resync = sync(fixture, fixture.latest, synced);

              expect(resync.ops, 'item ops on re-sync').to.be.empty;
              expect(resync.rootPatch, 'root patch on re-sync').to.be.empty;
            });

            it('does not mutate its inputs', function () {
              const latest = JSON.parse(JSON.stringify(fixture.latest)),
                stored = JSON.parse(JSON.stringify(fixture.stored));

              sync(fixture, latest, stored);

              expect(latest).to.eql(fixture.latest);
              expect(stored).to.eql(fixture.stored);
            });
          });
        });
    });
  });
});
