#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import * as tar from 'tar';

const SDK_VERSION = '1.0.30';
const WORKER_VERSION = '1.1.35';
const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'];
const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_ROOT, '..');
const OUTPUT_DIR = resolve(process.argv[2] || join(PROJECT_ROOT, 'dist-qoder-runtime'));
const CDN_BASE = requiredHttpsBaseUrl('QODER_RUNTIME_CDN_BASE');
const REPOSITORY = process.env.AGENT_WORKER_REPOSITORY || 'hedgehog-finance/agent-worker';
const RELEASE_TAG = `qoder-runtime-v${SDK_VERSION}-worker-${WORKER_VERSION}`;
const GITHUB_BASE = `https://github.com/${REPOSITORY}/releases/download/${RELEASE_TAG}`;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

function requiredHttpsBaseUrl(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS base URL without credentials, query, or fragment`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function assertSafeOutputDirectory(path) {
  const root = parse(path).root;
  if (path === root || path === resolve(homedir()) || path === PROJECT_ROOT || path === SCRIPT_ROOT) {
    throw new Error(`Refusing unsafe output directory: ${path}`);
  }
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} failed (${code ?? signal})`));
    });
  });
}

async function download(url, destination) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${url}`);
  await pipeline(response.body, createWriteStream(destination, { mode: 0o600 }));
}

function isSafeWorkerArchiveEntry(path, type) {
  const normalized = path.replaceAll('\\', '/');
  const safePath = normalized === 'qoder-worker-runtime'
    || (normalized.startsWith('qoder-worker-runtime/') && !normalized.split('/').includes('..'));
  return safePath && ['File', 'OldFile', 'Directory'].includes(type);
}

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function collectRuntimeFiles(root, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    const relativePath = relative(root, absolute).replaceAll('\\', '/');
    if (relativePath === 'runtime-files.json') continue;
    if (entry.isSymbolicLink()) throw new Error(`Runtime contains an unexpected link: ${relativePath}`);
    if (entry.isDirectory()) files.push(...await collectRuntimeFiles(root, absolute));
    else if (entry.isFile()) {
      const info = await lstat(absolute);
      files.push({ path: relativePath, size: info.size, sha256: await sha256(absolute) });
    }
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

async function removeEmptyDirectories(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const absolute = join(directory, entry.name);
    await removeEmptyDirectories(absolute);
    if ((await readdir(absolute)).length === 0) await rm(absolute, { recursive: true });
  }
}

async function main() {
  assertSafeOutputDirectory(OUTPUT_DIR);
  const workDir = await mkdtemp(join(tmpdir(), 'qoder-runtime-build-'));
  await rm(OUTPUT_DIR, { recursive: true, force: true });
  await mkdir(OUTPUT_DIR, { recursive: true });
  try {
    const npmRoot = join(workDir, 'npm-runtime');
    await mkdir(npmRoot, { recursive: true });
    await cp(join(PROJECT_ROOT, 'package.json'), join(npmRoot, 'package.json'));
    await cp(join(PROJECT_ROOT, 'package-lock.json'), join(npmRoot, 'package-lock.json'));
    await run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: npmRoot,
      env: { ...process.env, QODER_SKIP_DOWNLOAD: '1' },
    });
    // npm can leave empty scope directories for omitted development packages.
    // Removing them keeps Runtime archives independent of build-only dependencies.
    await removeEmptyDirectories(join(npmRoot, 'node_modules'));

    const sdkPackage = JSON.parse(await readFile(
      join(npmRoot, 'node_modules/@qoder-ai/qoder-agent-sdk/package.json'),
      'utf8',
    ));
    if (sdkPackage.name !== '@qoder-ai/qoder-agent-sdk' || sdkPackage.version !== SDK_VERSION) {
      throw new Error('Qoder SDK identity mismatch');
    }
    await stat(join(npmRoot, 'node_modules/@qoder-ai/qoder-agent-sdk/LICENSE'));

    const artifacts = {};
    for (const target of TARGETS) {
      const staging = join(workDir, `staging-${target}`);
      const runtimeRoot = join(staging, 'qoder-runtime');
      await mkdir(runtimeRoot, { recursive: true });
      await cp(join(npmRoot, 'node_modules'), join(runtimeRoot, 'node_modules'), {
        recursive: true,
        dereference: false,
      });
      await rm(join(runtimeRoot, 'node_modules/.bin'), { recursive: true, force: true });
      await rm(join(runtimeRoot, 'node_modules/.package-lock.json'), { force: true });

      const workerArchive = join(workDir, `worker-${target}.tgz`);
      const workerUrl = `https://download.qoder.com/qodercli/releases/${WORKER_VERSION}/qodercli-worker-runtime-${target}.tgz`;
      await download(workerUrl, workerArchive);
      const checksumResponse = await fetch(`${workerUrl}.sha256`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!checksumResponse.ok) throw new Error(`Qoder Worker checksum unavailable for ${target}`);
      const expectedWorkerHash = (await checksumResponse.text()).trim().split(/\s+/)[0];
      const workerHash = await sha256(workerArchive);
      if (!/^[a-f0-9]{64}$/i.test(expectedWorkerHash) || workerHash !== expectedWorkerHash.toLowerCase()) {
        throw new Error(`Qoder Worker checksum mismatch for ${target}`);
      }

      const workerExtract = join(workDir, `worker-${target}`);
      await mkdir(workerExtract, { recursive: true });
      await tar.t({
        file: workerArchive,
        strict: true,
        onentry: (entry) => {
          if (!isSafeWorkerArchiveEntry(entry.path, entry.type)) {
            throw new Error(`Unsafe Qoder Worker archive entry: ${entry.path}`);
          }
        },
      });
      await tar.x({ file: workerArchive, cwd: workerExtract, strict: true, preservePaths: false });
      const workerRoot = join(workerExtract, 'qoder-worker-runtime');
      const runtimeInfo = JSON.parse(await readFile(join(workerRoot, 'runtime-info.json'), 'utf8'));
      if (runtimeInfo.name !== 'qoder-worker-runtime'
        || runtimeInfo.version !== WORKER_VERSION
        || runtimeInfo.target !== target) {
        throw new Error(`Qoder Worker identity mismatch for ${target}`);
      }

      const sdkWorkerRoot = join(runtimeRoot, 'node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker');
      await rm(sdkWorkerRoot, { recursive: true, force: true });
      await cp(workerRoot, sdkWorkerRoot, { recursive: true, dereference: false });

      const identity = {
        schemaVersion: 1,
        package: 'hedgehog-qoder-runtime',
        sdk: { name: sdkPackage.name, version: SDK_VERSION },
        worker: { name: runtimeInfo.name, version: WORKER_VERSION },
        target,
        sdkEntry: 'node_modules/@qoder-ai/qoder-agent-sdk/dist/index.js',
        workerEntry: 'node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs',
        builtAt: '2026-08-30T00:00:00.000Z',
      };
      await writeFile(join(runtimeRoot, 'runtime-identity.json'), JSON.stringify(identity, null, 2));
      await writeFile(join(runtimeRoot, 'THIRD_PARTY_NOTICES.md'), [
        '# Third-party notices',
        '',
        'This archive redistributes Qoder Agent SDK, Qoder Worker Runtime and their production dependencies.',
        'The agent-worker repository MIT license applies only to Hedgehog-owned build and verification scripts.',
        'Each bundled package retains its own license files under node_modules; Qoder terms are retained with the Qoder package.',
        '',
      ].join('\n'));
      await writeFile(join(runtimeRoot, 'runtime-files.json'), JSON.stringify({
        schemaVersion: 1,
        files: await collectRuntimeFiles(runtimeRoot),
      }, null, 2));

      const filename = `qoder-runtime-${SDK_VERSION}-worker-${WORKER_VERSION}-${target}.tar.gz`;
      const archive = join(OUTPUT_DIR, filename);
      await tar.c({
        cwd: staging,
        file: archive,
        gzip: true,
        portable: true,
        mtime: new Date('2026-08-30T00:00:00.000Z'),
      }, ['qoder-runtime']);
      const fileStat = await stat(archive);
      artifacts[target] = {
        filename,
        size: fileStat.size,
        sha256: await sha256(archive),
        cdnUrl: `${CDN_BASE}/${filename}`,
        githubUrl: `${GITHUB_BASE}/${filename}`,
      };
    }

    const manifest = {
      schemaVersion: 1,
      runtime: 'qoder',
      sdkVersion: SDK_VERSION,
      workerVersion: WORKER_VERSION,
      releaseTag: RELEASE_TAG,
      artifacts,
    };
    await writeFile(
      join(OUTPUT_DIR, 'qoder-runtime-manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await writeFile(join(OUTPUT_DIR, 'SHA256SUMS'), `${Object.values(artifacts)
      .map((artifact) => `${artifact.sha256}  ${basename(artifact.filename)}`)
      .join('\n')}\n`);
    process.stdout.write(`${join(OUTPUT_DIR, 'qoder-runtime-manifest.json')}\n`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

await main();
