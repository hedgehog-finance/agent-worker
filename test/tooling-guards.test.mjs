import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
function run(script, args = [], env = {}) {
  const result = spawnSync(process.execPath, [join(projectRoot, 'scripts', script), ...args], {
    cwd: projectRoot,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}
function expectFailure(result, message) {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, message);
}

for (const [name, value, expected] of [
  ['missing CDN configuration', '', /QODER_RUNTIME_CDN_BASE is required/],
  ['insecure CDN configuration', 'http://example.com/runtimes', /must be an HTTPS base URL/],
  ['credential-bearing CDN configuration', 'https://user:secret@example.com/runtimes', /without credentials/],
]) {
  test(`build rejects ${name} before installing or downloading`, () => {
    expectFailure(run('build-qoder-runtime.mjs', [], { QODER_RUNTIME_CDN_BASE: value }), expected);
  });
}

test('build rejects an unknown edition', () => {
  expectFailure(run('build-qoder-runtime.mjs', ['--edition=unknown'], {
    QODER_RUNTIME_CDN_BASE: 'https://example.com/runtimes',
  }), /Unsupported Qoder edition/);
});

test('build preserves an earlier candidate directory', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-existing-candidate-'));
  const marker = join(directory, 'previous.tar.gz');
  try {
    writeFileSync(marker, 'previous candidate');
    expectFailure(run('build-qoder-runtime.mjs', [directory, '--edition=all'], {
      QODER_RUNTIME_CDN_BASE: 'https://example.com/runtimes',
    }), /Output directory is not empty/);
    assert.equal(readFileSync(marker, 'utf8'), 'previous candidate');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('native platform guard accepts the actual platform and Node version', () => {
  const result = run('verify-agent-platform.mjs', [], {
    AGENT_TEST_TARGET: `${process.platform}-${process.arch}`,
    AGENT_TEST_NODE: process.versions.node,
  });
  assert.equal(result.status, 0, result.stderr);
});

test('native platform guard rejects a mislabeled runner', () => {
  expectFailure(run('verify-agent-platform.mjs', [], {
    AGENT_TEST_TARGET: 'wrong-platform', AGENT_TEST_NODE: process.versions.node,
  }), /Expected wrong-platform/);
});

test('native platform guard rejects the wrong Node baseline', () => {
  expectFailure(run('verify-agent-platform.mjs', [], {
    AGENT_TEST_TARGET: `${process.platform}-${process.arch}`, AGENT_TEST_NODE: '0.0.0',
  }), /Expected Node 0.0.0/);
});

for (const [edition, flag] of [
  ['global', 'QODER_REDISTRIBUTION_AUTHORIZED'],
  ['cn', 'QODERCN_REDISTRIBUTION_AUTHORIZED'],
]) {
  test(`publication requires explicit ${edition} redistribution authorization`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'qoder-publication-gate-'));
    try {
      const name = edition === 'cn' ? 'qoder-runtime-cn-manifest.json' : 'qoder-runtime-manifest.json';
      writeFileSync(join(directory, name), JSON.stringify({ edition, releaseTag: 'not-a-release' }));
      // An empty PATH and fake token ensure a regression cannot reach GitHub.
      expectFailure(run('publish-github-release.mjs', [directory], {
        PATH: '', GH_TOKEN: '', AGENT_WORKER_RELEASE_TOKEN: 'unit-test-not-a-token',
        QODER_REDISTRIBUTION_AUTHORIZED: '', QODERCN_REDISTRIBUTION_AUTHORIZED: '',
      }), new RegExp(`${flag}=true is required`));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
