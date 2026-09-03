#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';

const outputDir = resolve(process.argv[2] || 'dist-qoder-runtime');
const manifestNames = (await readdir(outputDir))
  .filter((name) => /^qoder-runtime(?:-cn)?-manifest\.json$/u.test(name))
  .sort();
if (manifestNames.length !== 1) {
  throw new Error('Publish exactly one Qoder Runtime edition at a time');
}
const manifestName = manifestNames[0];
const manifest = JSON.parse(await readFile(join(outputDir, manifestName), 'utf8'));
const edition = manifest.edition === 'cn' ? 'cn' : 'global';
const repository = process.env.AGENT_WORKER_REPOSITORY || 'hedgehog-finance/agent-worker';
const releaseTag = manifest.releaseTag;
const token = process.env.AGENT_WORKER_RELEASE_TOKEN;
const releaseEnv = { ...process.env, GH_TOKEN: token };

if (edition === 'global' && process.env.QODER_REDISTRIBUTION_AUTHORIZED !== 'true') {
  throw new Error('QODER_REDISTRIBUTION_AUTHORIZED=true is required before publishing Qoder global binaries');
}
if (edition === 'cn' && process.env.QODERCN_REDISTRIBUTION_AUTHORIZED !== 'true') {
  throw new Error('QODERCN_REDISTRIBUTION_AUTHORIZED=true is required before publishing Qoder CN binaries');
}
if (!token) throw new Error('AGENT_WORKER_RELEASE_TOKEN is required');

function run(command, args, { capture = false, allowFailure = false } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      env: releaseEnv,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    let stdout = '';
    let stderr = '';
    if (capture) {
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
    }
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0 || allowFailure) resolvePromise({ code, stdout, stderr });
      else reject(new Error(`${command} failed (${code ?? signal})${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  });
}

async function digest(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return { size: (await stat(path)).size, sha256: hash.digest('hex') };
}

async function assertSameFile(localPath, remotePath) {
  const [local, remote] = await Promise.all([digest(localPath), digest(remotePath)]);
  if (local.size !== remote.size || local.sha256 !== remote.sha256) {
    throw new Error(`Refusing to overwrite immutable Release asset: ${basename(localPath)}`);
  }
}

async function readRelease() {
  const result = await run('gh', [
    'release', 'view', releaseTag,
    '--repo', repository,
    '--json', 'isDraft,isPrerelease,assets,url',
  ], { capture: true, allowFailure: true });
  if (result.code !== 0) return null;
  return JSON.parse(result.stdout);
}

let release = await readRelease();
if (!release) {
  const editionLabel = edition === 'cn' ? 'Qoder CN' : 'Qoder';
  await run('gh', [
    'release', 'create', releaseTag,
    '--repo', repository,
    '--title', `${editionLabel} Runtime SDK ${manifest.sdkVersion} / Worker ${manifest.workerVersion}`,
    '--notes', `Self-contained ${editionLabel} Runtime for Hedgehog Gateway. Qoder and third-party components retain their own licenses and terms.`,
    '--draft',
  ]);
  release = await readRelease();
}
if (!release) throw new Error('Unable to create or inspect the GitHub Release');

const filenames = [
  ...Object.values(manifest.artifacts).map((artifact) => artifact.filename),
  manifestName,
  'SHA256SUMS',
];
const existingAssets = new Set(release.assets.map((asset) => asset.name));

for (const filename of filenames) {
  const localPath = join(outputDir, filename);
  await stat(localPath);
  if (existingAssets.has(filename)) {
    const comparisonDir = await mkdtemp(join(tmpdir(), 'qoder-release-asset-'));
    try {
      await run('gh', [
        'release', 'download', releaseTag,
        '--repo', repository,
        '--pattern', filename,
        '--dir', comparisonDir,
      ]);
      await assertSameFile(localPath, join(comparisonDir, filename));
    } finally {
      await rm(comparisonDir, { recursive: true, force: true });
    }
    continue;
  }
  await run('gh', ['release', 'upload', releaseTag, '--repo', repository, localPath]);
}

const verificationDir = await mkdtemp(join(tmpdir(), 'qoder-release-verify-'));
try {
  await run('gh', [
    'release', 'download', releaseTag,
    '--repo', repository,
    '--dir', verificationDir,
  ]);
  for (const filename of filenames) {
    await assertSameFile(join(outputDir, filename), join(verificationDir, filename));
  }
} finally {
  await rm(verificationDir, { recursive: true, force: true });
}

if (release.isDraft) {
  await run('gh', ['release', 'edit', releaseTag, '--repo', repository, '--draft=false']);
}
const published = await readRelease();
if (!published || published.isDraft || published.isPrerelease) {
  throw new Error('Release did not reach the expected published state');
}
process.stdout.write(`${published.url}\n`);
