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

const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'];
const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_ROOT, '..');
const outputArgument = process.argv.slice(2).find((value) => !value.startsWith('--'));
const OUTPUT_DIR = resolve(outputArgument || join(PROJECT_ROOT, 'dist-qoder-runtime'));
const CDN_BASE = requiredHttpsBaseUrl('QODER_RUNTIME_CDN_BASE');
const REPOSITORY = process.env.AGENT_WORKER_REPOSITORY || 'hedgehog-finance/agent-worker';
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const RUNTIMES = [
  {
    edition: 'global',
    sdkPackage: '@qoder-ai/qoder-agent-sdk',
    sdkVersion: '1.0.58',
    workerVersion: '1.1.81',
    workerUrl(target) {
      return `https://download.qoder.com/qodercli/releases/${this.workerVersion}/qodercli-worker-runtime-${target}.tgz`;
    },
    filename(target) {
      return `qoder-runtime-${this.sdkVersion}-worker-${this.workerVersion}-${target}.tar.gz`;
    },
    releaseTag: 'qoder-runtime-v1.0.58-worker-1.1.81',
    manifestName: 'qoder-runtime-manifest.json',
    builtAt: '2026-11-03T00:00:00.000Z',
  },
  {
    edition: 'cn',
    sdkPackage: '@qodercn-ai/qodercn-agent-sdk',
    sdkVersion: '1.0.58',
    workerVersion: '1.1.81',
    workerUrl(target) {
      return `https://static.qoder.com.cn/qoder-cli-cn/releases/${this.workerVersion}/qoderclicn-worker-runtime-${target}.tgz`;
    },
    filename(target) {
      return `qoder-cn-runtime-${this.sdkVersion}-worker-${this.workerVersion}-${target}.tar.gz`;
    },
    releaseTag: 'qoder-cn-runtime-v1.0.58-worker-1.1.81',
    manifestName: 'qoder-runtime-cn-manifest.json',
    builtAt: '2026-11-03T00:00:00.000Z',
  },
];
const editionArgument = process.argv.find((value) => value.startsWith('--edition='))?.slice('--edition='.length);
if (editionArgument && !['global', 'cn', 'all'].includes(editionArgument)) {
  throw new Error(`Unsupported Qoder edition: ${editionArgument}`);
}
const requestedEdition = editionArgument ?? 'global';
const SELECTED_RUNTIMES = requestedEdition === 'all'
  ? RUNTIMES
  : RUNTIMES.filter((runtime) => runtime.edition === requestedEdition);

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

function npmInvocation(args) {
  if (process.env.npm_execpath) return { command: process.execPath, args: [process.env.npm_execpath, ...args] };
  return { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', args };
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
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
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
    if (entry.isSymbolicLink()) throw new Error(`Runtime archive contains an unexpected link: ${relativePath}`);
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
  try {
    if ((await readdir(OUTPUT_DIR)).length > 0) {
      throw new Error(`Output directory is not empty; choose a new candidate directory: ${OUTPUT_DIR}`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(OUTPUT_DIR, { recursive: true });
  const workDir = await mkdtemp(join(tmpdir(), 'qoder-runtime-build-'));
  try {
    const npmRoot = join(workDir, 'npm-runtime');
    await mkdir(npmRoot, { recursive: true });
    await cp(join(PROJECT_ROOT, 'package.json'), join(npmRoot, 'package.json'));
    await cp(join(PROJECT_ROOT, 'package-lock.json'), join(npmRoot, 'package-lock.json'));
    const npm = npmInvocation(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
    await run(npm.command, npm.args, {
      cwd: npmRoot,
      env: { ...process.env, QODER_SKIP_DOWNLOAD: '1' },
      ...(process.platform === 'win32' && npm.command.endsWith('.cmd') ? { shell: true } : {}),
    });
    await removeEmptyDirectories(join(npmRoot, 'node_modules'));

    for (const runtime of SELECTED_RUNTIMES) {
      const sdkPackage = JSON.parse(await readFile(
        join(npmRoot, 'node_modules', runtime.sdkPackage, 'package.json'),
        'utf8',
      ));
      if (sdkPackage.name !== runtime.sdkPackage || sdkPackage.version !== runtime.sdkVersion) {
        throw new Error(`Qoder ${runtime.edition} SDK identity mismatch`);
      }
      const sdkRuntime = JSON.parse(await readFile(
        join(npmRoot, 'node_modules', runtime.sdkPackage, 'dist/runtime-manifest.json'),
        'utf8',
      ));
      if (sdkRuntime.brand !== runtime.edition
        || sdkRuntime.sdkVersion !== runtime.sdkVersion
        || sdkRuntime.workerRuntime?.qoderCliVersion !== runtime.workerVersion) {
        throw new Error(`Qoder ${runtime.edition} SDK/Worker pairing mismatch`);
      }
      await stat(join(npmRoot, 'node_modules', runtime.sdkPackage, 'LICENSE'));
    }

    const allArtifacts = [];
    for (const runtime of SELECTED_RUNTIMES) {
      const artifacts = {};
      const sdkEntry = `node_modules/${runtime.sdkPackage}/dist/index.js`;
      const workerEntry = `node_modules/${runtime.sdkPackage}/dist/_worker/qoder-worker-runtime.obf.mjs`;
      const githubBase = `https://github.com/${REPOSITORY}/releases/download/${runtime.releaseTag}`;
      for (const target of TARGETS) {
        const staging = join(workDir, `staging-${runtime.edition}-${target}`);
        const runtimeRoot = join(staging, 'qoder-runtime');
        await mkdir(runtimeRoot, { recursive: true });
        await cp(join(npmRoot, 'node_modules'), join(runtimeRoot, 'node_modules'), {
          recursive: true,
          dereference: false,
        });
        for (const other of RUNTIMES) {
          if (other.edition !== runtime.edition) {
            await rm(join(runtimeRoot, 'node_modules', other.sdkPackage.split('/')[0]), { recursive: true, force: true });
          }
        }
        // npm's command shims are not used by the Runtime and may contain build-machine absolute links.
        await rm(join(runtimeRoot, 'node_modules/.bin'), { recursive: true, force: true });
        // The source lockfile is committed; npm's generated install-state lock is build-tool metadata.
        await rm(join(runtimeRoot, 'node_modules/.package-lock.json'), { force: true });

        const workerArchive = join(workDir, `worker-${runtime.edition}-${target}.tgz`);
        const workerUrl = runtime.workerUrl(target);
        await download(workerUrl, workerArchive);
        const checksumResponse = await fetch(`${workerUrl}.sha256`, {
          redirect: 'follow',
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });
        if (!checksumResponse.ok) throw new Error(`Qoder ${runtime.edition} Worker checksum unavailable for ${target}`);
        const expectedWorkerHash = (await checksumResponse.text()).trim().split(/\s+/)[0];
        const workerHash = await sha256(workerArchive);
        if (!/^[a-f0-9]{64}$/i.test(expectedWorkerHash) || workerHash !== expectedWorkerHash.toLowerCase()) {
          throw new Error(`Qoder ${runtime.edition} Worker checksum mismatch for ${target}`);
        }
        const workerExtract = join(workDir, `worker-${runtime.edition}-${target}`);
        await mkdir(workerExtract, { recursive: true });
        await tar.t({
          file: workerArchive,
          strict: true,
          onentry: (entry) => {
            if (!isSafeWorkerArchiveEntry(entry.path, entry.type)) {
              throw new Error(`Unsafe Qoder ${runtime.edition} Worker archive entry: ${entry.path}`);
            }
          },
        });
        await tar.x({ file: workerArchive, cwd: workerExtract, strict: true, preservePaths: false });
        const workerRoot = join(workerExtract, 'qoder-worker-runtime');
        const runtimeInfo = JSON.parse(await readFile(join(workerRoot, 'runtime-info.json'), 'utf8'));
        if (runtimeInfo.name !== 'qoder-worker-runtime'
          || runtimeInfo.version !== runtime.workerVersion
          || runtimeInfo.target !== target
          || runtimeInfo.build?.site !== runtime.edition) {
          throw new Error(`Qoder ${runtime.edition} Worker identity mismatch for ${target}`);
        }
        const sdkWorkerRoot = join(runtimeRoot, 'node_modules', runtime.sdkPackage, 'dist/_worker');
        await rm(sdkWorkerRoot, { recursive: true, force: true });
        await cp(workerRoot, sdkWorkerRoot, { recursive: true, dereference: false });

        const identity = {
          schemaVersion: 1,
          package: 'hedgehog-qoder-runtime',
          ...(runtime.edition === 'cn' ? { edition: runtime.edition } : {}),
          sdk: { name: runtime.sdkPackage, version: runtime.sdkVersion },
          worker: { name: runtimeInfo.name, version: runtime.workerVersion },
          target,
          sdkEntry,
          workerEntry,
          builtAt: runtime.builtAt,
        };
        await writeFile(join(runtimeRoot, 'runtime-identity.json'), JSON.stringify(identity, null, 2));
        const runtimeLabel = runtime.edition === 'cn' ? 'Qoder CN' : 'Qoder';
        await writeFile(join(runtimeRoot, 'THIRD_PARTY_NOTICES.md'), [
          '# Third-party notices',
          '',
          `This archive redistributes ${runtimeLabel} Agent SDK, Worker Runtime and their production dependencies.`,
          'The agent-worker repository MIT license applies only to Hedgehog-owned build and verification scripts.',
          'Each bundled package retains its own license files under node_modules; Qoder terms are retained with the Qoder package.',
          '',
        ].join('\n'));
        await writeFile(join(runtimeRoot, 'runtime-files.json'), JSON.stringify({
          schemaVersion: 1,
          files: await collectRuntimeFiles(runtimeRoot),
        }, null, 2));

        const filename = runtime.filename(target);
        const archive = join(OUTPUT_DIR, filename);
        await tar.c({
          cwd: staging,
          file: archive,
          gzip: true,
          portable: true,
          mtime: new Date(runtime.builtAt),
        }, ['qoder-runtime']);
        const fileStat = await stat(archive);
        artifacts[target] = {
          filename,
          size: fileStat.size,
          sha256: await sha256(archive),
          cdnUrl: `${CDN_BASE}/${filename}`,
          githubUrl: `${githubBase}/${filename}`,
        };
        allArtifacts.push(artifacts[target]);
      }

      const manifest = {
        schemaVersion: 1,
        runtime: 'qoder',
        ...(runtime.edition === 'cn' ? { edition: runtime.edition, sdkPackage: runtime.sdkPackage } : {}),
        sdkVersion: runtime.sdkVersion,
        workerVersion: runtime.workerVersion,
        releaseTag: runtime.releaseTag,
        artifacts,
      };
      const manifestPath = join(OUTPUT_DIR, runtime.manifestName);
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      process.stdout.write(`${manifestPath}\n`);
    }
    await writeFile(join(OUTPUT_DIR, 'SHA256SUMS'), `${allArtifacts
      .map((artifact) => `${artifact.sha256}  ${basename(artifact.filename)}`)
      .join('\n')}\n`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

await main();
