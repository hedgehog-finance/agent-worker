#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import * as tar from 'tar';

const target = `${process.platform}-${process.arch}`;
const supported = new Set(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']);
if (!supported.has(target)) throw new Error(`Unsupported verification target: ${target}`);
const outputDir = resolve(process.argv[2] || 'dist-qoder-runtime');
const manifestNames = (await readdir(outputDir))
  .filter((name) => /^qoder-runtime(?:-cn)?-manifest\.json$/u.test(name))
  .sort();
if (manifestNames.length === 0) throw new Error('No Qoder Runtime manifests found');

async function sha256(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

async function verifyManifest(manifestName) {
  const manifest = JSON.parse(await readFile(join(outputDir, manifestName), 'utf8'));
  const edition = manifest.edition === 'cn' ? 'cn' : 'global';
  const sdkPackageName = manifest.sdkPackage ?? '@qoder-ai/qoder-agent-sdk';
  const artifact = manifest.artifacts[target];
  if (!artifact) throw new Error(`Manifest artifact missing: ${edition}/${target}`);

  const workDir = await mkdtemp(join(tmpdir(), `qoder-${edition}-runtime-verify-`));
  try {
    const archive = join(outputDir, artifact.filename);
    if ((await stat(archive)).size !== artifact.size || await sha256(archive) !== artifact.sha256) {
      throw new Error(`Archive size or SHA-256 mismatch: ${edition}`);
    }
    await tar.t({
      file: archive,
      strict: true,
      onentry: (entry) => {
        const path = entry.path.replaceAll('\\', '/');
        if (!(path === 'qoder-runtime' || path.startsWith('qoder-runtime/'))
          || path.split('/').includes('..')
          || !['File', 'OldFile', 'Directory'].includes(entry.type)) throw new Error(`Unsafe archive entry: ${entry.path}`);
      },
    });
    await tar.x({ file: archive, cwd: workDir, strict: true });
    const root = join(workDir, 'qoder-runtime');
    const identity = JSON.parse(await readFile(join(root, 'runtime-identity.json'), 'utf8'));
    if ((identity.edition ?? 'global') !== edition
      || identity.sdk.name !== sdkPackageName
      || identity.sdk.version !== manifest.sdkVersion
      || identity.worker.version !== manifest.workerVersion
      || identity.target !== target) throw new Error(`Runtime identity mismatch: ${edition}`);
    const sdkRoot = join(root, 'node_modules', sdkPackageName);
    const sdkPackage = JSON.parse(await readFile(join(sdkRoot, 'package.json'), 'utf8'));
    const workerInfo = JSON.parse(await readFile(join(sdkRoot, 'dist/_worker/runtime-info.json'), 'utf8'));
    if (sdkPackage.name !== sdkPackageName
      || sdkPackage.version !== manifest.sdkVersion
      || workerInfo.name !== 'qoder-worker-runtime'
      || workerInfo.version !== manifest.workerVersion
      || workerInfo.target !== target
      || workerInfo.build?.site !== edition) throw new Error(`SDK or Worker package identity mismatch: ${edition}`);
    await stat(join(sdkRoot, 'LICENSE'));
    const fileManifest = JSON.parse(await readFile(join(root, 'runtime-files.json'), 'utf8'));
    if (fileManifest.schemaVersion !== 1 || !Array.isArray(fileManifest.files) || fileManifest.files.length === 0) {
      throw new Error('Runtime file inventory missing');
    }
    for (const file of fileManifest.files) {
      const path = resolve(root, file.path);
      const pathWithinRoot = relative(resolve(root), path);
      if (pathWithinRoot.startsWith('..') || isAbsolute(pathWithinRoot)) throw new Error(`Runtime file inventory escaped: ${file.path}`);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== file.size || await sha256(path) !== file.sha256) {
        throw new Error(`Runtime file inventory mismatch: ${file.path}`);
      }
    }
    const sdk = await import(pathToFileURL(join(root, identity.sdkEntry)).href);
    const workerEntry = join(root, identity.workerEntry);
    const resolvedWorker = await sdk.resolveQoderWorkerRuntimePath(workerEntry);
    if (resolvedWorker !== workerEntry) throw new Error(`Worker path resolution mismatch: ${edition}`);
    try {
      const warm = await sdk.startup({
        options: {
          auth: { type: 'accessToken', accessToken: 'qoder-runtime-release-smoke-test' },
          cwd: root,
          pathToQoderCLIExecutable: workerEntry,
          executable: process.execPath,
        },
        initializeTimeoutMs: 30_000,
      });
      await warm.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stderr = error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr
        : '';
      const diagnostic = `${message}\n${stderr}`;
      const reachedExpectedExternalGate = /transport closed|auth(?:entication|orization)?|unauthori[sz]ed|access token|login|network|fetch failed|econn|enotfound|etimedout|certificate|billing/i.test(diagnostic);
      if (!reachedExpectedExternalGate) throw error;
      process.stdout.write(`Worker startup reached expected ${edition} auth/network gate: ${stderr.split('\n')[0] || message}\n`);
    }
    process.stdout.write(`Verified ${edition}/${target}\n`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

for (const manifestName of manifestNames) await verifyManifest(manifestName);
