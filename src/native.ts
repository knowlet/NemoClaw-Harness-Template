// TypeScript source of truth; declarations are emitted by tsc.
/** UNOFFICIAL NemoClaw-native agent packaging. Not an NVIDIA extension API or product. */
import { spawn } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AdapterError, NOTICE } from './sdk.js';
import type {
  NativeAgentInput, NativeAgentDefinition, NativeInstallResult, NativeVerificationReport,
} from './types.js';

/**
 * Upstream layout this packaging targets. NemoClaw's agents/<name>/ contract is
 * internal to a pinned revision, not a public NVIDIA extension API, so the
 * revision is recorded explicitly instead of being discovered at runtime.
 */
export const NATIVE_CONTRACT = Object.freeze({
  upstream: 'NVIDIA/NemoClaw',
  revision: '1ccec4e141b0a830229ef68c96639851d24810fd',
  agentRoot: 'agents',
  manifest: 'manifest.yaml',
  policy: 'policy-additions.yaml',
  dockerfile: 'Dockerfile',
  start: 'start.sh',
  harness: 'harness.mjs',
  harnessTest: 'harness.test.mjs',
  launcher: 'launcher.sh',
  metadata: 'native-agent.json',
});

/**
 * Pack format version emitted by this SDK. Version 2 adds the harness test to
 * the required set; version 1 packages stay installable without it because the
 * test is not a Docker build input and an existing package should not stop
 * working just because the generator learned a new file.
 */
export const NATIVE_PACK_VERSION = 2;

const AGENT_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Files a native package must carry. The generator and the validator read one
 * table so the two cannot drift, and each pack version keeps its own set.
 */
export const NATIVE_REQUIRED_FILES_V1 = Object.freeze([
  NATIVE_CONTRACT.manifest,
  NATIVE_CONTRACT.policy,
  NATIVE_CONTRACT.dockerfile,
  NATIVE_CONTRACT.start,
  NATIVE_CONTRACT.harness,
  NATIVE_CONTRACT.launcher,
]);

export const NATIVE_REQUIRED_FILES = Object.freeze([
  NATIVE_CONTRACT.manifest,
  NATIVE_CONTRACT.policy,
  NATIVE_CONTRACT.dockerfile,
  NATIVE_CONTRACT.start,
  NATIVE_CONTRACT.harness,
  NATIVE_CONTRACT.harnessTest,
  NATIVE_CONTRACT.launcher,
]);

const NATIVE_REQUIRED_FILES_BY_VERSION: Readonly<Record<number, readonly string[]>> = Object.freeze({
  1: NATIVE_REQUIRED_FILES_V1,
  2: NATIVE_REQUIRED_FILES,
});

/** Resolve the required file set for a declared pack version, or fail closed. */
function nativeRequiredFiles(packVersion: unknown): readonly string[] {
  const files = typeof packVersion === 'number' ? NATIVE_REQUIRED_FILES_BY_VERSION[packVersion] : undefined;
  if (!files) fail('INVALID_PACKAGE', 'Unsupported native agent package version: ' + String(packVersion));
  return files;
}

/**
 * Names this packaging must refuse. The launcher installs to
 * /usr/local/bin/<name>, so the interpreter and the entrypoint are off limits,
 * and the upstream agents already own a directory under agents/.
 */
const RESERVED_AGENT_NAMES = Object.freeze([
  'node',
  'nemoclaw-start',
  'openclaw',
  'hermes',
  'pi',
  'nemocua',
  'langchain-deepagents-code',
]);
const SANDBOX_HOME = '/sandbox';
const SANDBOX_UID = 999;
const VERIFY_MAX_BYTES = 1 << 20;

function fail(code: string, message: string): never { throw new AdapterError(code, message); }

function shortText(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\u0000\r\n]/.test(value)) fail('INVALID_MANIFEST', 'Invalid ' + label);
  return value;
}

const yaml = (value: string): string => JSON.stringify(value);
const lines = (...rows: string[]): string => rows.join('\n') + '\n';

/** Normalize and validate a native agent request. */
export function defineNativeAgent(input: Partial<NativeAgentInput> | null = {}): NativeAgentDefinition {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_MANIFEST', 'Native agent input must be an object');
  if (typeof input.name !== 'string' || !AGENT_NAME.test(input.name)) fail('INVALID_MANIFEST', 'Agent name must start with a lowercase letter and use only lowercase letters, digits, and dashes (32 characters max)');
  if (RESERVED_AGENT_NAMES.includes(input.name)) fail('INVALID_MANIFEST', 'Agent name is reserved because it collides with a runtime path or a shipped agent: ' + input.name);
  const name = input.name;
  const harness = input.harness ?? 'echo';
  if (harness !== 'echo' && harness !== 'external') fail('INVALID_MANIFEST', 'harness must be echo or external');
  return Object.freeze({
    name,
    harness,
    displayName: shortText(input.displayName ?? name, 64, 'display name'),
    description: shortText(input.description ?? 'Unofficial ' + name + ' harness runtime', 200, 'description'),
    model: shortText(input.model ?? 'managed-model', 256, 'model'),
    home: SANDBOX_HOME,
    stateDir: SANDBOX_HOME + '/.' + name,
    installDir: '/usr/local/lib/nemo-' + name,
    harnessPath: '/usr/local/lib/nemo-' + name + '/harness.mjs',
    binaryPath: '/usr/local/bin/' + name,
  });
}

/** Render the upstream manifest.yaml that NemoClaw's agent loader reads. */
export function renderNativeManifest(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return lines(
    '# ' + NOTICE,
    '# Native NemoClaw agent definition for the pinned upstream contract.',
    '# Upstream: ' + NATIVE_CONTRACT.upstream + '@' + NATIVE_CONTRACT.revision,
    'name: ' + agent.name,
    'display_name: ' + yaml(agent.displayName),
    'description: ' + yaml(agent.description),
    'language: nodejs',
    'license: MIT',
    'binary_path: ' + agent.binaryPath,
    'runtime:',
    '  kind: terminal',
    '  headless_command: ' + yaml('node ' + agent.harnessPath),
    '  smoke_commands:',
    '    - ' + yaml(agent.binaryPath + ' --smoke'),
    'config:',
    '  dir: ' + agent.stateDir,
    '  config_file: config.json',
    '  format: json',
    'state_dirs:',
    '  - path: sessions',
    'device_pairing: false',
    'inference:',
    '  provider_type: openai_compatible',
    '  default_model: ' + yaml(agent.model),
    'mcp:',
    '  support: disabled',
    '  reason: ' + yaml('MCP is not wired for this starter harness.'),
  );
}

/** Render the baseline policy NemoClaw requires for a non-OpenClaw agent. */
export function renderNativePolicy(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return lines(
    '# ' + NOTICE,
    '# Baseline sandbox policy for a native agent: deny by default, managed inference only.',
    'version: 1',
    'filesystem_policy:',
    '  include_workdir: true',
    '  read_only: [/usr, /lib, /etc, /proc, /dev/urandom]',
    '  read_write: [' + [SANDBOX_HOME, agent.stateDir, '/tmp', '/dev/null'].map(yaml).join(', ') + ']',
    'landlock:',
    '  compatibility: strict',
    'process:',
    '  run_as_user: sandbox',
    '  run_as_group: sandbox',
    'network_policies:',
    '  managed_inference:',
    '    name: managed_inference',
    '    endpoints:',
    '      - host: inference.local',
    '        port: 443',
    '        protocol: rest',
    '        enforcement: enforce',
    '        rules:',
    '          - allow: { method: POST, path: "/v1/chat/completions" }',
    '          - allow: { method: GET, path: "/v1/models" }',
    '    binaries:',
    '      - { path: /usr/local/bin/node }',
    '      - { path: ' + agent.installDir + '/** }',
  );
}

/**
 * Render the sandbox image. NemoClaw stages the whole checkout as the Docker
 * build context, so the COPY sources stay repository-relative.
 */
export function renderNativeDockerfile(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return lines(
    '# ' + NOTICE,
    '# NemoClaw stages the checkout root as the build context, so paths are repository-relative.',
    'ARG BASE_IMAGE=node:24-bookworm-slim',
    'FROM ${BASE_IMAGE}',
    'USER root',
    '# The OpenShell sandbox supervisor needs the network tooling it manages namespaces with.',
    'RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates iproute2 nftables && rm -rf /var/lib/apt/lists/*',
    'RUN groupadd --gid ' + SANDBOX_UID + ' sandbox && useradd --uid ' + SANDBOX_UID + ' --gid sandbox --no-create-home --home-dir ' + SANDBOX_HOME + ' --shell /usr/sbin/nologin sandbox && install -d -o root -g root -m 0755 ' + agent.installDir + ' && install -d -o sandbox -g sandbox -m 0700 ' + agent.stateDir,
    'COPY ' + NATIVE_CONTRACT.agentRoot + '/' + agent.name + '/' + NATIVE_CONTRACT.harness + ' ' + agent.harnessPath,
    'COPY ' + NATIVE_CONTRACT.agentRoot + '/' + agent.name + '/' + NATIVE_CONTRACT.launcher + ' ' + agent.binaryPath,
    'COPY ' + NATIVE_CONTRACT.agentRoot + '/' + agent.name + '/' + NATIVE_CONTRACT.start + ' /usr/local/bin/nemoclaw-start',
    'RUN chmod 0444 ' + agent.harnessPath + ' && chmod 0755 ' + agent.binaryPath + ' /usr/local/bin/nemoclaw-start && chown root:root ' + agent.harnessPath + ' ' + agent.binaryPath + ' /usr/local/bin/nemoclaw-start',
    'USER ' + SANDBOX_UID + ':' + SANDBOX_UID,
    'WORKDIR ' + SANDBOX_HOME,
    'ENTRYPOINT ["/usr/local/bin/nemoclaw-start"]',
  );
}

/**
 * Render the agent launcher. NemoClaw's terminal-agent setup requires an
 * executable at the manifest's binary_path, so the harness gets a stable
 * launcher rather than relying on a bare interpreter name.
 */
export function renderNativeLauncher(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return lines(
    '#!/bin/sh',
    '# ' + NOTICE,
    'exec /usr/local/bin/node ' + agent.harnessPath + ' "$@"',
  );
}

/**
 * Render a dependency-free contract test that ships with the package. It runs on
 * the host, not in the image, so it stays plain JavaScript. Users run it before
 * installing and keep it passing while they replace the starter payload.
 */
export function renderNativeHarnessTest(input: Partial<NativeAgentInput> = {}) {
  const agent = defineNativeAgent(input);
  return lines(
    '#!/usr/bin/env node',
    '// ' + NOTICE,
    '// Contract test for agent ' + agent.name + ': run it before you install the package.',
    '//   node --test ' + agent.name + '/' + NATIVE_CONTRACT.harnessTest,
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { execFileSync } from 'node:child_process';",
    "import { fileURLToPath } from 'node:url';",
    '',
    "const harness = fileURLToPath(new URL('./" + NATIVE_CONTRACT.harness + "', import.meta.url));",
    'const run = (args, input) => execFileSync(process.execPath, [harness, ...args], {',
    "  encoding: 'utf8',",
    '  ...(input === undefined ? {} : { input }),',
    '});',
    '',
    "test('echoes a task from argv', () => {",
    "  assert.equal(run(['hello']).trim(), 'Echo: hello');",
    '});',
    "test('echoes a task from stdin', () => {",
    "  assert.equal(run([], 'from stdin').trim(), 'Echo: from stdin');",
    '});',
    "test('treats --smoke as the sentinel', () => {",
    "  assert.equal(run(['--smoke']).trim(), 'NEMO_SMOKE_OK');",
    '});',
    "test('echoes a literal smoke task', () => {",
    "  assert.equal(run(['smoke']).trim(), 'Echo: smoke');",
    '});',
  );
}

/** Render the image entrypoint. It keeps the managed sandbox alive for exec calls. */
export function renderNativeStart(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return lines(
    '#!/bin/bash -p',
    '# ' + NOTICE,
    'set -euo pipefail',
    'unset BASH_ENV ENV',
    'umask 077',
    'export HOME=' + SANDBOX_HOME,
    'export PATH="/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin"',
    'install -d -m 0700 ' + agent.stateDir + ' 2>/dev/null || true',
    '# The starter harness is task-driven; keep the sandbox alive for explicit exec calls.',
    'exec /usr/bin/sleep infinity',
  );
}

/** Render the deterministic starter harness. Replace it with a real runtime. */
export function renderNativeHarness(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return lines(
    '#!/usr/bin/env node',
    '// ' + NOTICE,
    '// Deterministic starter harness for agent "' + agent.name + '". It echoes input; it is not an LLM.',
    'let task = process.argv.slice(2).join(" ");',
    'if (task === "--smoke") {',
    '  process.stdout.write("NEMO_SMOKE_OK\\n");',
    '  process.exit(0);',
    '}',
    'if (!task) {',
    '  const maxBytes = 1048576;',
    '  const taskBytes = Buffer.alloc(maxBytes);',
    '  let bytes = 0;',
    '  for await (const chunk of process.stdin) {',
    '    if (bytes + chunk.length > maxBytes) throw new Error("Task exceeds 1 MiB");',
    '    chunk.copy(taskBytes, bytes);',
    '    bytes += chunk.length;',
    '  }',
    '  task = taskBytes.toString("utf8", 0, bytes);',
    '}',
    'process.stdout.write("Echo: " + task + "\\n");',
  );
}

/** Render the dependency record NemoClaw keeps beside each agent. */
export function renderNativeDependencyReview(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return lines(
    '# ' + agent.name + ' Dependency Review',
    '',
    'This record covers the sandbox image built from agents/' + agent.name + '/Dockerfile.',
    '',
    '- Base image default: node:24-bookworm-slim (pin a digest for release builds).',
    '- Runtime payload: a dependency-free script at ' + agent.harnessPath + ' behind the launcher',
    '  ' + agent.binaryPath + ' declared as manifest binary_path.',
    '- Installed packages: ca-certificates, iproute2, and nftables from Debian (the OpenShell',
    '  sandbox supervisor needs them to create and enforce its network namespace).',
    '- Lockfile: none; there is no npm dependency graph to resolve.',
    '- Network policy: deny by default with only the managed inference route allowed.',
    '',
    'Changing the base image, the harness, or the policy requires a new image build and a',
    'renewed review. NemoClaw does not verify this file; it is operator documentation.',
  );
}

/** Render the packaging metadata used for install and verification. */
export function renderNativeMetadata(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return JSON.stringify({
    pack: 'nemoclaw-native-agent',
    packVersion: NATIVE_PACK_VERSION,
    unofficial: true,
    contract: { upstream: NATIVE_CONTRACT.upstream, revision: NATIVE_CONTRACT.revision },
    agent: {
      name: agent.name,
      displayName: agent.displayName,
      description: agent.description,
      model: agent.model,
      harness: agent.harness,
      harnessPath: agent.harnessPath,
      stateDir: agent.stateDir,
    },
  }, null, 2) + '\n';
}

/** Build the complete file map for a native agent package. */
export function renderNativePackage(input?: Partial<NativeAgentInput>) {
  const agent = defineNativeAgent(input);
  return Object.freeze({
    [NATIVE_CONTRACT.manifest]: renderNativeManifest(agent),
    [NATIVE_CONTRACT.policy]: renderNativePolicy(agent),
    [NATIVE_CONTRACT.dockerfile]: renderNativeDockerfile(agent),
    [NATIVE_CONTRACT.start]: renderNativeStart(agent),
    [NATIVE_CONTRACT.launcher]: renderNativeLauncher(agent),
    [NATIVE_CONTRACT.harness]: renderNativeHarness(agent),
    [NATIVE_CONTRACT.harnessTest]: renderNativeHarnessTest(agent),
    'dependency-review.md': renderNativeDependencyReview(agent),
    [NATIVE_CONTRACT.metadata]: renderNativeMetadata(agent),
  });
}

/**
 * Resolve the installed directory for an agent. The name is validated here as well
 * as at the callers so this exported helper can never return an out-of-tree path.
 */
export function nativeAgentDir(nemoclawRoot: string, name: string): string {
  if (typeof name !== 'string' || !AGENT_NAME.test(name)) fail('USAGE', 'A valid agent name is required');
  return path.join(path.resolve(nemoclawRoot), NATIVE_CONTRACT.agentRoot, name);
}

async function exists(target: string): Promise<boolean> {
  try { await lstat(target); return true; }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false; throw error; }
}

interface NativeCheckoutOptions {
  allowUnsupportedUpstream?: boolean;
}

interface NativeCheckoutInfo {
  root: string;
  revision: string;
  supportedUpstream: boolean;
}

async function gitHeadRevision(root: string): Promise<string | null> {
  const child = spawn('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], {
    shell: false,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const output: Buffer[] = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  return new Promise((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', (code) => {
      if (code !== 0) return resolve(null);
      const revision = Buffer.concat(output).toString('utf8').trim();
      resolve(/^[0-9a-f]{40}$/.test(revision) ? revision : null);
    });
  });
}

async function gitTopLevel(root: string): Promise<string | null> {
  const child = spawn('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
    shell: false,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const output: Buffer[] = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  return new Promise((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', async (code) => {
      if (code !== 0) return resolve(null);
      const reportedRoot = Buffer.concat(output).toString('utf8').trim();
      if (reportedRoot.length === 0) return resolve(null);
      try { resolve(await realpath(reportedRoot)); }
      catch { resolve(null); }
    });
  });
}

async function readNativeCheckout(nemoclawRoot: string | undefined, { allowUnsupportedUpstream = false }: NativeCheckoutOptions = {}): Promise<NativeCheckoutInfo> {
  if (!nemoclawRoot) fail('USAGE', 'A NemoClaw source checkout is required');
  let root;
  try { root = await realpath(nemoclawRoot); }
  catch { fail('NOT_A_CHECKOUT', 'NemoClaw source checkout not found at the supplied path'); }
  let manifest;
  try { manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')); }
  catch { fail('NOT_A_CHECKOUT', 'NemoClaw source checkout not found at the supplied path'); }
  if (manifest.name !== 'nemoclaw' || !(await exists(path.join(root, NATIVE_CONTRACT.agentRoot)))) {
    fail('NOT_A_CHECKOUT', 'The supplied path is not a NemoClaw source checkout');
  }
  const gitRoot = await gitTopLevel(root);
  if (!gitRoot || gitRoot !== root) fail('NOT_A_CHECKOUT', 'The supplied NemoClaw path is not the root of a Git checkout');
  const revision = await gitHeadRevision(root);
  if (!revision) fail('NOT_A_CHECKOUT', 'The supplied NemoClaw path is not a Git checkout with a readable HEAD revision');
  const supportedUpstream = revision === NATIVE_CONTRACT.revision;
  if (!supportedUpstream && !allowUnsupportedUpstream) {
    fail('UNSUPPORTED_UPSTREAM', 'Unsupported NemoClaw revision ' + revision + '; expected ' + NATIVE_CONTRACT.revision + '. Pass --allow-unsupported-upstream only for compatibility qualification');
  }
  return { root, revision, supportedUpstream };
}

export async function assertNativeCheckout(nemoclawRoot: string, options: NativeCheckoutOptions = {}): Promise<string> {
  return (await readNativeCheckout(nemoclawRoot, options)).root;
}

/**
 * Every required entry must be a regular file. Existence alone would let a
 * directory or symlink pass validation and fail later, inside the image build.
 */
async function assertNativePackageFiles(directory: string, files: readonly string[]) {
  for (const required of files) {
    let entry;
    try { entry = await lstat(path.join(directory, required)); }
    catch { fail('INVALID_PACKAGE', 'Native agent package is missing ' + required); }
    if (!entry.isFile()) fail('INVALID_PACKAGE', 'Native agent package entry is not a regular file: ' + required);
  }
}

function isSameOrInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

async function canonicalOrNull(target: string): Promise<string | null> {
  try { return await realpath(target); }
  catch { return null; }
}

/**
 * A package is only usable when its parts agree. A manifest or Dockerfile generated
 * for a different agent or a different upstream revision would install under one name
 * and load another, so those mismatches fail before anything reaches the checkout.
 */
interface NativePackageMetadata extends Record<string, unknown> {
  pack?: unknown;
  packVersion?: unknown;
  contract?: { upstream?: unknown; revision?: unknown };
  agent?: Record<string, unknown> & { name?: unknown };
}

/** Read the top-level manifest name, tolerating quotes, comments, and spacing. */
function manifestAgentName(manifest: string): string | null {
  const lines = manifest
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
  // The least-indented lines are the top level, so a "name:" nested under another
  // mapping is never mistaken for the agent name, and a uniformly indented
  // manifest still reads correctly.
  const topLevelIndent = Math.min(...lines.map((line) => line.length - line.trimStart().length));
  for (const line of lines) {
    if (line.length - line.trimStart().length !== topLevelIndent) continue;
    const match = /^name[ \t]*:[ \t]*(.*)$/.exec(line.trimStart());
    if (!match) continue;
    const value = match[1].split('#')[0].trim().replace(/^["']|["']$/g, '').trim();
    if (value) return value;
  }
  return null;
}
/** True when the Dockerfile builds from the agent package directory. Comments do not count. */
function dockerfileReferencesAgent(dockerfile: string, name: string): boolean {
  const needle = NATIVE_CONTRACT.agentRoot + '/' + name;
  for (const line of dockerfile.split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    let index = line.indexOf(needle);
    while (index !== -1) {
      const next = line[index + needle.length];
      // The boundary keeps "agents/my-harness" from matching "agents/my-harness-extra".
      if (next === undefined || next === '/' || next === '"' || next === "'" || /\s/.test(next)) return true;
      index = line.indexOf(needle, index + 1);
    }
  }
  return false;
}

/** Read a package file, reporting an unreadable entry through the package error contract. */
async function readPackageFile(directory: string, file: string): Promise<string> {
  try { return await readFile(path.join(directory, file), 'utf8'); }
  catch { fail('INVALID_PACKAGE', 'Native agent package entry is unreadable: ' + file); }
}

async function assertNativePackageMatchesMetadata(directory: string, metadata: NativePackageMetadata, packVersion: number): Promise<void> {
  const name = String(metadata.agent?.name ?? '');
  const contract = metadata.contract;
  if (contract === undefined) {
    // Version 1 predates the recorded contract, and the previous validator never
    // required it, so an existing package must keep installing.
    if (packVersion >= 2) fail('INVALID_PACKAGE', 'Native agent package does not record the upstream contract it targets');
  } else if (contract.upstream !== NATIVE_CONTRACT.upstream || contract.revision !== NATIVE_CONTRACT.revision) {
    fail('INVALID_PACKAGE', 'Native agent package targets a different upstream revision than this SDK');
  }
  const declared = manifestAgentName(await readPackageFile(directory, NATIVE_CONTRACT.manifest));
  if (declared !== name) {
    fail('INVALID_PACKAGE', 'The manifest declares agent ' + String(declared) + ', not the agent named in ' + NATIVE_CONTRACT.metadata);
  }
  const dockerfile = await readPackageFile(directory, NATIVE_CONTRACT.dockerfile);
  if (!dockerfileReferencesAgent(dockerfile, name)) {
    fail('INVALID_PACKAGE', 'The Dockerfile does not build from ' + NATIVE_CONTRACT.agentRoot + '/' + name);
  }
}

/** Create a native agent package. The destination must not already exist. */
export async function scaffoldNativeAgent(destination: string, input: Partial<NativeAgentInput> = {}) {
  const agent = defineNativeAgent(input);
  const output = path.resolve(destination);
  if (await exists(output)) fail('DESTINATION_EXISTS', 'Refusing to overwrite an existing destination');
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(output);
  try {
    const files = renderNativePackage(agent);
    for (const [name, content] of Object.entries(files)) {
      await writeFile(path.join(output, name), content, { flag: 'wx' });
    }
    return { directory: output, files: Object.keys(files).sort(), agent };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

/** Read and validate a native agent package built by this SDK. */
export async function readNativePackage(directory: string) {
  const target = path.resolve(directory);
  // These fields are checked below before the parsed package reaches a caller.
  let metadata: NativePackageMetadata & { packVersion: number; agent: Record<string, unknown> & { name: string } };
  try { metadata = JSON.parse(await readFile(path.join(target, NATIVE_CONTRACT.metadata), 'utf8')); }
  catch { fail('INVALID_PACKAGE', 'Not a native agent package: missing ' + NATIVE_CONTRACT.metadata); }
  if (metadata?.pack !== 'nemoclaw-native-agent') fail('INVALID_PACKAGE', 'Unsupported native agent package format');
  const packVersion = metadata.packVersion;
  const required = nativeRequiredFiles(packVersion);
  const name = metadata.agent?.name;
  if (typeof name !== 'string' || !AGENT_NAME.test(name)) fail('INVALID_PACKAGE', 'Invalid agent name in package metadata');
  if (RESERVED_AGENT_NAMES.includes(name)) fail('INVALID_PACKAGE', 'Reserved agent name in package metadata: ' + name);
  await assertNativePackageFiles(target, required);
  await assertNativePackageMatchesMetadata(target, metadata, packVersion);
  return { directory: target, agent: metadata.agent, metadata };
}

/**
 * Install a native agent package into a NemoClaw source checkout. NemoClaw's
 * loader scans <checkout>/agents for directories that contain manifest.yaml,
 * so placing the package there is the upstream registration step.
 *
 * Nothing installed is deleted before the replacement is complete: the copy
 * lands in a staging directory under agents/, and only a fully staged package
 * is swapped in, with the previous directory restored if the swap fails.
 */
export async function installNativeAgent(directory: string, { nemoclawRoot, replace = false, allowUnsupportedUpstream = false }: { nemoclawRoot?: string; replace?: boolean; allowUnsupportedUpstream?: boolean } = {}): Promise<NativeInstallResult> {
  if (!nemoclawRoot) fail('USAGE', 'A NemoClaw source checkout is required');
  const pack = await readNativePackage(directory);
  const checkout = await readNativeCheckout(nemoclawRoot, { allowUnsupportedUpstream });
  const root = checkout.root;
  const target = nativeAgentDir(root, pack.agent.name);
  const source = await realpath(pack.directory);
  const previous = await canonicalOrNull(target);

  if (previous !== null) {
    if (isSameOrInside(source, previous) || isSameOrInside(previous, source)) {
      fail('SAME_PATH', 'The package directory and the installed agent directory overlap; nothing was changed');
    }
    if (!replace) fail('DESTINATION_EXISTS', 'That agent is already installed; pass --replace to overwrite it');
    if (!(await exists(path.join(target, NATIVE_CONTRACT.metadata)))) {
      fail('NOT_SDK_PACKAGE', 'Refusing to replace an agent directory this SDK did not install; remove it yourself if that is intended');
    }
  }

  // The staging directory sits one level below agents/ so a partial package can
  // never be mistaken for an installed one: the loader only scans agents/*/.
  const stagingRoot = await mkdtemp(path.join(path.dirname(target), '.nha-install-'));
  const staged = path.join(stagingRoot, pack.agent.name);
  const backup = path.join(stagingRoot, 'previous');
  let preserveStaging = false;
  try {
    await cp(source, staged, { recursive: true, errorOnExist: true, force: false });
    await assertNativePackageFiles(staged, nativeRequiredFiles(pack.metadata.packVersion));
    await assertNativePackageMatchesMetadata(staged, pack.metadata, pack.metadata.packVersion);
    if (previous !== null) await rename(target, backup);
    try {
      await rename(staged, target);
    } catch (error) {
      if (previous !== null) {
        try { await rename(backup, target); }
        catch {
          preserveStaging = true;
          fail('INSTALL_FAILED', 'Install failed and the previous package could not be restored; it is preserved at ' + backup);
        }
      }
      throw error;
    }
    return {
      agentDir: target,
      name: pack.agent.name,
      upstream: NATIVE_CONTRACT.upstream,
      revision: NATIVE_CONTRACT.revision,
      checkoutRevision: checkout.revision,
      supportedUpstream: checkout.supportedUpstream,
    };
  } finally {
    if (!preserveStaging) await rm(stagingRoot, { recursive: true, force: true });
  }
}

/** The probe NemoClaw runs to prove its loader accepts the installed agent. */
export function nativeVerifySource() {
  return lines(
    '// UNOFFICIAL probe: exercises the real pinned NemoClaw agent loader.',
    'const path = require("node:path");',
    'const { createRequire } = require("node:module");',
    'const root = process.cwd();',
    'const name = process.argv[2];',
    'const requireFrom = createRequire(path.join(root, "package.json"));',
    'const result = { unofficial: true, root, name, loaderAccepted: false, deploymentVerified: false };',
    'try {',
    '  const defs = requireFrom(path.join(root, "dist/lib/agent/defs.js"));',
    '  const onboard = requireFrom(path.join(root, "dist/lib/agent/onboard.js"));',
    '  const workload = requireFrom(path.join(root, "dist/lib/onboard/workload/source.js"));',
    '  const listed = defs.listAgents().includes(name);',
    '  const agent = defs.loadAgent(name);',
    '  const policyPath = onboard.getAgentPolicyPath(agent);',
    '  const source = workload.resolveSandboxWorkloadSource({',
    '    agentName: name,',
    '    legacyDockerfilePath: agent.dockerfilePath || "",',
    '    runtime: { driverName: "docker", managedImageSelectionPolicy: "prefer-managed", legacyDockerfileBuilds: true, managedImages: null },',
    '    catalog: {},',
    '  });',
    '  result.listed = listed;',
    '  result.loaderAccepted = listed && source.kind === "legacy-dockerfile" && source.dockerfilePath === agent.dockerfilePath;',
    '  result.dockerfile = agent.dockerfilePath;',
    '  result.policyAdditions = policyPath;',
    '  result.runtime = agent.runtime;',
    '  result.configDir = agent.configPaths.dir;',
    '  result.workload = { kind: source.kind, dockerfilePath: source.dockerfilePath, reason: source.reason };',
    '} catch (error) {',
    '  result.error = error && error.message ? String(error.message) : String(error);',
    '}',
    'process.stdout.write(JSON.stringify(result, null, 2) + "\\n");',
    'process.exitCode = result.loaderAccepted ? 0 : 1;',
  );
}

/**
 * Run the real NemoClaw loader against an installed agent. This proves the
 * loader accepts the package and selects our Dockerfile. It does not prove a
 * deployment: onboarding and sandbox execution are reported separately.
 */
export async function verifyNativeAgent({ nemoclawRoot, name, timeoutMs = 120000, allowUnsupportedUpstream = false }: { nemoclawRoot?: string; name?: string; timeoutMs?: number; allowUnsupportedUpstream?: boolean } = {}): Promise<NativeVerificationReport> {
  if (typeof name !== 'string' || !AGENT_NAME.test(name)) fail('USAGE', 'A valid agent name is required');
  const checkout = await readNativeCheckout(nemoclawRoot, { allowUnsupportedUpstream });
  const root = checkout.root;
  if (!(await exists(path.join(root, 'dist/lib/agent/defs.js')))) {
    fail('NOT_BUILT', 'The NemoClaw checkout has no compiled CLI; run its build:cli step first');
  }
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'nha-native-verify-'));
  const probe = path.join(workspace, 'verify.cjs');
  await writeFile(probe, nativeVerifySource());
  try {
    const child = spawn(process.execPath, [probe, name], { cwd: root, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let stdoutBytes = 0;
    let exceeded = false;
    let stderrTail = '';
    child.stdout.on('data', (chunk) => {
      if (exceeded) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > VERIFY_MAX_BYTES) { exceeded = true; child.kill('SIGKILL'); return; }
      out.push(chunk);
    });
    // stderr has to be drained even though it is not part of the report: an
    // unread pipe can block the probe before it writes anything.
    child.stderr.on('data', (chunk) => {
      if (stderrTail.length < 4096) stderrTail += chunk.toString('utf8');
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    let code;
    try {
      code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', () => reject(new AdapterError('VERIFY_FAILED', 'Cannot execute the NemoClaw checkout')));
        child.once('close', resolve);
      });
    } finally { clearTimeout(timer); }
    if (timedOut) fail('TIMEOUT', 'The NemoClaw loader probe exceeded ' + String(timeoutMs) + 'ms');
    if (exceeded) fail('OUTPUT_LIMIT', 'The NemoClaw loader probe exceeded ' + String(VERIFY_MAX_BYTES) + ' bytes of output');
    let report;
    try { report = JSON.parse(Buffer.concat(out).toString('utf8').trim()); }
    catch {
      const detail = stderrTail.trim().split(String.fromCharCode(10)).slice(-3).join(' ');
      fail('VERIFY_FAILED', 'The NemoClaw loader probe produced no usable report (exit ' + String(code) + ')' + (detail ? ': ' + detail : ''));
    }
    return {
      ...report,
      checkoutRevision: checkout.revision,
      supportedUpstream: checkout.supportedUpstream,
    } as NativeVerificationReport;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
