const fs = require('fs'),
  path = require('path'),
  { bundle } = require('../dist/index.js'),
  parse = require('../lib/parse'),
  { getReferences } = require('../lib/relatedFiles'),
  { isExtRef, removeLocalReferenceFromPath } = require('../lib/jsonPointer'),
  { getVersionFromSpec } = require('../lib/common/versionUtils');

/**
 * Check the resolved path before looking it up, and its actual location before reading it.
 * @param {string} directory - Root directory of the specification
 * @param {string} file - Absolute file path
 * @returns {void}
 */
function checkLocalPath(directory, file) {
  const relative = path.relative(directory, file);

  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw new Error(`Referenced file is outside the specification directory: ${file}`);
  }
}

/**
 * Load a CLI spec and its local references. Give the bundler paths relative to
 * the entry file's directory so nested references have the same base on every OS.
 * @param {string} inputFile - Absolute path to the entry file
 * @returns {Promise<string>} Specification ready for conversion or sync
 */
module.exports = async function readSpec(inputFile) {
  const rootDir = fs.realpathSync(path.dirname(inputFile)),
    rootName = path.basename(inputFile),
    content = fs.readFileSync(inputFile, 'utf8'),
    files = new Map([[rootName, { fileName: rootName, content }]]);
  let version,
    hasFileReferences = false;

  for (const file of files.values()) {
    const parsed = parse.getOasObject(file.content);

    if (!parsed.result) {
      if (file.fileName === rootName) {
        return content; // Keep the converter's normal diagnostic for an invalid entry file.
      }
      throw new Error(`Invalid referenced file ${file.fileName}: ${parsed.reason}`);
    }
    if (file.fileName === rootName) {
      version = getVersionFromSpec(parsed.oasObject);
    }
    for (const reference of getReferences(parsed.oasObject, isExtRef, removeLocalReferenceFromPath)) {
      const name = path.posix.join(path.posix.dirname(file.fileName), reference.path);

      hasFileReferences = true;
      if (path.isAbsolute(reference.path)) {
        throw new Error(`Expected a relative file reference: ${reference.path}`);
      }
      if (files.has(name)) {
        continue;
      }
      const resolved = path.resolve(rootDir, decodeURIComponent(name));
      checkLocalPath(rootDir, resolved);
      const real = fs.realpathSync(resolved);
      checkLocalPath(rootDir, real);
      if (!fs.statSync(real).isFile()) {
        throw new Error(`Expected a regular file: ${name}`);
      }
      files.set(name, { fileName: name, content: fs.readFileSync(real, 'utf8') });
    }
  }
  if (!hasFileReferences) {
    return content;
  }
  const result = await bundle({
    type: 'multiFile',
    origin: 'browser', // The bundle uses portable POSIX names, independently of the host filesystem.
    specificationVersion: version,
    rootFiles: [{ path: rootName }],
    data: Array.from(files.values()),
    bundleFormat: 'JSON'
  });

  if (!result.result) {
    throw new Error(result.reason || 'Could not bundle the input specification.');
  }
  return result.output.data[0].bundledContent;
};
