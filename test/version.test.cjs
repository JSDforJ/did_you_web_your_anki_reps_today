const test = require('node:test');
const assert = require('node:assert/strict');

async function loadVersionModule() {
  return import('../version.mjs');
}

test('uses a version tag as the extension version', async () => {
  const { deriveExtensionVersion } = await loadVersionModule();
  assert.deepEqual(
    deriveExtensionVersion({
      exactTag: 'v1.2.3',
      description: null,
      sha: 'abc1234',
      commitCount: 10,
    }),
    { version: '1.2.3', versionName: 'v1.2.3' },
  );
});

test('rejects tags that are not valid extension versions', async () => {
  const { deriveExtensionVersion } = await loadVersionModule();
  assert.throws(
    () =>
      deriveExtensionVersion({
        exactTag: 'v1.2.3-beta',
        description: null,
        sha: 'abc1234',
        commitCount: 10,
      }),
    /Tag v1\.2\.3-beta is not a valid extension version tag/,
  );
});

test('uses commit metadata after a version tag', async () => {
  const { deriveExtensionVersion } = await loadVersionModule();
  assert.deepEqual(
    deriveExtensionVersion({
      exactTag: null,
      description: 'v1.2.3-4-gabc1234',
      sha: 'abc1234',
      commitCount: 10,
    }),
    { version: '1.2.3.4', versionName: 'abc1234' },
  );
});

test('increments the last component after a four-part version tag', async () => {
  const { deriveExtensionVersion } = await loadVersionModule();
  assert.deepEqual(
    deriveExtensionVersion({
      exactTag: null,
      description: 'v1.2.3.4-2-gabc1234',
      sha: 'abc1234',
      commitCount: 10,
    }),
    { version: '1.2.3.6', versionName: 'abc1234' },
  );
});

test('uses the commit count before any version tag exists', async () => {
  const { deriveExtensionVersion } = await loadVersionModule();
  assert.deepEqual(
    deriveExtensionVersion({
      exactTag: null,
      description: null,
      sha: 'abc1234',
      commitCount: 6,
    }),
    { version: '0.0.0.6', versionName: 'abc1234' },
  );
});

test('rejects versions that exceed the browser component limit', async () => {
  const { deriveExtensionVersion } = await loadVersionModule();
  assert.throws(
    () =>
      deriveExtensionVersion({
        exactTag: 'v70000.0.0',
        description: null,
        sha: 'abc1234',
        commitCount: 10,
      }),
    /not a valid extension version tag/,
  );
});
