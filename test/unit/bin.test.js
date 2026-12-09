var expect = require('chai').expect,
  fs = require('fs'),
  os = require('os'),
  path = require('path'),
  execFile = require('util').promisify(require('child_process').execFile),
  exec = require('child_process').exec,
  collection;

describe('openapi2postmanv2 ', function() {
  const tempOutputFile = 'tempOutput.json';

  after(function () {
    if (fs.existsSync(tempOutputFile)) {
      fs.unlinkSync(tempOutputFile);
    }
  });

  it('should print to console', function(done) {
    exec('./bin/openapi2postmanv2.js -s test/data/valid_openapi/petstore.json', function(err, stdout) {
      expect(err).to.be.null;
      expect(stdout).to.include('Swagger Petstore');
      done();
    });
  });

  it('should print to file', function(done) {
    exec('./bin/openapi2postmanv2.js -s test/data/valid_openapi/petstore.json -o tempOutput.json', function(err) {
      expect(err).to.be.null;
      fs.readFile(tempOutputFile, 'utf8', (err, data) => {
        collection = JSON.parse(data);
        expect(collection.info.name).to.equal('Swagger Petstore');
        expect(collection.item.length).to.equal(1);
        done();
      });
    });
  });

  describe('local file references', function () {
    const cli = path.resolve(__dirname, '../../bin/openapi2postmanv2.js'),
      spec = path.resolve(__dirname, '../data/toBundleExamples/referenced_path/root.yaml');
    let directory, output;

    beforeEach(function () {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-cli-'));
      output = path.join(directory, 'collection.json');
    });

    afterEach(function () {
      fs.rmSync(directory, { recursive: true, force: true });
    });

    ['convert', 'sync'].forEach(function (mode) {
      it('should ' + mode + ' a referenced operation and its response schema', async function () {
        const args = [cli, '-s', spec, '-o', output];
        if (mode === 'sync') {
          fs.writeFileSync(output, JSON.stringify({ info: { name: 'Pets' }, item: [] }));
          args.push('--sync', output);
        }
        await execFile(process.execPath, args, { cwd: directory });
        const items = JSON.parse(fs.readFileSync(output, 'utf8')).item,
          pets = items.find((folder) => { return folder.name === 'pets'; }).item[0];

        expect(pets.request.method).to.equal('GET');
        expect(pets.request.url.path).to.deep.equal(['pets']);
        expect(JSON.parse(pets.response[0].body)).to.include.keys('id', 'name', 'tag');
      });
    });

    it('should report a missing file before writing the collection', async function () {
      const entry = path.join(directory, 'root.yaml');
      fs.copyFileSync(spec, entry);
      let failure;
      try {
        await execFile(process.execPath, [cli, '-s', entry, '-o', output]);
      }
      catch (err) {
        failure = err;
      }
      expect(failure).to.have.property('code', 1);
      expect(failure.stderr).to.include('path.yaml');
      expect(fs.existsSync(output)).to.equal(false);
    });
  });

  it('should show appropriate messages for invalid input', function (done) {
    exec('./bin/openapi2postmanv2.js -s test/data/invalid_openapi/multiple-components.yaml',
      function(err, stdout, stderr) {
        expect(err).to.be.null;
        expect(stderr).to.include('duplicated mapping key');
        done();
      });
  });

  it('should accept --sync-options flag with --sync', function(done) {
    const tempSyncFile = 'tempSyncOutput.json';
    const tempCollectionFile = 'tempCollection.json';

    // First, generate a collection from the spec
    exec('./bin/openapi2postmanv2.js -s examples/petstore.yaml -o ' + tempCollectionFile, function(err) {
      expect(err).to.be.null;

      // Then sync it with sync options
      exec('./bin/openapi2postmanv2.js -s examples/petstore.yaml --sync ' + tempCollectionFile + ' ' +
        '--sync-options syncExamples=true -o ' + tempSyncFile, function(err, stdout) {
        // Cleanup
        if (fs.existsSync(tempSyncFile)) {
          fs.unlinkSync(tempSyncFile);
        }
        if (fs.existsSync(tempCollectionFile)) {
          fs.unlinkSync(tempCollectionFile);
        }

        expect(err).to.be.null;
        expect(stdout).to.include('Writing synced collection to file');
        done();
      });
    });
  });

  it('should accept --sync-options-config flag with --sync', function(done) {
    const tempSyncFile = 'tempSyncOutput2.json';
    const tempSyncConfigFile = 'tempSyncConfig.json';
    const tempCollectionFile = 'tempCollection2.json';

    // Create a temporary sync options config file
    fs.writeFileSync(tempSyncConfigFile, JSON.stringify({ syncExamples: true }, null, 2));

    // First, generate a collection from the spec
    exec('./bin/openapi2postmanv2.js -s examples/petstore.yaml -o ' + tempCollectionFile, function(err) {
      expect(err).to.be.null;

      // Then sync it with sync options config
      exec('./bin/openapi2postmanv2.js -s examples/petstore.yaml --sync ' + tempCollectionFile + ' ' +
        '--sync-options-config ' + tempSyncConfigFile + ' -o ' + tempSyncFile, function(err, stdout) {
        // Cleanup
        if (fs.existsSync(tempSyncFile)) {
          fs.unlinkSync(tempSyncFile);
        }
        if (fs.existsSync(tempCollectionFile)) {
          fs.unlinkSync(tempCollectionFile);
        }
        if (fs.existsSync(tempSyncConfigFile)) {
          fs.unlinkSync(tempSyncConfigFile);
        }

        expect(err).to.be.null;
        expect(stdout).to.include('Writing synced collection to file');
        done();
      });
    });
  });
});
