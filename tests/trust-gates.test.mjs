import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSanitizedGitEnv, deriveRepoKey, detectRepoIdentity, isGitPermissionFailure, isImmutableRef, normalizeRepoId } from '../skills/trust-gates/scripts/setup-utils.mjs';
import { evaluateMonotonicRatchet } from '../skills/trust-gates/scripts/gate-check.mjs';
import { inspectSetup } from '../skills/trust-gates/scripts/inspect-setup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const RUN_GATES = path.join(REPO_ROOT, 'skills/trust-gates/scripts/run-gates.mjs');
const GATE_CHECK = path.join(REPO_ROOT, 'skills/trust-gates/scripts/gate-check.mjs');
const INSPECT_SETUP = path.join(REPO_ROOT, 'skills/trust-gates/scripts/inspect-setup.mjs');

const tempDirs = [];

function makeTempDir(prefix = 'tg-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo(dir, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  if (Object.keys(files).length === 0) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n', 'utf8');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function snapshotDir(dir) {
  const entries = [];
  const walk = (cur) => {
    for (const dirent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, dirent.name);
      const rel = path.relative(dir, full);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(full);
      } else if (st.isSymbolicLink()) {
        entries.push(`L:${rel}->${fs.readlinkSync(full)}`);
      } else {
        entries.push(`F:${rel}:${st.size}:${st.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return entries;
}

function runCli(script, args, { env = {} } = {}) {
  const mergedEnv = { TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1', ...process.env, ...env };
  const proc = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: mergedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let json = null;
  try { json = JSON.parse(proc.stdout); } catch {}
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, json };
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return filePath;
}

function baseExternalConfig(overrides = {}) {
  return {
    version: 1,
    receiptPath: null,
    gates: [
      { id: 'L0:check', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
      { id: 'L1:smoke', command: 'node -e "process.stdout.write(\'ok\\n\')"', budgetMs: 10000 },
    ],
    ...overrides,
  };
}

describe('External --workspace zero-footprint mode', () => {
  it('runs external gates and leaves 0 files in target and .git/', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'), { 'app.js': 'export const x = 1;\n' });
    const ws = path.join(root, 'ext-ws');
    writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig());

    const gitBefore = snapshotDir(path.join(repo, '.git'));
    const gcRes = runCli(GATE_CHECK, ['--repo', repo, '--workspace', ws]);
    assert.equal(gcRes.status, 0, gcRes.stderr);
    assert.equal(gcRes.json.schema, 'trust-gates/diff-check/v2');
    assert.equal('review_gate' in gcRes.json, false);
    assert.equal(gcRes.json.workspace_dir, path.resolve(ws));
    assert.equal(fs.existsSync(path.join(ws, 'trust-gates.baseline.json')), false, 'gate-check must be read-only');
    assert.deepEqual(snapshotDir(path.join(repo, '.git')), gitBefore);
    assert.equal(git(repo, ['status', '--porcelain']), '');

    const gitBeforeRun = snapshotDir(path.join(repo, '.git'));
    const runRes = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(runRes.status, 0, runRes.stderr);
    assert.equal(runRes.json.schema, 'trust-gates/receipt/v2');
    assert.equal('review_gate' in runRes.json, false);
    assert.equal(runRes.json.overall_status, 'passed');
    assert.equal(runRes.json.workspace_dir, path.resolve(ws));
    assert.equal(runRes.json.gates.length, 2);
    assert.equal(fs.existsSync(path.join(ws, 'trust-gates.baseline.json')), true, 'run-gates should seed baseline');
    assert.deepEqual(snapshotDir(path.join(repo, '.git')), gitBeforeRun);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  });

  it('preserves 5-tier receiptPath precedence and resolves relative receipts inside workspace', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const ws = path.join(root, 'ext-ws');
    const cfgDir = path.join(root, 'xdg');
    const globalCfg = path.join(cfgDir, 'trust-gates', 'config.json');
    writeJson(globalCfg, { version: 1, receiptPath: 'global-receipt.json' });
    writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig({ receiptPath: 'project-receipt.json' }));

    // Project overrides global (relative to workspace, not target)
    let res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet'], { env: { XDG_CONFIG_HOME: cfgDir } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(ws, 'project-receipt.json')), true);
    assert.equal(fs.existsSync(path.join(repo, 'project-receipt.json')), false);

    // Local overrides project
    writeJson(path.join(ws, 'trust-gates.local.json'), { version: 1, receiptPath: 'local-receipt.json' });
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet'], { env: { XDG_CONFIG_HOME: cfgDir } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(ws, 'local-receipt.json')), true);
    assert.equal(fs.existsSync(path.join(repo, 'local-receipt.json')), false);

    // Local explicit null clears to stdout-only
    writeJson(path.join(ws, 'trust-gates.local.json'), { version: 1, receiptPath: null });
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet'], { env: { XDG_CONFIG_HOME: cfgDir } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(ws, 'cleared.json')), false);

    // Env overrides local
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet'], {
      env: { XDG_CONFIG_HOME: cfgDir, TRUST_GATES_RECEIPT_PATH: 'env-receipt.json' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(ws, 'env-receipt.json')), true);

    // CLI overrides env
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--receipt', 'cli-receipt.json', '--quiet'], {
      env: { XDG_CONFIG_HOME: cfgDir, TRUST_GATES_RECEIPT_PATH: 'env-receipt.json' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(ws, 'cli-receipt.json')), true);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  });

  it('rejects disallowed keys in external local override and rejects receipt inside target', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const ws = path.join(root, 'ext-ws');
    writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig());
    writeJson(path.join(ws, 'trust-gates.local.json'), { version: 1, gates: [] });
    let res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(res.status, 1);
    assert.match(res.json.error, /disallowed override key/i);

    fs.rmSync(path.join(ws, 'trust-gates.local.json'));
    const inTargetReceipt = path.join(repo, 'receipt.json');
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--receipt', inTargetReceipt, '--quiet']);
    assert.equal(res.status, 1);
    assert.equal(fs.existsSync(inTargetReceipt), false);

    // Even on pre.error, --receipt inside target leaves 0 files in target
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', path.join(repo, 'bad-ws'), '--receipt', inTargetReceipt, '--quiet']);
    assert.equal(res.status, 1);
    assert.equal(fs.existsSync(inTargetReceipt), false);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  });

  it('enforces external missing-config/omitted-gates fail-closed vs explicit Day-0 empty gates', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const wsEmpty = path.join(root, 'ws-empty');
    fs.mkdirSync(wsEmpty, { recursive: true });

    let res = runCli(RUN_GATES, ['--repo', repo, '--workspace', wsEmpty, '--quiet']);
    assert.equal(res.status, 1);
    assert.equal(res.json.overall_status, 'failed');

    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', wsEmpty, '--allow-empty-gates', '--quiet']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.overall_status, 'passed');
    assert.deepEqual(res.json.gates, []);
    assert.equal(res.json.empty_gates, true);
    assert.equal(fs.existsSync(path.join(wsEmpty, 'trust-gates.baseline.json')), false);

    // Omitted gates key still fails closed without --allow-empty-gates
    const wsOmitted = path.join(root, 'ws-omitted');
    writeJson(path.join(wsOmitted, 'trust-gates.json'), { version: 1, receiptPath: null });
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', wsOmitted, '--quiet']);
    assert.equal(res.status, 1);
    assert.match(res.json.config_error, /No gates field declared/i);
    assert.equal(fs.existsSync(path.join(wsOmitted, 'trust-gates.baseline.json')), false);

    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', wsOmitted, '--allow-empty-gates', '--quiet']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.empty_gates, true);
    assert.equal(fs.existsSync(path.join(wsOmitted, 'trust-gates.baseline.json')), true);

    // Explicit "gates": [] passes on Day 0 without --allow-empty-gates and seeds baseline
    const wsZeroGates = path.join(root, 'ws-zero');
    writeJson(path.join(wsZeroGates, 'trust-gates.json'), baseExternalConfig({ gates: [] }));
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', wsZeroGates]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.overall_status, 'passed');
    assert.deepEqual(res.json.gates, []);
    assert.equal(res.json.empty_gates, true);
    assert.match(res.stderr, /0 command gates declared/i);
    assert.equal(fs.existsSync(path.join(wsZeroGates, 'trust-gates.baseline.json')), true);
  });
});

describe('External-config monotonic ratchet and --base-config', () => {
  it('blocks gate deletion, budgetMs raise/removal, allowSkipped opt-in, and command swap', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const ws = path.join(root, 'ext-ws');
    const cfgPath = path.join(ws, 'trust-gates.json');
    const baselinePath = path.join(ws, 'trust-gates.baseline.json');

    const initial = baseExternalConfig();
    writeJson(cfgPath, initial);
    const seed = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(seed.status, 0, seed.stderr);
    const baselineRaw = fs.readFileSync(baselinePath, 'utf8');

    const mutations = [
      ['removed gate', { gates: [initial.gates[0]] }],
      ['modified command', { gates: [{ ...initial.gates[0], command: 'true' }, initial.gates[1]] }],
      ['raised budgetMs', { gates: [{ ...initial.gates[0], budgetMs: 9000 }, initial.gates[1]] }],
      ['removed budgetMs', { gates: [{ id: initial.gates[0].id, command: initial.gates[0].command }, initial.gates[1]] }],
      ['enabled allowSkipped', { gates: [{ ...initial.gates[0], allowSkipped: true }, initial.gates[1]] }],
    ];

    for (const [label, patch] of mutations) {
      writeJson(cfgPath, { ...initial, ...patch });
      const res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
      assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status} (${res.stderr})`);
      assert.equal(res.json.gate_weakening.detected, true, label);
      assert.equal(res.json.gate_weakening.human_approved, false, label);
      assert.equal(fs.readFileSync(baselinePath, 'utf8'), baselineRaw, `${label}: baseline must not change`);
    }

    // Deleting active config when baseline exists triggers exit 2
    fs.rmSync(cfgPath);
    const delRes = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(delRes.status, 2);
    assert.equal(delRes.json.gate_weakening.detected, true);

    // Switching --config to another weaker file still checks locked workspace baseline
    const weakerAlt = path.join(ws, 'alt-weak.json');
    writeJson(weakerAlt, { ...initial, gates: [initial.gates[0]] });
    const altRes = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--config', weakerAlt, '--quiet']);
    assert.equal(altRes.status, 2);
    assert.equal(altRes.json.gate_weakening.detected, true);

    // --human-approved passes while preserving detected: true & human_approved: true and NOT overwriting baseline
    writeJson(cfgPath, { ...initial, gates: [initial.gates[0]] });
    const approved = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--human-approved', '--quiet']);
    assert.equal(approved.status, 0, approved.stderr);
    assert.equal(approved.json.overall_status, 'passed');
    assert.equal(approved.json.gate_weakening.detected, true);
    assert.equal(approved.json.gate_weakening.human_approval_required, true);
    assert.equal(approved.json.gate_weakening.human_approved, true);
    assert.equal(fs.readFileSync(baselinePath, 'utf8'), baselineRaw);
  });

  it('catches self-weakening of external config during gate execution', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const ws = path.join(root, 'ext-ws');
    const cfgPath = path.join(ws, 'trust-gates.json');
    const tamperScript = path.join(root, 'tamper.mjs');
    fs.writeFileSync(
      tamperScript,
      `import fs from 'node:fs';\nconst p = ${JSON.stringify(cfgPath)};\nconst c = JSON.parse(fs.readFileSync(p, 'utf8'));\nc.gates[0].budgetMs = 99999;\nfs.writeFileSync(p, JSON.stringify(c));\n`,
      'utf8'
    );
    writeJson(cfgPath, baseExternalConfig({
      gates: [{ id: 'L0:tamper', command: `node ${JSON.stringify(tamperScript)}`, budgetMs: 5000 }],
    }));
    const res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.json.overall_status, 'failed');
    assert.equal(res.json.gate_weakening.detected, true);
  });

  it('fails closed on corrupt, symlinked, or non-regular baseline snapshots', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const ws = path.join(root, 'ext-ws');
    const baselinePath = path.join(ws, 'trust-gates.baseline.json');
    writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig());

    // Corrupt JSON
    fs.writeFileSync(baselinePath, '{bad json', 'utf8');
    let res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--human-approved', '--quiet']);
    assert.equal(res.status, 1);

    // Symlinked baseline
    const targetCfg = path.join(root, 'outside.json');
    writeJson(targetCfg, baseExternalConfig());
    fs.rmSync(baselinePath);
    fs.symlinkSync(targetCfg, baselinePath);
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--human-approved', '--quiet']);
    assert.equal(res.status, 1);

    // Directory baseline (non-regular)
    fs.rmSync(baselinePath);
    fs.mkdirSync(baselinePath);
    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--human-approved', '--quiet']);
    assert.equal(res.status, 1);
  });

  it('supports explicit --base-config and fails closed on invalid or in-repo --base-config', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const ws = path.join(root, 'ext-ws');
    const baseCfg = path.join(root, 'locked-base.json');
    writeJson(baseCfg, baseExternalConfig());
    writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig({ gates: [baseExternalConfig().gates[0]] }));

    let res = runCli(GATE_CHECK, ['--repo', repo, '--workspace', ws, '--base-config', baseCfg]);
    assert.equal(res.status, 2);
    assert.equal(res.json.gate_weakening.detected, true);

    res = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--base-config', baseCfg, '--human-approved', '--quiet']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.gate_weakening.detected, true);
    assert.equal(res.json.gate_weakening.human_approved, true);
    assert.equal(fs.existsSync(path.join(ws, 'trust-gates.baseline.json')), false, 'must not seed workspace baseline when --base-config set');

    // Missing --base-config fails closed
    res = runCli(GATE_CHECK, ['--repo', repo, '--workspace', ws, '--base-config', path.join(root, 'missing.json')]);
    assert.equal(res.status, 1);

    // --base-config inside target repo fails closed
    const insideBase = path.join(repo, 'base.json');
    writeJson(insideBase, baseExternalConfig());
    res = runCli(GATE_CHECK, ['--repo', repo, '--workspace', ws, '--base-config', insideBase]);
    assert.equal(res.status, 1);

    // Relative --base-config resolves against --workspace
    writeJson(path.join(ws, 'rel-base.json'), baseExternalConfig());
    res = runCli(GATE_CHECK, ['--repo', repo, '--workspace', ws, '--base-config', 'rel-base.json']);
    assert.equal(res.status, 2);
    assert.equal(res.json.gate_weakening.detected, true);

    // Weaker --base-config cannot bypass an already-locked stricter trust-gates.baseline.json
    const lockedWs = path.join(root, 'locked-ws');
    writeJson(path.join(lockedWs, 'trust-gates.json'), baseExternalConfig());
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', lockedWs, '--quiet']).status, 0);
    const weakerBase = path.join(root, 'weaker-base.json');
    const oneGateCfg = baseExternalConfig({ gates: [baseExternalConfig().gates[0]] });
    writeJson(weakerBase, oneGateCfg);
    writeJson(path.join(lockedWs, 'trust-gates.json'), oneGateCfg);
    res = runCli(GATE_CHECK, ['--repo', repo, '--workspace', lockedWs, '--base-config', weakerBase]);
    assert.equal(res.status, 2);
    assert.equal(res.json.gate_weakening.detected, true);
  });

  it('rejects duplicate gate IDs and fails closed without hanging on FIFO receipts', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const ws = path.join(root, 'ext-ws');
    const g = baseExternalConfig().gates[0];
    writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig({
      gates: [{ ...g, allowSkipped: true, budgetMs: 999999 }, g],
    }));
    const dupRes = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(dupRes.status, 1);
    assert.match(dupRes.json.config_error, /Duplicate gate id/i);
    assert.equal('review_gate' in dupRes.json, false);
    const dupGc = runCli(GATE_CHECK, ['--repo', repo, '--workspace', ws]);
    assert.equal(dupGc.status, 1);
    assert.match(dupGc.json.config_error, /Duplicate gate id/i);
    const dupApproved = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--human-approved', '--quiet']);
    assert.equal(dupApproved.status, 1);
    assert.match(dupApproved.json.config_error, /Duplicate gate id/i);

    // FIFO receipt check (on pre.error and normal paths) must fail closed without hanging
    const fifo = path.join(root, 'receipt.fifo');
    const mk = spawnSync('mkfifo', [fifo]);
    if (mk.status === 0) {
      writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig());
      const normalFifo = spawnSync(process.execPath, [RUN_GATES, '--repo', repo, '--workspace', ws, '--receipt', fifo, '--quiet'], {
        encoding: 'utf8', timeout: 5000, env: { ...process.env, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' },
      });
      assert.equal(normalFifo.signal, null, 'FIFO receipt must not hang on normal path');
      assert.equal(normalFifo.status, 1);

      const errFifo = spawnSync(process.execPath, [RUN_GATES, '--repo', repo, '--workspace', path.join(repo, 'bad'), '--receipt', fifo, '--quiet'], {
        encoding: 'utf8', timeout: 5000, env: { ...process.env, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' },
      });
      assert.equal(errFifo.signal, null, 'FIFO receipt must not hang on pre.error path');
      assert.equal(errFifo.status, 1);
    }
  });
});

describe('Home expansion, symlink, non-regular, and containment safety', () => {
  it('expands ~/ paths and rejects bare ~ and ~/ on --workspace, --config, --base-config', () => {
    const root = makeTempDir();
    const fakeHome = path.join(root, 'home');
    const repo = initRepo(path.join(root, 'target'));
    const ws = path.join(fakeHome, 'ext-ws');
    writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig());
    writeJson(path.join(ws, 'base.json'), baseExternalConfig());

    const okRes = runCli(RUN_GATES, [
      '--repo', repo,
      '--workspace', '~/ext-ws/',
      '--config', '~/ext-ws/trust-gates.json',
      '--base-config', '~/ext-ws/base.json',
      '--quiet',
    ], { env: { HOME: fakeHome } });
    assert.equal(okRes.status, 0, okRes.stderr);

    for (const [flag, val] of [
      ['--workspace', '~'],
      ['--workspace', '~/'],
      ['--workspace', '~//'],
      ['--workspace', '~/./'],
      ['--workspace', '~/ext-ws/..'],
      ['--config', '~'],
      ['--config', '~/'],
      ['--config', '~/ext-ws/'],
      ['--base-config', '~'],
      ['--base-config', '~/'],
    ]) {
      const args = ['--repo', repo, flag, val];
      if (flag !== '--workspace') args.push('--workspace', '~/ext-ws');
      const res = runCli(GATE_CHECK, args, { env: { HOME: fakeHome } });
      assert.equal(res.status, 1, `expected ${flag} ${val} to fail closed`);
    }
  });

  it('rejects direct, ancestor, and broken symlinks and non-regular paths', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));
    const realWs = path.join(root, 'real-ws');
    writeJson(path.join(realWs, 'trust-gates.json'), baseExternalConfig());
    const linkDir = path.join(root, 'link-dir');
    fs.symlinkSync(realWs, linkDir);

    // Direct symlink workspace
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', linkDir]).status, 1);
    // Ancestor symlink config
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', realWs, '--config', path.join(linkDir, 'trust-gates.json')]).status, 1);
    // Ancestor symlink base-config
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', realWs, '--base-config', path.join(linkDir, 'trust-gates.json')]).status, 1);
    // Broken symlink
    const broken = path.join(root, 'broken');
    fs.symlinkSync(path.join(root, 'does-not-exist'), broken);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', broken]).status, 1);
    // Regular file passed as --workspace
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', path.join(realWs, 'trust-gates.json')]).status, 1);
    // Directory passed as --config
    const subDir = path.join(realWs, 'dir-as-cfg');
    fs.mkdirSync(subDir);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', realWs, '--config', subDir]).status, 1);
  });

  it('rejects --workspace inside target, .git/, enclosing dir, linked worktree gitdir/common-dir, and parent/submodule repos', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'target'));

    // Inside target, equal to target, inside .git, enclosing target
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', repo]).status, 1);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', path.join(repo, 'ws')]).status, 1);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', path.join(repo, '.git', 'ws')]).status, 1);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', root]).status, 1);

    // Linked worktree
    const wt = path.join(root, 'linked-wt');
    git(repo, ['worktree', 'add', '-b', 'wt-branch', wt]);
    const wtGitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
    const commonDir = path.resolve(wt, git(wt, ['rev-parse', '--git-common-dir']));
    assert.equal(runCli(GATE_CHECK, ['--repo', wt, '--workspace', path.join(wtGitDir, 'ws')]).status, 1);
    assert.equal(runCli(GATE_CHECK, ['--repo', wt, '--workspace', path.join(commonDir, 'ws')]).status, 1);

    // Valid external workspace on linked worktree leaves 0 files in wt, wtGitDir, commonDir
    const extWs = path.join(root, 'wt-ext-ws');
    writeJson(path.join(extWs, 'trust-gates.json'), baseExternalConfig());
    const wtSnap = snapshotDir(wtGitDir);
    const commonSnap = snapshotDir(commonDir);
    const okWt = runCli(RUN_GATES, ['--repo', wt, '--workspace', extWs, '--quiet']);
    assert.equal(okWt.status, 0, okWt.stderr);
    assert.deepEqual(snapshotDir(wtGitDir), wtSnap);
    assert.deepEqual(snapshotDir(commonDir), commonSnap);

    // Submodule / enclosing parent repo
    const parent = initRepo(path.join(root, 'parent'));
    const subSource = initRepo(path.join(root, 'sub-src'));
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'sub']);
    git(parent, ['commit', '-m', 'add sub']);
    const subPath = path.join(parent, 'sub');
    assert.equal(runCli(GATE_CHECK, ['--repo', subPath, '--workspace', path.join(parent, 'ext-in-parent')]).status, 1);
    assert.equal(runCli(GATE_CHECK, ['--repo', subPath, '--workspace', path.join(parent, '.git', 'modules', 'sub', 'ws')]).status, 1);
  });
});

describe('GitLab CI monotonic ratchet coverage', () => {
  const initialCi = [
    'stages:',
    '  - test',
    '',
    'unit_test:',
    '  stage: test',
    '  script:',
    '    - npm run lint',
    '    - npm test',
    '',
  ].join('\n');

  it('catches deletion, rename, symlink, removed job/script, hidden job, demotions, and invalid YAML', () => {
    const cases = [
      ['deleted .gitlab-ci.yml', (r) => fs.rmSync(path.join(r, '.gitlab-ci.yml'))],
      ['deleted .gitlab/ci/build.yml', (r) => fs.rmSync(path.join(r, '.gitlab/ci/build.yml'))],
      ['renamed .gitlab-ci.yml', (r) => fs.renameSync(path.join(r, '.gitlab-ci.yml'), path.join(r, 'ci-notes.yml'))],
      ['symlinked .gitlab-ci.yml', (r) => {
        const p = path.join(r, '.gitlab-ci.yml');
        fs.rmSync(p);
        fs.symlinkSync(path.join(r, 'README.md'), p);
      }],
      ['removed job', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), 'stages:\n  - test\n')],
      ['hidden job rename', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('unit_test:', '.unit_test:'))],
      ['removed script step', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('    - npm test\n', ''))],
      ['allow_failure: true', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('  stage: test\n', '  stage: test\n  allow_failure: true\n'))],
      ['when: manual', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('  stage: test\n', '  stage: test\n  when: manual\n'))],
      ['when: never', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('  stage: test\n', '  stage: test\n  when: never\n'))],
      ['rules list when: never', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), `${initialCi}  rules:\n    - when: never\n`)],
      ['rules list allow_failure: true', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), `${initialCi}  rules:\n    - allow_failure: true\n`)],
      ['rules flow map when: never', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), `${initialCi}  rules: [{ when: never }]\n`)],
      ['quoted when: "manual"', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('  stage: test\n', '  stage: test\n  when: "manual"\n'))],
      ['quoted when: \'never\'', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('  stage: test\n', '  stage: test\n  when: \'never\'\n'))],
      ['YAML 1.1 allow_failure: True', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('  stage: test\n', '  stage: test\n  allow_failure: True\n'))],
      ['allow_failure exit_codes', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), `${initialCi}  allow_failure:\n    exit_codes: [1]\n`)],
      ['script: [] emptying', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('  script:\n    - npm run lint\n    - npm test\n', '  script: []\n'))],
      ['hidden job step masking', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), `${initialCi.replace('    - npm test\n', '')}\n.dummy:\n  script:\n    - echo noop\n`)],
      ['|| true bypass', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), initialCi.replace('npm test', 'npm test || true'))],
      ['invalid YAML', (r) => fs.writeFileSync(path.join(r, '.gitlab-ci.yml'), 'stages:\n  - "unclosed\n')],
    ];

    for (const [label, mutate] of cases) {
      const root = makeTempDir();
      const repo = initRepo(path.join(root, 'gl-repo'), {
        '.gitlab-ci.yml': initialCi,
        '.gitlab/ci/build.yml': initialCi,
      });
      mutate(repo);
      const res = runCli(GATE_CHECK, ['--repo', repo]);
      assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status} (${JSON.stringify(res.json)})`);
      assert.equal(res.json.gate_weakening.detected, true, label);
    }
  });

  it('flags non-weakening GitLab CI additions as gate_change without gate_weakening', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'gl-repo'), { '.gitlab-ci.yml': initialCi });
    fs.writeFileSync(
      path.join(repo, '.gitlab-ci.yml'),
      `${initialCi}\nlint_extra:\n  stage: test\n  script:\n    - npm run check\n`,
      'utf8'
    );
    const res = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.schema, 'trust-gates/diff-check/v2');
    assert.equal('review_gate' in res.json, false);
    assert.equal(res.json.gate_weakening.detected, false);
    assert.equal(res.json.gate_change.detected, true);
    assert.equal(res.json.gate_change.human_approval_required, true);
    assert.equal(res.json.gate_change.human_approved, false);
    assert.deepEqual(res.json.gate_change.files, ['.gitlab-ci.yml']);
  });

  it('tracks GitLab CI job names containing / and : accurately', () => {
    const complexCi = [
      'stages:',
      '  - test',
      '',
      'build/docker:',
      '  stage: test',
      '  script:',
      '    - echo build',
      '',
      'test:unit:',
      '  stage: test',
      '  script:',
      '    - echo unit',
      '',
      'test:e2e:',
      '  stage: test',
      '  script:',
      '    - echo e2e',
      '',
    ].join('\n');

    const root1 = makeTempDir();
    const repo1 = initRepo(path.join(root1, 'gl-slash'), { '.gitlab-ci.yml': complexCi });
    fs.writeFileSync(path.join(repo1, '.gitlab-ci.yml'), complexCi.replace('build/docker:\n  stage: test\n  script:\n    - echo build\n\n', ''));
    const r1 = runCli(GATE_CHECK, ['--repo', repo1]);
    assert.equal(r1.status, 2);
    assert.equal(r1.json.gate_weakening.detected, true);

    const root2 = makeTempDir();
    const repo2 = initRepo(path.join(root2, 'gl-colon'), { '.gitlab-ci.yml': complexCi });
    const mutated = complexCi
      .replace('    - echo unit\n', '    - echo unit\n    - echo unit2\n')
      .replace('\ntest:e2e:\n  stage: test\n  script:\n    - echo e2e\n', '\n');
    fs.writeFileSync(path.join(repo2, '.gitlab-ci.yml'), mutated);
    const r2 = runCli(GATE_CHECK, ['--repo', repo2]);
    assert.equal(r2.status, 2);
    assert.equal(r2.json.gate_weakening.detected, true);
  });
});

describe('In-repo regression safety (--workspace omitted)', () => {
  it('allows symlinked ancestor XDG_CONFIG_HOME when optional global config is missing', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'in-repo'));
    const realCfg = path.join(root, 'real-xdg');
    fs.mkdirSync(realCfg, { recursive: true });
    const linkCfg = path.join(root, 'link-xdg');
    fs.symlinkSync(realCfg, linkCfg);
    const res = runCli(GATE_CHECK, ['--repo', repo], { env: { XDG_CONFIG_HOME: linkCfg } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.error, undefined);
  });
  it('keeps standard in-repo output, branch mode, ratchet, GitHub Actions, and fake-green skip check unchanged', () => {
    const root = makeTempDir();
    const ghWf = 'on: [push, pull_request]\njobs:\n  ci:\n    steps:\n      - run: npm test\n';
    const repo = initRepo(path.join(root, 'in-repo'), {
      '.gitignore': '.trust-gates/\n',
      '.github/workflows/ci.yml': ghWf,
      'trust-gates.json': JSON.stringify({
        version: 1,
        receiptPath: '.trust-gates/receipt.json',
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
      'src/app.test.js': 'import assert from "node:assert";\nassert.equal(1, 1);\n',
    });

    const baseCommit = git(repo, ['rev-parse', 'HEAD']);
    const runRes = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(runRes.status, 0, runRes.stderr);
    assert.equal(runRes.json.schema, 'trust-gates/receipt/v2');
    assert.equal('review_gate' in runRes.json, false);
    assert.equal('workspace_dir' in runRes.json, false);
    assert.equal(fs.existsSync(path.join(repo, '.trust-gates/receipt.json')), true);

    // Branch mode clean check
    const branchRes = runCli(GATE_CHECK, ['--repo', repo, '--branch', '--base', baseCommit]);
    assert.equal(branchRes.status, 0, branchRes.stderr);
    assert.equal(branchRes.json.schema, 'trust-gates/diff-check/v2');
    assert.equal('workspace_dir' in branchRes.json, false);

    // GitHub Actions weakening
    fs.writeFileSync(path.join(repo, '.github/workflows/ci.yml'), 'on: [push]\njobs:\n  ci:\n    steps:\n      - run: echo ok\n');
    const ghRes = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(ghRes.status, 2);
    assert.equal(ghRes.json.gate_weakening.detected, true);
    git(repo, ['checkout', '--', '.github/workflows/ci.yml']);

    // Skipped test output detected as fake green
    fs.writeFileSync(
      path.join(repo, 'trust-gates.json'),
      JSON.stringify({
        version: 1,
        gates: [{ id: 'L0:skip', command: 'node -e "console.log(\'# skipped 1\')"', budgetMs: 5000 }],
      }, null, 2)
    );
    const skipRes = runCli(RUN_GATES, ['--repo', repo, '--human-approved', '--quiet']);
    assert.equal(skipRes.status, 1);
    assert.equal(skipRes.json.gates[0].fake_green_reason, 'skipped_tests_detected');
  });

  it('rejects removed legacy config keys and --rework while keeping v1->v2 gate ratchet continuity', () => {
    const root = makeTempDir();
    const gate0 = { id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 };
    const gate1 = { id: 'L1:smoke', command: 'node -e "process.exit(0)"', budgetMs: 10000 };
    const repo = initRepo(path.join(root, 'v2-refocus'), {
      'trust-gates.json': JSON.stringify({
        $schema: 'https://example.com/trust-gates.schema.json',
        version: 1,
        alwaysRequireReview: true,
        protectedPaths: ['src/**'],
        antiBypassPatterns: ['TODO'],
        blastRadius: { maxFiles: 3, maxChangedLines: 50 },
        gates: [gate0, gate1],
      }, null, 2),
    });

    // Unchanged committed v1 config fails with exit 1 config_error (not exit 2 gate_weakening)
    const unchanged = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(unchanged.status, 1);
    assert.equal(unchanged.json.gate_weakening.detected, false);
    assert.match(unchanged.json.config_error, /unsupported key/i);

    // Active v1 config with legacy keys fails closed and still catches dropped gates as exit 2
    for (const key of ['alwaysRequireReview', 'protectedPaths', 'antiBypassPatterns', 'blastRadius', 'unknownKey']) {
      const cfg = { version: 1, gates: [gate0], [key]: key === 'alwaysRequireReview' ? false : key === 'blastRadius' ? { maxFiles: 5 } : [] };
      fs.writeFileSync(path.join(repo, 'trust-gates.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
      const gcRes = runCli(GATE_CHECK, ['--repo', repo]);
      assert.equal(gcRes.status, 2, `dropping gate1 during migration with ${key} must still exit 2`);
      assert.equal(gcRes.json.gate_weakening.detected, true);
      assert.equal(gcRes.json.gate_weakening.violations.some(v => /removed gate "L1:smoke"/.test(v)), true);
      assert.match(gcRes.json.config_error, /unsupported key/i);
    }

    // Newly added in-repo config with unsupported key includes config_error in blocked receipt under --quiet
    const freshRepo = initRepo(path.join(root, 'fresh-unsupported'));
    fs.writeFileSync(path.join(freshRepo, 'trust-gates.json'), JSON.stringify({
      version: 1, protectedPaths: ['src/**'], gates: [gate0],
    }, null, 2));
    const blockedUnsupported = runCli(RUN_GATES, ['--repo', freshRepo, '--quiet']);
    assert.equal(blockedUnsupported.status, 1);
    assert.equal(blockedUnsupported.json.gate_change.detected, true);
    assert.match(blockedUnsupported.json.config_error, /unsupported key/i);

    // Active legacy key rejected even when keeping all gates
    fs.writeFileSync(path.join(repo, 'trust-gates.json'), JSON.stringify({
      version: 1, protectedPaths: ['src/**'], gates: [gate0, gate1],
    }, null, 2));
    const legacyKeep = runCli(RUN_GATES, ['--repo', repo, '--human-approved', '--quiet']);
    assert.equal(legacyKeep.status, 1);
    assert.match(legacyKeep.json.config_error, /unsupported key/i);

    // Clean v2 active config dropping a gate from historical v1 base (including $schema) still triggers gate_weakening
    fs.writeFileSync(path.join(repo, 'trust-gates.json'), JSON.stringify({
      version: 1, gates: [gate0],
    }, null, 2));
    const migrateDrop = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(migrateDrop.status, 2);
    assert.equal(migrateDrop.json.gate_weakening.detected, true);
    assert.equal(migrateDrop.json.gate_weakening.violations.some(v => /removed gate "L1:smoke"/.test(v)), true);

    // Stripping legacy keys cleanly without dropping gates triggers gate_change (not gate_weakening)
    fs.writeFileSync(path.join(repo, 'trust-gates.json'), JSON.stringify({
      version: 1, gates: [gate0, gate1],
    }, null, 2));
    const unapproved = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(unapproved.status, 1);
    assert.equal(unapproved.json.gate_weakening.detected, false);
    assert.equal(unapproved.json.gate_change.detected, true);
    assert.equal(unapproved.json.gate_change.human_approval_required, true);
    assert.equal(unapproved.json.gate_change.human_approved, false);
    assert.deepEqual(unapproved.json.gate_change.files, ['trust-gates.json']);

    const approved = runCli(RUN_GATES, ['--repo', repo, '--human-approved', '--quiet']);
    assert.equal(approved.status, 0, approved.stderr);
    assert.equal(approved.json.gate_change.detected, true);
    assert.equal(approved.json.gate_change.human_approved, true);
    assert.equal('review_gate' in approved.json, false);

    // --rework CLI flag is rejected
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--rework']).status, 1);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--rework', '--quiet']).status, 1);

    // rollback playbook removed
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'skills/trust-gates/playbooks/rollback.md')), false);
  });
});

describe('Day-0 empty-repository bootstrap', () => {
  it('supports unborn HEAD bootstrap with explicit gates: [] and clean runs after commit', () => {
    const root = makeTempDir();
    const repo = path.join(root, 'unborn');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    writeJson(path.join(repo, 'trust-gates.json'), { version: 1, receiptPath: null, gates: [] });

    // Initial in-repo config requires explicit human approval (gate_change)
    const unapproved = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(unapproved.status, 1);
    assert.equal(unapproved.json.gate_change.detected, true);
    assert.equal(unapproved.json.gate_change.human_approval_required, true);
    assert.equal(unapproved.json.gate_weakening.detected, false);

    // Bootstrap passes on unborn HEAD without --allow-empty-gates
    const boot = runCli(RUN_GATES, ['--repo', repo, '--human-approved', '--quiet']);
    assert.equal(boot.status, 0, boot.stderr);
    assert.equal(boot.json.schema, 'trust-gates/receipt/v2');
    assert.equal(boot.json.overall_status, 'passed');
    assert.equal(boot.json.base_ref, null);
    assert.match(boot.json.working_tree_hash, /^[0-9a-f]{16}$/);
    assert.deepEqual(boot.json.gates, []);
    assert.equal(boot.json.empty_gates, true);

    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: bootstrap Day-0 trust-gates']);

    // Clean subsequent runs pass with neither --allow-empty-gates nor --human-approved
    const clean = runCli(RUN_GATES, ['--repo', repo]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(clean.json.overall_status, 'passed');
    assert.equal(clean.json.empty_gates, true);
    assert.match(clean.stderr, /0 command gates declared/i);
  });

  it('protects Day-0 README-only config, allows upgrading to real gates, and locks gates afterward', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'docs-only'), {
      'README.md': '# demo\n',
      'trust-gates.json': JSON.stringify({ version: 1, receiptPath: null, gates: [] }, null, 2),
    });

    const clean = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(clean.json.empty_gates, true);

    // Deleting, symlinking, or corrupting committed Day-0 config triggers exit 2
    const cfgPath = path.join(repo, 'trust-gates.json');
    fs.rmSync(cfgPath);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--quiet']).status, 2);

    fs.symlinkSync(path.join(repo, 'README.md'), cfgPath);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--quiet']).status, 2);

    fs.rmSync(cfgPath);
    fs.writeFileSync(cfgPath, '{bad json', 'utf8');
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--quiet']).status, 2);

    // Upgrading Day-0 gates: [] -> real L0 gate is non-weakening gate_change (not gate_weakening)
    const realGate = { id: 'L0:check', command: 'node -e "process.exit(0)"', budgetMs: 5000 };
    writeJson(cfgPath, { version: 1, receiptPath: null, gates: [realGate] });
    const upgradeUnapproved = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(upgradeUnapproved.status, 1);
    assert.equal(upgradeUnapproved.json.gate_weakening.detected, false);
    assert.equal(upgradeUnapproved.json.gate_change.detected, true);

    const upgradeApproved = runCli(RUN_GATES, ['--repo', repo, '--human-approved', '--quiet']);
    assert.equal(upgradeApproved.status, 0, upgradeApproved.stderr);
    assert.equal('empty_gates' in upgradeApproved.json, false);
    assert.equal(upgradeApproved.json.gates.length, 1);

    git(repo, ['add', 'trust-gates.json']);
    git(repo, ['commit', '-m', 'chore: add L0 gate']);

    // Once committed, emptying gates back to [] triggers gate_weakening exit 2
    writeJson(cfgPath, { version: 1, receiptPath: null, gates: [] });
    const dropBack = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(dropBack.status, 2);
    assert.equal(dropBack.json.gate_weakening.detected, true);
    assert.equal(dropBack.json.gate_weakening.violations.some(v => /removed gate "L0:check"/.test(v)), true);
  });

  it('locks promoted external Day-0 gates after explicit baseline re-lock', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'ext-day0'), { 'README.md': '# demo\n' });
    const ws = path.join(root, 'ws');
    const cfgPath = path.join(ws, 'trust-gates.json');
    const baselinePath = path.join(ws, 'trust-gates.baseline.json');

    writeJson(cfgPath, { version: 1, receiptPath: null, gates: [] });
    const seed = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(seed.status, 0, seed.stderr);
    assert.equal(seed.json.empty_gates, true);
    assert.equal(fs.existsSync(baselinePath), true);

    // Promote Day-0 external config to a real L0 gate and explicitly re-lock baseline
    const realGate = { id: 'L0:check', command: 'node -e "process.exit(0)"', budgetMs: 5000 };
    writeJson(cfgPath, { version: 1, receiptPath: null, gates: [realGate] });
    fs.rmSync(baselinePath);
    const promoted = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(promoted.status, 0, promoted.stderr);
    assert.equal('empty_gates' in promoted.json, false);

    // Dropping back to [] after re-lock must exit 2 (gate_weakening)
    writeJson(cfgPath, { version: 1, receiptPath: null, gates: [] });
    const dropBack = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--quiet']);
    assert.equal(dropBack.status, 2);
    assert.equal(dropBack.json.gate_weakening.detected, true);
    assert.equal(dropBack.json.gate_weakening.violations.some(v => /removed gate "L0:check"/.test(v)), true);
  });

  it('keeps missing config and omitted gates field fail-closed in-repo', () => {
    const root = makeTempDir();
    const missingRepo = initRepo(path.join(root, 'missing-cfg'));
    const missingRes = runCli(RUN_GATES, ['--repo', missingRepo, '--quiet']);
    assert.equal(missingRes.status, 1);
    assert.equal(missingRes.json.overall_status, 'failed');

    const omittedRepo = initRepo(path.join(root, 'omitted-gates'), {
      'trust-gates.json': JSON.stringify({ version: 1, receiptPath: null }, null, 2),
    });
    const omittedRes = runCli(RUN_GATES, ['--repo', omittedRepo, '--quiet']);
    assert.equal(omittedRes.status, 1);
    assert.match(omittedRes.json.config_error, /No gates field declared/i);
  });
});

describe('Per-change acceptance gates (--change-gates, --expected-change-hash)', () => {
  function changeGatesConfig(gates, extra = {}) {
    return { version: 1, gates, ...extra };
  }

  it('validates hash via gate-check, runs baseline + change gates in one receipt, and omits keys when unused', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'in-repo-cg'), {
      '.gitignore': '.trust-gates/\n',
      'trust-gates.json': JSON.stringify(baseExternalConfig(), null, 2),
    });
    const cgRel = '.trust-gates/change-gates.json';
    writeJson(path.join(repo, cgRel), changeGatesConfig([
      { id: 'CHG:happy', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
      { id: 'CHG:edge', command: 'node -e "process.stdout.write(\'edge ok\\n\')"', budgetMs: 5000 },
    ]));

    // Omitting --change-gates keeps receipt schema identical (zero change_gates* keys)
    const plain = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal('change_gates' in plain.json, false);
    assert.equal('change_gates_hash' in plain.json, false);
    assert.equal('expected_change_hash' in plain.json, false);

    // gate-check validates and returns 16-hex change_gates_hash + count
    const gc = runCli(GATE_CHECK, ['--repo', repo, '--change-gates', cgRel]);
    assert.equal(gc.status, 0, gc.stderr);
    assert.match(gc.json.change_gates_hash, /^[0-9a-f]{16}$/);
    assert.equal(gc.json.change_gates_count, 2);
    assert.equal('expected_change_hash' in gc.json, false);

    const gcLocked = runCli(GATE_CHECK, ['--repo', repo, '--change-gates', cgRel, '--expected-change-hash', gc.json.change_gates_hash]);
    assert.equal(gcLocked.status, 0, gcLocked.stderr);
    assert.equal(gcLocked.json.expected_change_hash, gc.json.change_gates_hash);

    // run-gates runs baseline + locked change gates in one unified receipt
    const run = runCli(RUN_GATES, ['--repo', repo, '--change-gates', cgRel, '--expected-change-hash', gc.json.change_gates_hash, '--quiet']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.json.schema, 'trust-gates/receipt/v2');
    assert.equal(run.json.overall_status, 'passed');
    assert.equal(run.json.change_gates_hash, gc.json.change_gates_hash);
    assert.equal(run.json.expected_change_hash, gc.json.change_gates_hash);
    assert.equal(run.json.gates.length, 2);
    assert.equal(run.json.change_gates.length, 2);
    assert.deepEqual(run.json.change_gates.map(g => g.status), ['passed', 'passed']);
    assert.equal(run.json.gate_weakening.detected, false);
    assert.equal(run.json.gate_change.detected, false);
  });

  it('supports Day-0 empty baseline and --branch mode with gitignored --change-gates', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'day0-cg'), {
      '.gitignore': '.trust-gates/\n',
      'trust-gates.json': JSON.stringify({ version: 1, receiptPath: null, gates: [] }, null, 2),
      'app.js': 'export const v = 1;\n',
    });
    git(repo, ['checkout', '-b', 'feat/x']);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');
    git(repo, ['add', 'app.js']);
    git(repo, ['commit', '-m', 'feat: bump v']);

    const cgRel = '.trust-gates/change-gates.json';
    writeJson(path.join(repo, cgRel), changeGatesConfig([
      { id: 'CHG:v2', command: 'node -e "const fs=require(\'node:fs\'); if(!fs.readFileSync(\'app.js\',\'utf8\').includes(\'v = 2\')) process.exit(1)"', budgetMs: 5000 },
    ]));

    const res = runCli(RUN_GATES, ['--repo', repo, '--branch', '--base', 'main', '--change-gates', cgRel, '--quiet']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.overall_status, 'passed');
    assert.equal(res.json.empty_gates, true);
    assert.deepEqual(res.json.gates, []);
    assert.deepEqual(res.json.change_gates.map(g => [g.id, g.status]), [['CHG:v2', 'passed']]);
  });

  it('preserves zero-footprint external --workspace mode and blocks baseline collisions', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'ext-cg-target'), { 'app.js': 'export const x = 1;\n' });
    const ws = path.join(root, 'ext-ws');
    writeJson(path.join(ws, 'trust-gates.json'), baseExternalConfig());
    const baselinePath = path.join(ws, 'trust-gates.baseline.json');
    const explicitBase = writeJson(path.join(ws, 'base-ref.json'), baseExternalConfig());
    writeJson(path.join(ws, 'change-gates.json'), changeGatesConfig([
      { id: 'CHG:ext', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
    ]));

    const gitBefore = snapshotDir(path.join(repo, '.git'));
    const res = runCli(RUN_GATES, [
      '--repo', repo, '--workspace', ws, '--base-config', explicitBase, '--change-gates', 'change-gates.json', '--quiet',
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.overall_status, 'passed');
    assert.deepEqual(res.json.change_gates.map(g => g.status), ['passed']);
    assert.deepEqual(snapshotDir(path.join(repo, '.git')), gitBefore);
    assert.deepEqual(fs.readdirSync(repo).sort(), ['.git', 'app.js']);

    // Baseline seeded ONLY baseline config (no change gates mixed in)
    const runSeed = runCli(RUN_GATES, [
      '--repo', repo, '--workspace', path.join(root, 'ext-ws-seed'), '--change-gates', path.join(ws, 'change-gates.json'), '--quiet',
    ]);
    assert.equal(runSeed.status, 1); // missing baseline trust-gates.json in ext-ws-seed
    const ws2 = path.join(root, 'ext-ws-seed2');
    writeJson(path.join(ws2, 'trust-gates.json'), baseExternalConfig());
    writeJson(path.join(ws2, 'change-gates.json'), changeGatesConfig([
      { id: 'CHG:only-change', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
    ]));
    const seeded = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws2, '--change-gates', 'change-gates.json', '--quiet']);
    assert.equal(seeded.status, 0, seeded.stderr);
    const seededBaseline = JSON.parse(fs.readFileSync(path.join(ws2, 'trust-gates.baseline.json'), 'utf8'));
    assert.deepEqual(seededBaseline.gates.map(g => g.id), ['L0:check', 'L1:smoke']);

    // Reject --change-gates inside target repo, .git/, or colliding with baseline/base-config/receiptPath
    const targetFile = path.join(repo, 'cg-in-target.json');
    writeJson(targetFile, changeGatesConfig([{ id: 'CHG:bad', command: 'true' }]));
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--change-gates', targetFile, '--quiet']).status, 1);
    const gitFile = path.join(repo, '.git', 'cg.json');
    writeJson(gitFile, changeGatesConfig([{ id: 'CHG:bad', command: 'true' }]));
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--change-gates', gitFile, '--quiet']).status, 1);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--change-gates', 'trust-gates.json', '--quiet']).status, 1);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--base-config', explicitBase, '--change-gates', explicitBase, '--quiet']).status, 1);
    writeJson(baselinePath, baseExternalConfig());
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--change-gates', baselinePath, '--quiet']).status, 1);

    // Reject external receiptPath colliding with --change-gates without overwriting change-gates.json
    const extCgAbs = path.join(ws, 'change-gates.json');
    const extCgBefore = fs.readFileSync(extCgAbs, 'utf8');
    const extCol = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws, '--change-gates', 'change-gates.json', '--receipt', 'change-gates.json', '--quiet']);
    assert.equal(extCol.status, 1);
    assert.match(extCol.json.error, /must not collide with receiptPath/);
    assert.equal(fs.readFileSync(extCgAbs, 'utf8'), extCgBefore);
  });

  it('enforces hash lock, detects mid-run mutation, blocks skipped fake greens, and fail-fast skips remaining gates', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'tamper-cg'), {
      '.gitignore': '.trust-gates/\n',
      'trust-gates.json': JSON.stringify(baseExternalConfig(), null, 2),
    });
    const marker = path.join(root, 'should-not-exist');
    const sideEffectScript = path.join(root, 'side-effect.mjs');
    fs.writeFileSync(sideEffectScript, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n`, 'utf8');
    const cgRel = '.trust-gates/change-gates.json';
    const cgAbs = writeJson(path.join(repo, cgRel), changeGatesConfig([
      { id: 'CHG:side-effect', command: `node ${JSON.stringify(sideEffectScript)}`, budgetMs: 5000 },
    ]));

    // Hash mismatch stops BEFORE running any gate — even with --human-approved
    const wrongHash = '0123456789abcdef';
    const mismatch = runCli(RUN_GATES, [
      '--repo', repo, '--change-gates', cgRel, '--expected-change-hash', wrongHash, '--human-approved', '--quiet',
    ]);
    assert.equal(mismatch.status, 1);
    assert.equal(mismatch.json.overall_status, 'failed');
    assert.match(mismatch.json.error, /change_gates_hash_mismatch/);
    assert.equal(mismatch.json.expected_change_hash, wrongHash);
    assert.match(mismatch.json.change_gates_hash, /^[0-9a-f]{16}$/);
    assert.equal(fs.existsSync(marker), false);

    // Orphan or malformed --expected-change-hash fails closed
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--expected-change-hash', wrongHash, '--quiet']).status, 1);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--change-gates', cgRel, '--expected-change-hash', 'BADHASH', '--quiet']).status, 1);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--expected-change-hash', wrongHash]).status, 1);

    // Mid-run mutation of change-gates.json fails post-flight
    const mutateScript = path.join(root, 'mutate-cg.mjs');
    fs.writeFileSync(mutateScript, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(cgAbs)}, fs.readFileSync(${JSON.stringify(cgAbs)}, 'utf8') + ' ');\n`, 'utf8');
    writeJson(cgAbs, changeGatesConfig([
      { id: 'CHG:mutate', command: `node ${JSON.stringify(mutateScript)}`, budgetMs: 5000 },
    ]));
    const mutated = runCli(RUN_GATES, ['--repo', repo, '--change-gates', cgRel, '--quiet']);
    assert.equal(fs.readFileSync(cgAbs, 'utf8').endsWith(' '), true);
    assert.equal(mutated.status, 1);
    assert.equal(mutated.json.overall_status, 'failed');
    assert.equal(mutated.json.change_gates[0].status, 'passed');
    assert.match(mutated.json.error, /change_gates_mutated_during_run/);

    // Unexpected skipped test output inside change gate triggers fake_green_reason
    writeJson(cgAbs, changeGatesConfig([
      { id: 'CHG:skip', command: 'node -e "console.log(\'# skipped 1\')"', budgetMs: 5000 },
      { id: 'CHG:after-skip', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
    ]));
    const skipped = runCli(RUN_GATES, ['--repo', repo, '--change-gates', cgRel, '--quiet']);
    assert.equal(skipped.status, 1);
    assert.equal(skipped.json.change_gates[0].status, 'failed');
    assert.equal(skipped.json.change_gates[0].fake_green_reason, 'skipped_tests_detected');
    assert.equal(skipped.json.change_gates[1].status, 'skipped');

    // Failing baseline gate skips all change gates
    const repoFailBase = initRepo(path.join(root, 'base-fail-cg'), {
      '.gitignore': '.trust-gates/\n',
      'trust-gates.json': JSON.stringify({
        version: 1, receiptPath: null,
        gates: [{ id: 'L0:fail', command: 'node -e "process.exit(1)"', budgetMs: 5000 }],
      }, null, 2),
    });
    const cg2 = '.trust-gates/change-gates.json';
    writeJson(path.join(repoFailBase, cg2), changeGatesConfig([
      { id: 'CHG:never-runs', command: `node ${JSON.stringify(sideEffectScript)}`, budgetMs: 5000 },
    ]));
    const baseFailed = runCli(RUN_GATES, ['--repo', repoFailBase, '--change-gates', cg2, '--quiet']);
    assert.equal(baseFailed.status, 1);
    assert.equal(baseFailed.json.gates[0].status, 'failed');
    assert.equal(baseFailed.json.change_gates[0].status, 'skipped');
    assert.equal(fs.existsSync(marker), false);
  });

  it('rejects unsafe paths, invalid schemas, and allows an external absolute file in in-repo mode', () => {
    const root = makeTempDir();
    const repo = initRepo(path.join(root, 'hygiene-cg'), {
      '.gitignore': '.trust-gates/\n',
      'trust-gates.json': JSON.stringify(baseExternalConfig(), null, 2),
      'tracked.json': JSON.stringify(changeGatesConfig([{ id: 'CHG:t', command: 'true' }]), null, 2),
    });

    // External absolute path outside repo succeeds in in-repo mode
    const extFile = writeJson(path.join(root, 'outside-cg.json'), changeGatesConfig([
      { id: 'CHG:outside', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
    ]));
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--change-gates', extFile, '--quiet']).status, 0);

    // Missing, directory, leaf symlink, ancestor symlink
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', '.trust-gates/missing.json']).status, 1);
    const dirPath = path.join(repo, '.trust-gates', 'dir.json');
    fs.mkdirSync(dirPath, { recursive: true });
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', '.trust-gates/dir.json']).status, 1);
    const leafSym = path.join(repo, '.trust-gates', 'leaf.json');
    fs.symlinkSync(extFile, leafSym);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', '.trust-gates/leaf.json']).status, 1);
    const realSub = path.join(root, 'real-sub');
    writeJson(path.join(realSub, 'cg.json'), changeGatesConfig([{ id: 'CHG:s', command: 'true' }]));
    const symAnc = path.join(repo, '.trust-gates', 'sym-anc');
    fs.symlinkSync(realSub, symAnc);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', '.trust-gates/sym-anc/cg.json']).status, 1);

    // FIFO rejected without hanging
    if (process.platform !== 'win32') {
      const fifoPath = path.join(repo, '.trust-gates', 'cg.fifo');
      spawnSync('mkfifo', [fifoPath]);
      if (fs.existsSync(fifoPath)) {
        assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', '.trust-gates/cg.fifo']).status, 1);
      }
    }

    // Tracked, unignored, .git/, and linked-worktree gitdir rejected
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', 'tracked.json']).status, 1);
    writeJson(path.join(repo, 'unignored.json'), changeGatesConfig([{ id: 'CHG:u', command: 'true' }]));
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', 'unignored.json']).status, 1);
    const inGit = writeJson(path.join(repo, '.git', 'cg.json'), changeGatesConfig([{ id: 'CHG:g', command: 'true' }]));
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', inGit]).status, 1);

    const wtDir = path.join(root, 'linked-wt');
    git(repo, ['worktree', 'add', '-b', 'wt-cg', wtDir]);
    const wtGitDir = git(wtDir, ['rev-parse', '--absolute-git-dir']);
    const wtGitFile = writeJson(path.join(wtGitDir, 'cg.json'), changeGatesConfig([{ id: 'CHG:wt', command: 'true' }]));
    assert.equal(runCli(GATE_CHECK, ['--repo', wtDir, '--change-gates', wtGitFile]).status, 1);
    const wtReceiptPath = path.join(wtGitDir, 'receipt.json');
    const wtReceiptRes = runCli(RUN_GATES, ['--repo', wtDir, '--config', path.join(repo, 'trust-gates.json'), '--receipt', wtReceiptPath, '--allow-empty-gates', '--quiet']);
    assert.equal(wtReceiptRes.status, 1);
    assert.match(wtReceiptRes.json.config_error ?? wtReceiptRes.json.error, /Git metadata/);
    assert.equal(fs.existsSync(wtReceiptPath), false);

    // Invalid schemas rejected
    const badSchemas = [
      { version: 2, gates: [{ id: 'CHG:v', command: 'true' }] },
      { version: 1, gates: [] },
      { version: 1, receiptPath: null, gates: [{ id: 'CHG:k', command: 'true' }] },
      { version: 1, gates: [{ id: 'CHG:dup', command: 'true' }, { id: 'CHG:dup', command: 'true' }] },
      { version: 1, gates: [{ id: 'CHG:b', command: 'true', budgetMs: 0 }] },
      { version: 1, gates: [{ id: 'CHG:a', command: 'true', allowSkipped: 'yes' }] },
    ];
    for (const [idx, bad] of badSchemas.entries()) {
      const p = path.join(repo, '.trust-gates', `bad-${idx}.json`);
      writeJson(p, bad);
      assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', `.trust-gates/bad-${idx}.json`]).status, 1, `bad schema ${idx}`);
    }
    // Colliding with in-repo baseline trust-gates.json fails closed
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--change-gates', 'trust-gates.json']).status, 1);

    // Colliding with in-repo --receipt (or config receiptPath) fails closed without overwriting change-gates.json
    const inRepoCgRel = '.trust-gates/change-gates.json';
    const inRepoCgAbs = writeJson(path.join(repo, inRepoCgRel), changeGatesConfig([{ id: 'CHG:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 }]));
    const inRepoCgBefore = fs.readFileSync(inRepoCgAbs, 'utf8');
    const colCli = runCli(RUN_GATES, ['--repo', repo, '--change-gates', inRepoCgRel, '--receipt', inRepoCgRel, '--quiet']);
    assert.equal(colCli.status, 1);
    assert.match(colCli.json.error, /must not collide with receiptPath/);
    assert.equal(fs.readFileSync(inRepoCgAbs, 'utf8'), inRepoCgBefore);
    const repoCfgReceiptCol = initRepo(path.join(root, 'cfg-receipt-col'), {
      '.gitignore': '.trust-gates/\n',
      'trust-gates.json': JSON.stringify({ ...baseExternalConfig(), receiptPath: inRepoCgRel }, null, 2),
    });
    const colCfgCgAbs = writeJson(path.join(repoCfgReceiptCol, inRepoCgRel), changeGatesConfig([{ id: 'CHG:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 }]));
    const colCfgCgBefore = fs.readFileSync(colCfgCgAbs, 'utf8');
    const colCfgRes = runCli(RUN_GATES, ['--repo', repoCfgReceiptCol, '--change-gates', inRepoCgRel, '--quiet']);
    assert.equal(colCfgRes.status, 1);
    assert.match(colCfgRes.json.error, /must not collide with receiptPath/);
    assert.equal(fs.readFileSync(colCfgCgAbs, 'utf8'), colCfgCgBefore);
  });

  it('preserves baseline fail-closed, gate_weakening exit 2 precedence, and baseline-only budget tracking', () => {
    const root = makeTempDir();
    // Missing baseline trust-gates.json still fails closed even with valid --change-gates
    const noBase = initRepo(path.join(root, 'no-base-cg'), { '.gitignore': '.trust-gates/\n' });
    writeJson(path.join(noBase, '.trust-gates', 'change-gates.json'), changeGatesConfig([
      { id: 'CHG:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
    ]));
    const noBaseRes = runCli(RUN_GATES, ['--repo', noBase, '--change-gates', '.trust-gates/change-gates.json', '--quiet']);
    assert.equal(noBaseRes.status, 1);
    assert.match(noBaseRes.json.config_error, /No (?:\.trust-gates\/config\.json|trust-gates\.json) found/i);
    assert.equal(noBaseRes.json.change_gates[0].status, 'skipped');

    // Unapproved baseline gate_weakening exits 2 even when --change-gates is missing/invalid
    const weakRepo = initRepo(path.join(root, 'weak-cg'), {
      '.gitignore': '.trust-gates/\n',
      'trust-gates.json': JSON.stringify(baseExternalConfig(), null, 2),
      'tests/sample.test.mjs': 'assert(1 === 1);\nassert(2 === 2);\n',
    });
    fs.writeFileSync(path.join(weakRepo, 'tests/sample.test.mjs'), 'assert(1 === 1);\n', 'utf8');
    const weakCgRel = '.trust-gates/weak-cg.json';
    const weakCgAbs = writeJson(path.join(weakRepo, weakCgRel), changeGatesConfig([{ id: 'CHG:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 }]));
    const weakCgBefore = fs.readFileSync(weakCgAbs, 'utf8');
    const gcWeak = runCli(GATE_CHECK, ['--repo', weakRepo, '--change-gates', '.trust-gates/nonexistent.json']);
    assert.equal(gcWeak.status, 2);
    assert.equal(gcWeak.json.gate_weakening.detected, true);
    assert.ok(gcWeak.json.change_gates_error);
    const runWeak = runCli(RUN_GATES, ['--repo', weakRepo, '--change-gates', '.trust-gates/nonexistent.json', '--quiet']);
    assert.equal(runWeak.status, 2);
    assert.equal(runWeak.json.gate_weakening.detected, true);
    assert.ok(runWeak.json.change_gates_error);
    // Unapproved baseline weakening with colliding --receipt preserves exit 2 AND never overwrites change-gates.json
    const runWeakCol = runCli(RUN_GATES, ['--repo', weakRepo, '--change-gates', weakCgRel, '--receipt', weakCgRel, '--quiet']);
    assert.equal(runWeakCol.status, 2);
    assert.equal(runWeakCol.json.gate_weakening.detected, true);
    assert.match(runWeakCol.json.change_gates_error, /must not collide with receiptPath/);
    assert.equal(fs.readFileSync(weakCgAbs, 'utf8'), weakCgBefore);
    // Simultaneous invalid change-gates.json + colliding CLI --receipt preserves exit 2, reports both diagnostics, and leaves file untouched
    const badWeakCgRel = '.trust-gates/bad-weak-cg.json';
    const badWeakCgAbs = writeJson(path.join(weakRepo, badWeakCgRel), { version: 1, gates: [] });
    const badWeakCgBefore = fs.readFileSync(badWeakCgAbs, 'utf8');
    const runWeakBoth = runCli(RUN_GATES, ['--repo', weakRepo, '--change-gates', badWeakCgRel, '--receipt', badWeakCgRel, '--quiet']);
    assert.equal(runWeakBoth.status, 2);
    assert.equal(runWeakBoth.json.gate_weakening.detected, true);
    assert.match(runWeakBoth.json.change_gates_error, /non-empty array/);
    assert.match(runWeakBoth.json.change_gates_error, /must not collide with receiptPath/);
    assert.equal(fs.readFileSync(badWeakCgAbs, 'utf8'), badWeakCgBefore);

    // pre.error aborts from a different CWD and when resolveExternalContext throws must never overwrite change-gates.json
    const otherCwd = makeTempDir('tg-other-cwd-');
    const diffCwdBadBase = spawnSync(process.execPath, [
      RUN_GATES, '--repo', weakRepo, '--base', 'nonexistent-ref',
      '--change-gates', weakCgRel, '--receipt', weakCgRel, '--quiet',
    ], { cwd: otherCwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(diffCwdBadBase.status, 1);
    assert.match(JSON.parse(diffCwdBadBase.stdout).error, /must not collide with --change-gates/);
    assert.equal(fs.readFileSync(weakCgAbs, 'utf8'), weakCgBefore);

    const extErrWs = path.join(root, 'ext-pre-err-ws');
    const extErrCgAbs = writeJson(path.join(extErrWs, 'change-gates.json'), changeGatesConfig([
      { id: 'CHG:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
    ]));
    const extErrCgBefore = fs.readFileSync(extErrCgAbs, 'utf8');
    const extPreErr = runCli(RUN_GATES, [
      '--repo', weakRepo, '--workspace', extErrWs,
      '--base-config', path.join(extErrWs, 'missing-base.json'),
      '--change-gates', 'change-gates.json', '--receipt', extErrCgAbs, '--quiet',
    ]);
    assert.equal(extPreErr.status, 1);
    assert.match(extPreErr.json.error, /must not collide with --change-gates/);
    assert.equal(fs.readFileSync(extErrCgAbs, 'utf8'), extErrCgBefore);

    // Slow change gate sets within_budget: false on change_gates[] without polluting over_budget_gates / prune_recommended
    const slowRepo = initRepo(path.join(root, 'slow-cg'), {
      '.gitignore': '.trust-gates/\n',
      'trust-gates.json': JSON.stringify(baseExternalConfig(), null, 2),
    });
    const slowCg = '.trust-gates/change-gates.json';
    writeJson(path.join(slowRepo, slowCg), changeGatesConfig([
      { id: 'CHG:slow', command: 'node -e "const end = Date.now() + 25; while (Date.now() < end) {}"', budgetMs: 1 },
    ]));
    const slowRes = runCli(RUN_GATES, ['--repo', slowRepo, '--change-gates', slowCg, '--quiet']);
    assert.equal(slowRes.status, 0, slowRes.stderr);
    assert.equal(slowRes.json.change_gates[0].within_budget, false);
    assert.deepEqual(slowRes.json.over_budget_gates, []);
    assert.equal(slowRes.json.prune_recommended, false);
  });
});

describe('OFIDD-aligned .trust-gates/ v2 state root, inspect-setup, and legacy migration', () => {
  const V2_REF = 'a'.repeat(40);
  const V2_REF_NEXT = 'b'.repeat(40);
  const V2_GI = '# Managed by Trust Gates\n*.local.*\nruntime/\n';

  it('supports .trust-gates/config.json v2 lifecycle, .gitignore ratchet, and dual-config conflict rejection', () => {
    const root = makeTempDir('tg-v2-inrepo-');
    const repo = initRepo(path.join(root, 'repo'));

    // 1. Uninitialized repo
    const initInspect = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF]);
    assert.equal(initInspect.status, 0, initInspect.stderr);
    assert.equal(initInspect.json.state, 'uninitialized');
    assert.equal(initInspect.json.activeMode, 'in-repo');

    // 2. Bootstrap v2 .trust-gates/config.json + .trust-gates/.gitignore (zero copied scripts!)
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2,
      ref: V2_REF,
      receiptPath: '.trust-gates/runtime/receipt.json',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    fs.writeFileSync(path.join(repo, '.trust-gates/.gitignore'), V2_GI, 'utf8');
    git(repo, ['add', '.trust-gates/config.json', '.trust-gates/.gitignore']);
    git(repo, ['commit', '-m', 'chore: bootstrap trust-gates v2']);

    const upToDate = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF]);
    assert.equal(upToDate.status, 0, upToDate.stderr);
    assert.equal(upToDate.json.state, 'up-to-date');
    assert.equal(upToDate.json.intact, true);

    const outdated = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF_NEXT]);
    assert.equal(outdated.status, 0, outdated.stderr);
    assert.equal(outdated.json.state, 'outdated');
    assert.equal(outdated.json.recordedRef, V2_REF);

    const runOk = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(runOk.status, 0, runOk.stderr);
    assert.equal(runOk.json.overall_status, 'passed');
    assert.equal(fs.existsSync(path.join(repo, '.trust-gates/runtime/receipt.json')), true);
    assert.equal(git(repo, ['status', '--short']).trim(), '', 'runtime receipt must be gitignored');

    // 3. Weakening .trust-gates/.gitignore triggers gate_weakening (exit 2) and inspect-setup broken
    fs.writeFileSync(path.join(repo, '.trust-gates/.gitignore'), '*.local.*\n', 'utf8');
    const brokenGi = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF]);
    assert.equal(brokenGi.status, 1);
    assert.equal(brokenGi.json.state, 'broken');
    const weakGi = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(weakGi.status, 2);
    assert.equal(weakGi.json.gate_weakening.detected, true);
    fs.writeFileSync(path.join(repo, '.trust-gates/.gitignore'), V2_GI, 'utf8');

    // 4. Dual config conflict fails closed (both .trust-gates/config.json and legacy trust-gates.json)
    writeJson(path.join(repo, 'trust-gates.json'), { version: 1, receiptPath: null, gates: [] });
    const dualInspect = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF]);
    assert.equal(dualInspect.status, 1);
    assert.equal(dualInspect.json.state, 'broken');
    const dualCheck = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(dualCheck.status, 1);
    assert.match(dualCheck.json.error, /dual_config_conflict/);
    fs.rmSync(path.join(repo, 'trust-gates.json'));

    // 5. Moving ref ("main") fails closed in v2 config (and triggers gate_weakening exit 2 against committed baseline)
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2, ref: 'main', receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const movingRef = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(movingRef.status, 2);
    assert.equal(movingRef.json.gate_weakening.detected, true);
    assert.match(movingRef.json.config_error, /immutable revision/i);
  });

  it('classifies legacy layout and enforces cross-path monotonic ratchet during trust-gates.json -> .trust-gates/config.json migration', () => {
    const root = makeTempDir('tg-v2-migrate-');
    const repo = initRepo(path.join(root, 'legacy-repo'), {
      'trust-gates.json': JSON.stringify({
        version: 1,
        receiptPath: null,
        gates: [
          { id: 'L0:lint', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
          { id: 'L1:smoke', command: 'node -e "process.exit(0)"', budgetMs: 30000 },
        ],
      }, null, 2),
    });

    const legInspect = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF]);
    assert.equal(legInspect.status, 0);
    assert.equal(legInspect.json.state, 'legacy');
    assert.ok(legInspect.json.legacyArtifacts.includes('trust-gates.json'));

    // Migrate to .trust-gates/config.json while secretly dropping L1:smoke -> MUST exit 2!
    fs.rmSync(path.join(repo, 'trust-gates.json'));
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null,
      gates: [{ id: 'L0:lint', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    fs.writeFileSync(path.join(repo, '.trust-gates/.gitignore'), V2_GI, 'utf8');
    const sneakyMigrate = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(sneakyMigrate.status, 2);
    assert.equal(sneakyMigrate.json.gate_weakening.detected, true);
    assert.ok(sneakyMigrate.json.gate_weakening.violations.some(v => /removed gate "L1:smoke"/.test(v)));

    // Clean migration preserving all gates -> gate_change only (passes with --human-approved)
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null,
      gates: [
        { id: 'L0:lint', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
        { id: 'L1:smoke', command: 'node -e "process.exit(0)"', budgetMs: 30000 },
      ],
    });
    const cleanUnapproved = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(cleanUnapproved.status, 1);
    assert.equal(cleanUnapproved.json.gate_weakening.detected, false);
    assert.equal(cleanUnapproved.json.gate_change.detected, true);

    const cleanApproved = runCli(RUN_GATES, ['--repo', repo, '--human-approved', '--quiet']);
    assert.equal(cleanApproved.status, 0, cleanApproved.stderr);
    assert.equal(cleanApproved.json.overall_status, 'passed');
    assert.equal(cleanApproved.json.gate_weakening.detected, false);
  });

  it('supports symmetrical external v2 workspace (--external, TRUST_GATES_HOME, repoId, baseline.json, dormancy, and legacy baseline continuity)', () => {
    const root = makeTempDir('tg-v2-ext-');
    const repo = initRepo(path.join(root, 'target-repo'));
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example-org/demo-service.git']);
    const extHome = path.join(root, 'tg-home');
    const env = { TRUST_GATES_HOME: extHome, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' };

    // Discover external paths via inspect-setup --external
    const uninitExt = runCli(INSPECT_SETUP, ['--repo', repo, '--external', '--target-ref', V2_REF], { env });
    assert.equal(uninitExt.status, 0, uninitExt.stderr);
    assert.equal(uninitExt.json.state, 'uninitialized');
    assert.equal(uninitExt.json.external.repoId, 'github.com/example-org/demo-service');
    const extDir = uninitExt.json.external.externalDir;

    // Write valid external v2 config.json
    writeJson(path.join(extDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/demo-service',
      receiptPath: 'runtime/receipt.json',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const upExt = runCli(INSPECT_SETUP, ['--repo', repo, '--external', '--target-ref', V2_REF], { env });
    assert.equal(upExt.status, 0, upExt.stderr);
    assert.equal(upExt.json.state, 'up-to-date');
    assert.equal(upExt.json.intact, true);

    const runExt = runCli(RUN_GATES, ['--repo', repo, '--external', '--quiet'], { env });
    assert.equal(runExt.status, 0, runExt.stderr);
    assert.equal(runExt.json.overall_status, 'passed');
    assert.equal(fs.existsSync(path.join(extDir, 'baseline.json')), true, 'v2 external seeds baseline.json');
    assert.equal(git(repo, ['status', '--short']).trim(), '', 'target repo keeps 0 files');

    // repoId mismatch fails closed (and triggers gate_weakening exit 2 against locked baseline.json)
    writeJson(path.join(extDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/other-org/wrong-repo',
      receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const wrongRepoId = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env });
    assert.equal(wrongRepoId.status, 2);
    assert.equal(wrongRepoId.json.gate_weakening.detected, true);
    assert.match(wrongRepoId.json.config_error, /repoId_mismatch/);

    // Restore valid external config and verify dormancy when in-repo setup is added
    writeJson(path.join(extDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/demo-service',
      receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null, gates: [],
    });
    fs.writeFileSync(path.join(repo, '.trust-gates/.gitignore'), V2_GI, 'utf8');
    const dormant = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF], { env });
    assert.equal(dormant.status, 0, dormant.stderr);
    assert.equal(dormant.json.activeMode, 'in-repo');
    assert.equal(dormant.json.externalBindingDormant, true);

    // Renaming external trust-gates.json -> config.json cannot bypass locked trust-gates.baseline.json
    const migWs = path.join(root, 'mig-ext-ws');
    const migRepo = initRepo(path.join(root, 'mig-ext-repo'));
    git(migRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/mig-ext.git']);
    writeJson(path.join(migWs, 'trust-gates.json'), {
      version: 1, receiptPath: null,
      gates: [
        { id: 'L0:a', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
        { id: 'L1:b', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
      ],
    });
    assert.equal(runCli(RUN_GATES, ['--repo', migRepo, '--workspace', migWs, '--quiet']).status, 0);
    assert.equal(fs.existsSync(path.join(migWs, 'trust-gates.baseline.json')), true);
    fs.rmSync(path.join(migWs, 'trust-gates.json'));
    writeJson(path.join(migWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/mig-ext', receiptPath: null,
      gates: [{ id: 'L0:a', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const bypassAttempt = runCli(GATE_CHECK, ['--repo', migRepo, '--workspace', migWs]);
    assert.equal(bypassAttempt.status, 2);
    assert.equal(bypassAttempt.json.gate_weakening.detected, true);
  });

  it('validates root rules.md / rulesFile, untracked/ignored/symlink/escape rules, and receipt/change-gates collisions in both modes', () => {
    const root = makeTempDir('tg-v2-rules-');
    const repo = initRepo(path.join(root, 'rules-repo'), {
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: '.trust-gates/runtime/receipt.json',
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/rules.md': '# Rules\n\n- Use built CLI.\n',
      'docs/custom-rules.md': '# Custom Rules\n\n- Explicit rulesFile target.\n',
    });

    // 1. Tracked rules.md passes cleanly (root-only validation, no rules_linked_files key)
    const okRun = runCli(RUN_GATES, ['--repo', repo, '--quiet']);
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.equal(okRun.json.rules_file, '.trust-gates/rules.md');
    assert.equal('rules_linked_files' in okRun.json, false);

    // 2. Explicit rulesFile disables default auto-discovery; missing explicit rulesFile fails closed
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: '.trust-gates/runtime/receipt.json',
      rulesFile: 'docs/missing-rules.md',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const missingRules = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(missingRules.status, 1);
    assert.match(missingRules.json.rules_error, /does not exist/);

    // 3. Escaping rulesFile outside repo fails closed (corrupting committed config also triggers gate_weakening exit 2)
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: '.trust-gates/runtime/receipt.json',
      rulesFile: '../outside.md',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const escapeRules = runCli(GATE_CHECK, ['--repo', repo]);
    assert.equal(escapeRules.status, 2);
    assert.match(escapeRules.json.config_error ?? escapeRules.json.rules_error, /rulesFile/i);

    // Valid explicit rulesFile succeeds
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: '.trust-gates/runtime/receipt.json',
      rulesFile: 'docs/custom-rules.md',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const explicitRun = runCli(RUN_GATES, ['--repo', repo, '--human-approved', '--quiet']);
    assert.equal(explicitRun.status, 0, explicitRun.stderr);
    assert.equal(explicitRun.json.rules_file, 'docs/custom-rules.md');

    // 4. Untracked / gitignored rules.md fails closed
    const igRepo = initRepo(path.join(root, 'ignored-rules-repo'), {
      '.gitignore': '.trust-gates/\n',
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
    });
    fs.writeFileSync(path.join(igRepo, '.trust-gates/rules.md'), '# Untracked\n', 'utf8');
    const igCheck = runCli(GATE_CHECK, ['--repo', igRepo]);
    assert.equal(igCheck.status, 1);
    assert.match(igCheck.json.rules_error, /untracked|gitignore/i);

    // 5. External mode: rulesFile collision with receiptPath MUST fail closed and NEVER truncate rulesFile!
    const extTarget = initRepo(path.join(root, 'ext-target'), {
      '.trust-gates/rules.md': '# Target rules MUST NOT be loaded in external mode\n',
    });
    git(extTarget, ['remote', 'add', 'origin', 'https://github.com/example-org/ext-rules.git']);
    const extWs = path.join(root, 'ext-rules-ws');
    writeJson(path.join(extWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/ext-rules',
      rulesFile: 'conventions.md',
      receiptPath: 'conventions.md',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const convPath = path.join(extWs, 'conventions.md');
    const convOrig = '# External Conventions\n\nDo not truncate me!\n';
    fs.writeFileSync(convPath, convOrig, 'utf8');

    const colRun = runCli(RUN_GATES, ['--repo', extTarget, '--workspace', extWs, '--quiet']);
    assert.equal(colRun.status, 1);
    assert.match(colRun.json.rules_error, /rules_collision/i);
    assert.equal(fs.readFileSync(convPath, 'utf8'), convOrig, 'rulesFile must NEVER be truncated by receiptPath');

    // Fix receiptPath -> external run succeeds AND ignores target/.trust-gates/rules.md
    writeJson(path.join(extWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/ext-rules',
      rulesFile: 'conventions.md',
      receiptPath: 'runtime/receipt.json',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const extOk = runCli(RUN_GATES, ['--repo', extTarget, '--workspace', extWs, '--quiet']);
    assert.equal(extOk.status, 0, extOk.stderr);
    assert.equal(extOk.json.rules_file, 'conventions.md');
    assert.equal('rules_linked_files' in extOk.json, false);
  });

  it('closes Round 1 white-box audit regressions (ratchet bypass, --no-index, receipt collisions, blocked state, v2 strictness, links, and worktree runtime)', () => {
    const root = makeTempDir('tg-v2-audit-');

    // 1. In-repo explicit --config cannot bypass committed .trust-gates/config.json or cross-path trust-gates.json ratchet
    const ratchetRepo = initRepo(path.join(root, 'ratchet-bypass'), {
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:lint', command: 'node -e "process.exit(1)"', budgetMs: 5000 }],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
    });
    const extEmptyCfg = writeJson(path.join(root, 'empty-bypass.json'), {
      version: 2, ref: V2_REF, receiptPath: null, gates: [],
    });
    const bypassRun = runCli(RUN_GATES, ['--repo', ratchetRepo, '--config', extEmptyCfg, '--quiet']);
    assert.equal(bypassRun.status, 2);
    assert.equal(bypassRun.json.gate_weakening.detected, true);
    assert.ok(bypassRun.json.gate_weakening.violations.some(v => /removed gate "L0:lint"/.test(v)));

    const crossRepo = initRepo(path.join(root, 'cross-explicit'), {
      'trust-gates.json': JSON.stringify({
        version: 1, receiptPath: null,
        gates: [
          { id: 'L0:a', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
          { id: 'L1:b', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
        ],
      }, null, 2),
    });
    fs.rmSync(path.join(crossRepo, 'trust-gates.json'));
    writeJson(path.join(crossRepo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null,
      gates: [{ id: 'L0:a', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    fs.writeFileSync(path.join(crossRepo, '.trust-gates/.gitignore'), V2_GI, 'utf8');
    const crossExplicit = runCli(GATE_CHECK, ['--repo', crossRepo, '--config', '.trust-gates/config.json']);
    assert.equal(crossExplicit.status, 2);
    assert.equal(crossExplicit.json.gate_weakening.detected, true);
    assert.ok(crossExplicit.json.gate_weakening.violations.some(v => /removed gate "L1:b"/.test(v)));

    // 2. Force-tracked .trust-gates/ files matched by root .gitignore MUST be caught (--no-index)
    const forceRepo = initRepo(path.join(root, 'force-tracked'), {
      '.gitignore': '.trust-gates/\n',
    });
    writeJson(path.join(forceRepo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    fs.writeFileSync(path.join(forceRepo, '.trust-gates/.gitignore'), V2_GI, 'utf8');
    fs.writeFileSync(path.join(forceRepo, '.trust-gates/rules.md'), '# Force tracked\n', 'utf8');
    git(forceRepo, ['add', '-f', '.trust-gates/config.json', '.trust-gates/.gitignore', '.trust-gates/rules.md']);
    git(forceRepo, ['commit', '-m', 'force track ignored trust-gates']);
    const forceInspect = runCli(INSPECT_SETUP, ['--repo', forceRepo, '--target-ref', V2_REF]);
    assert.equal(forceInspect.status, 1);
    assert.equal(forceInspect.json.state, 'broken');
    assert.equal(forceInspect.json.gitignore.ignoresTrackedFiles, true);
    const forceCheck = runCli(GATE_CHECK, ['--repo', forceRepo]);
    assert.equal(forceCheck.status, 1);
    assert.match(forceCheck.json.rules_error, /gitignore/i);

    // 3. v2 config requires gates array AND v2 filenames reject version: 1
    const v2StrictRepo = initRepo(path.join(root, 'v2-strict'), {
      '.trust-gates/config.json': JSON.stringify({ version: 2, ref: V2_REF }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
    });
    assert.equal(runCli(INSPECT_SETUP, ['--repo', v2StrictRepo, '--target-ref', V2_REF]).json.state, 'broken');
    assert.equal(runCli(GATE_CHECK, ['--repo', v2StrictRepo]).status, 1);

    const extStrictWs = path.join(root, 'ext-strict-ws');
    const extStrictRepo = initRepo(path.join(root, 'ext-strict-repo'));
    git(extStrictRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/strict-ext.git']);
    writeJson(path.join(extStrictWs, 'config.json'), {
      version: 1, gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    assert.equal(runCli(INSPECT_SETUP, ['--repo', extStrictRepo, '--workspace', extStrictWs, '--target-ref', V2_REF], {
      env: { TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' },
    }).json.state, 'broken');
    assert.equal(runCli(GATE_CHECK, ['--repo', extStrictRepo, '--workspace', extStrictWs]).status, 1);
    writeJson(path.join(extStrictWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/strict-ext',
    });
    assert.equal(runCli(INSPECT_SETUP, ['--repo', extStrictRepo, '--workspace', extStrictWs, '--target-ref', V2_REF], {
      env: { TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' },
    }).json.state, 'broken');
    assert.equal(runCli(GATE_CHECK, ['--repo', extStrictRepo, '--workspace', extStrictWs]).status, 1);

    // 4. CLI --receipt override supersedes project receiptPath="rules.md" collision cleanly
    const cliOvWs = path.join(root, 'cli-override-ws');
    const cliOvRepo = initRepo(path.join(root, 'cli-override-repo'));
    git(cliOvRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/cli-ov.git']);
    writeJson(path.join(cliOvWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/cli-ov',
      receiptPath: 'rules.md',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const ovRulesOrig = '# Keep Rules\n';
    fs.writeFileSync(path.join(cliOvWs, 'rules.md'), ovRulesOrig, 'utf8');
    const ovRun = runCli(RUN_GATES, ['--repo', cliOvRepo, '--workspace', cliOvWs, '--receipt', 'runtime/report.json', '--quiet']);
    assert.equal(ovRun.status, 0, ovRun.stderr);
    assert.equal(ovRun.json.overall_status, 'passed');
    assert.equal(ovRun.json.rules_error, undefined);
    assert.equal(fs.readFileSync(path.join(cliOvWs, 'rules.md'), 'utf8'), ovRulesOrig);
    assert.equal(fs.existsSync(path.join(cliOvWs, 'runtime/report.json')), true);

    // 5. Receipt collision / truncation guards across pre.error, partial rules walk, cfgForRatchet, and post change-gates mutation
    const baselineBefore = fs.readFileSync(path.join(cliOvWs, 'baseline.json'), 'utf8');
    // Trigger pre.error via missing --base-config while pointing --receipt at baseline.json and rules.md
    const preErrBaseCol = runCli(RUN_GATES, [
      '--repo', cliOvRepo, '--workspace', cliOvWs,
      '--base-config', path.join(cliOvWs, 'missing-base.json'),
      '--receipt', path.join(cliOvWs, 'baseline.json'), '--quiet',
    ]);
    assert.equal(preErrBaseCol.status, 1);
    assert.equal(fs.readFileSync(path.join(cliOvWs, 'baseline.json'), 'utf8'), baselineBefore);
    const preErrRulesCol = runCli(RUN_GATES, [
      '--repo', cliOvRepo, '--workspace', cliOvWs,
      '--base-config', path.join(cliOvWs, 'missing-base.json'),
      '--receipt', path.join(cliOvWs, 'rules.md'), '--quiet',
    ]);
    assert.equal(preErrRulesCol.status, 1);
    assert.equal(fs.readFileSync(path.join(cliOvWs, 'rules.md'), 'utf8'), ovRulesOrig);

    // Invalid external rulesFile inside runtime/ must NEVER truncate receipt or accept ephemeral path
    const ephemRulesWs = path.join(root, 'ephem-rules-ws');
    writeJson(path.join(ephemRulesWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/cli-ov',
      rulesFile: 'runtime/rules.md',
      receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    fs.mkdirSync(path.join(ephemRulesWs, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(ephemRulesWs, 'runtime/rules.md'), '# Ephemeral rules\n', 'utf8');
    const ephemRulesRes = runCli(RUN_GATES, ['--repo', cliOvRepo, '--workspace', ephemRulesWs, '--quiet']);
    assert.equal(ephemRulesRes.status, 1);
    assert.match(ephemRulesRes.json.rules_error, /ephemeral runtime\/ or worktrees\//);

    // Untracked in-repo rules.md + --receipt .trust-gates/rules.md must NEVER truncate rules.md
    const untrackedRulesRepo = initRepo(path.join(root, 'untracked-rules-trunc'), {
      '.gitignore': '.trust-gates/\n',
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
    });
    const untrackedOrig = '# Untracked rules must survive\n';
    fs.writeFileSync(path.join(untrackedRulesRepo, '.trust-gates/rules.md'), untrackedOrig, 'utf8');
    const untRes = runCli(RUN_GATES, ['--repo', untrackedRulesRepo, '--receipt', '.trust-gates/rules.md', '--quiet']);
    assert.equal(untRes.status, 1);
    assert.equal(fs.readFileSync(path.join(untrackedRulesRepo, '.trust-gates/rules.md'), 'utf8'), untrackedOrig);

    // Gate replacing rules.md with a symlink during run must be caught in post evaluation without writing receipt
    const mutWs = path.join(root, 'mut-rules-ws');
    const mutCg = writeJson(path.join(mutWs, 'cg.json'), {
      version: 1, gates: [{ id: 'CHG:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const mutRules = path.join(mutWs, 'rules.md');
    fs.writeFileSync(mutRules, '# Clean before run\n', 'utf8');
    writeJson(path.join(mutWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/cli-ov',
      receiptPath: 'runtime/receipt.json',
      gates: [{
        id: 'L0:mutate',
        command: `node -e 'const fs=require("node:fs");fs.rmSync(${JSON.stringify(mutRules)});fs.symlinkSync(${JSON.stringify(mutCg)},${JSON.stringify(mutRules)})'`,
        budgetMs: 5000,
      }],
    });
    const mutRes = runCli(RUN_GATES, ['--repo', cliOvRepo, '--workspace', mutWs, '--change-gates', 'cg.json', '--quiet']);
    assert.equal(mutRes.status, 1);
    assert.match(mutRes.json.rules_error, /rules_collision|symbolic link/i);
    assert.equal(fs.existsSync(path.join(mutWs, 'runtime/receipt.json')), false);

    // 6. state: "blocked" on mode 0000 external dir & unreadable external config.json
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const blkHome = path.join(root, 'blocked-home');
      const blkRepo = initRepo(path.join(root, 'blocked-repo'));
      git(blkRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/blocked-ext.git']);
      const blkEnv = { TRUST_GATES_HOME: blkHome, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' };
      const blkExtDir = runCli(INSPECT_SETUP, ['--repo', blkRepo, '--external', '--target-ref', V2_REF], { env: blkEnv }).json.external.externalDir;
      fs.mkdirSync(blkExtDir, { recursive: true });
      fs.chmodSync(blkExtDir, 0o000);
      try {
        const blkExtRes = runCli(INSPECT_SETUP, ['--repo', blkRepo, '--external', '--target-ref', V2_REF], { env: blkEnv });
        assert.equal(blkExtRes.status, 1);
        assert.equal(blkExtRes.json.state, 'blocked');
        const blkAutoRes = runCli(INSPECT_SETUP, ['--repo', blkRepo, '--target-ref', V2_REF], { env: blkEnv });
        assert.equal(blkAutoRes.status, 1);
        assert.equal(blkAutoRes.json.state, 'blocked');
      } finally {
        fs.chmodSync(blkExtDir, 0o755);
      }
      const blkCfgPath = writeJson(path.join(blkExtDir, 'config.json'), {
        version: 2, ref: V2_REF, repoId: 'github.com/example-org/blocked-ext', receiptPath: null, gates: [],
      });
      fs.chmodSync(blkCfgPath, 0o000);
      try {
        const blkCfgRes = runCli(INSPECT_SETUP, ['--repo', blkRepo, '--external', '--target-ref', V2_REF], { env: blkEnv });
        assert.equal(blkCfgRes.status, 1);
        assert.equal(blkCfgRes.json.state, 'blocked');
      } finally {
        fs.chmodSync(blkCfgPath, 0o644);
      }
    }

    // 7. Leftover empty .trust-gates/runtime/ must NOT keep valid external binding dormant
    const dormHome = path.join(root, 'dorm-home');
    const dormRepo = initRepo(path.join(root, 'dorm-repo'));
    git(dormRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/dorm-ext.git']);
    const dormEnv = { TRUST_GATES_HOME: dormHome, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' };
    const dormExtDir = runCli(INSPECT_SETUP, ['--repo', dormRepo, '--external', '--target-ref', V2_REF], { env: dormEnv }).json.external.externalDir;
    writeJson(path.join(dormExtDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/dorm-ext', receiptPath: null, gates: [],
    });
    fs.mkdirSync(path.join(dormRepo, '.trust-gates/runtime'), { recursive: true });
    const dormRes = runCli(INSPECT_SETUP, ['--repo', dormRepo, '--target-ref', V2_REF], { env: dormEnv });
    assert.equal(dormRes.status, 0, dormRes.stderr);
    assert.equal(dormRes.json.activeMode, 'external');
    assert.equal(dormRes.json.state, 'up-to-date');
    assert.equal(dormRes.json.externalBindingDormant, false);

    // 8. Malformed external baseline.json, orphan baseline.json, and standalone legacy trust-gates.baseline.json
    fs.writeFileSync(path.join(dormExtDir, 'baseline.json'), '{bad json', 'utf8');
    const badBaseInspect = runCli(INSPECT_SETUP, ['--repo', dormRepo, '--external', '--target-ref', V2_REF], { env: dormEnv });
    assert.equal(badBaseInspect.status, 1);
    assert.equal(badBaseInspect.json.state, 'broken');
    fs.rmSync(path.join(dormExtDir, 'config.json'));
    const orphanV2Inspect = runCli(INSPECT_SETUP, ['--repo', dormRepo, '--external', '--target-ref', V2_REF], { env: dormEnv });
    assert.equal(orphanV2Inspect.status, 1);
    assert.equal(orphanV2Inspect.json.state, 'broken');
    fs.rmSync(path.join(dormExtDir, 'baseline.json'));
    writeJson(path.join(dormExtDir, 'trust-gates.baseline.json'), { version: 1, gates: [] });
    const orphanLegInspect = runCli(INSPECT_SETUP, ['--repo', dormRepo, '--external', '--target-ref', V2_REF], { env: dormEnv });
    assert.equal(orphanLegInspect.status, 0, orphanLegInspect.stderr);
    assert.equal(orphanLegInspect.json.state, 'legacy');
    assert.ok(orphanLegInspect.json.legacyArtifacts.includes('trust-gates.baseline.json'));

    // 9. Root rulesFile symlink rejection & branch-mode non-regular rulesFile rejection
    const symRulesWs = path.join(root, 'sym-rules-ws');
    writeJson(path.join(symRulesWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/cli-ov',
      receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    fs.writeFileSync(path.join(symRulesWs, 'real-rules.md'), '# Real Rules\n', 'utf8');
    fs.symlinkSync(path.join(symRulesWs, 'real-rules.md'), path.join(symRulesWs, 'rules.md'));
    const symRulesRes = runCli(GATE_CHECK, ['--repo', cliOvRepo, '--workspace', symRulesWs]);
    assert.equal(symRulesRes.status, 1);
    assert.match(symRulesRes.json.rules_error, /symbolic link/i);

    const dirRulesRepo = initRepo(path.join(root, 'dir-rules-branch'), {
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null, rulesFile: 'docs/rules.md',
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
      'docs/rules.md/nested.txt': 'directory masquerading as rules.md\n',
    });
    const baseSha = git(dirRulesRepo, ['rev-parse', 'HEAD']);
    const dirBranchCheck = runCli(GATE_CHECK, ['--repo', dirRulesRepo, '--branch', '--base', baseSha]);
    assert.equal(dirBranchCheck.status, 1);
    assert.match(dirBranchCheck.json.rules_error, /regular file/i);

    // 11. Ancestor symlink evasion on .trust-gates/ & replacing protected test file with directory -> exit 2
    const symDirRepo = initRepo(path.join(root, 'sym-dir-evasion'), {
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
      'tests/unit.test.mjs': 'assert(true);\n',
    });
    const fakeTg = path.join(root, 'fake-tg');
    writeJson(path.join(fakeTg, 'config.json'), {
      version: 2, ref: V2_REF, receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    fs.writeFileSync(path.join(fakeTg, '.gitignore'), V2_GI, 'utf8');
    fs.rmSync(path.join(symDirRepo, '.trust-gates'), { recursive: true, force: true });
    fs.symlinkSync(fakeTg, path.join(symDirRepo, '.trust-gates'));
    const symDirCheck = runCli(GATE_CHECK, ['--repo', symDirRepo]);
    assert.equal(symDirCheck.status, 2);
    assert.equal(symDirCheck.json.gate_weakening.detected, true);

    // Restore .trust-gates and replace protected test file with a directory -> MUST exit 2 (not EISDIR exit 1)
    fs.unlinkSync(path.join(symDirRepo, '.trust-gates'));
    git(symDirRepo, ['checkout', '--', '.trust-gates']);
    fs.rmSync(path.join(symDirRepo, 'tests/unit.test.mjs'));
    fs.mkdirSync(path.join(symDirRepo, 'tests/unit.test.mjs'));
    const dirTestCheck = runCli(GATE_CHECK, ['--repo', symDirRepo]);
    assert.equal(dirTestCheck.status, 2);
    assert.equal(dirTestCheck.json.gate_weakening.detected, true);

    // 12. Variant .gitignore negations, receiptPath whitespace/newline parity, linked-worktree runtime receipt isolation, CLI validation
    fs.rmSync(path.join(symDirRepo, 'tests/unit.test.mjs'), { recursive: true });
    git(symDirRepo, ['checkout', '--', 'tests/unit.test.mjs']);
    for (const neg of ['!runtime', '!/runtime/', '!config.local.json', '!*.local.json']) {
      fs.writeFileSync(path.join(symDirRepo, '.trust-gates/.gitignore'), `${V2_GI}${neg}\n`, 'utf8');
      assert.equal(runCli(INSPECT_SETUP, ['--repo', symDirRepo, '--target-ref', V2_REF]).json.state, 'broken');
      const negGc = runCli(GATE_CHECK, ['--repo', symDirRepo]);
      assert.equal(negGc.status, 2);
      assert.equal(negGc.json.gate_weakening.detected, true);
    }
    git(symDirRepo, ['checkout', '--', '.trust-gates/.gitignore']);

    // receiptPath with surrounding spaces or newline rejected by runtime (AJV parity)
    assert.equal(runCli(RUN_GATES, ['--repo', symDirRepo, '--receipt', ' report.json ', '--quiet']).status, 1);
    assert.equal(runCli(RUN_GATES, ['--repo', symDirRepo, '--receipt', 'report\n.json', '--quiet']).status, 1);

    // Linked worktree external mode routes runtime/receipt.json into worktrees/<worktreeKey>/runtime/receipt.json
    const wtMain = initRepo(path.join(root, 'wt-rt-main'));
    git(wtMain, ['remote', 'add', 'origin', 'https://github.com/example-org/wt-rt.git']);
    const wtLinked = path.join(root, 'wt-rt-linked');
    git(wtMain, ['worktree', 'add', '-b', 'wt-branch', wtLinked]);
    const wtHome = path.join(root, 'wt-rt-home');
    const wtEnv = { TRUST_GATES_HOME: wtHome, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' };
    const wtInspect = runCli(INSPECT_SETUP, ['--repo', wtLinked, '--external', '--target-ref', V2_REF], { env: wtEnv });
    const wtExtDir = wtInspect.json.external.externalDir;
    const wtRuntimeDir = wtInspect.json.external.runtimeDir;
    assert.match(wtRuntimeDir, /worktrees[/\\][^/\\]+[/\\]runtime$/);
    writeJson(path.join(wtExtDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/wt-rt',
      receiptPath: 'runtime/receipt.json',
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const wtRun = runCli(RUN_GATES, ['--repo', wtLinked, '--external', '--quiet'], { env: wtEnv });
    assert.equal(wtRun.status, 0, wtRun.stderr);
    assert.equal(fs.existsSync(path.join(wtRuntimeDir, 'receipt.json')), true, 'linked worktree receipt must land in worktree runtimeDir');
    assert.equal(fs.existsSync(path.join(wtExtDir, 'runtime/receipt.json')), false, 'linked worktree receipt must not pollute shared workspace runtime');

    // CLI validation rejects empty --workspace and moving --target-ref up front even on uninitialized repos
    const freshUninit = initRepo(path.join(root, 'fresh-uninit'));
    assert.equal(runCli(INSPECT_SETUP, ['--repo', freshUninit, '--workspace', '']).status, 1);
    assert.equal(runCli(INSPECT_SETUP, ['--repo', freshUninit, '--target-ref', 'main']).status, 1);

    // unsupportedKeysOnly + custom rulesFile + unapproved gate_weakening + colliding --receipt must exit 2 AND never truncate rulesFile
    const cfgForRatchetRepo = initRepo(path.join(root, 'cfg-ratchet-rules'), {
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null, rulesFile: 'docs/custom-rules.md',
        gates: [
          { id: 'L0:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
          { id: 'L1:drop', command: 'node -e "process.exit(0)"', budgetMs: 5000 },
        ],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
      'docs/custom-rules.md': '# Custom Rules\nMust survive weakening + extra key.\n',
    });
    const customRulesOrig = fs.readFileSync(path.join(cfgForRatchetRepo, 'docs/custom-rules.md'), 'utf8');
    writeJson(path.join(cfgForRatchetRepo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null, rulesFile: 'docs/custom-rules.md', extraUnsupportedKey: true,
      gates: [{ id: 'L0:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const ratchCol = runCli(RUN_GATES, ['--repo', cfgForRatchetRepo, '--receipt', 'docs/custom-rules.md', '--quiet']);
    assert.equal(ratchCol.status, 2);
    assert.equal(ratchCol.json.gate_weakening.detected, true);
    assert.match(ratchCol.json.rules_error, /rules_collision/i);
    assert.equal(fs.readFileSync(path.join(cfgForRatchetRepo, 'docs/custom-rules.md'), 'utf8'), customRulesOrig);

    // Canonical repoId parity between normalizeRepoId and trust-gates.external.schema.json
    assert.equal(normalizeRepoId('git.company:2222/team'), null);
    assert.equal(normalizeRepoId('github.com/onlyone'), null);
    assert.equal(normalizeRepoId('git.company:2222/team/repo'), 'git.company:2222/team/repo');
    assert.equal(normalizeRepoId('a:80/org/repo'), null);
    assert.equal(normalizeRepoId('C:\\repos\\app'), null);
  });

  it('closes Round 2 adversarial audit regressions (receipt/hardlink safety, ..filename, multiline MD, ref/NUL/ignore/postflight/ratchet)', () => {
    const root = makeTempDir('tg-v2-audit-r2-');
    const repo = initRepo(path.join(root, 'target-r2'));
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example-org/r2-demo.git']);

    // 1. Invalid config (gates: null) + custom rulesFile + colliding --receipt never truncates rulesFile
    const ws1 = path.join(root, 'ws-invalid-cfg');
    writeJson(path.join(ws1, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r2-demo',
      rulesFile: 'author.md', gates: null,
    });
    const authorPath = path.join(ws1, 'author.md');
    fs.writeFileSync(authorPath, '# Keep author policy\n', 'utf8');
    const invCfgRun = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws1, '--receipt', 'author.md', '--quiet']);
    assert.equal(invCfgRun.status, 1);
    assert.equal(fs.readFileSync(authorPath, 'utf8'), '# Keep author policy\n');

    // 2. Fatal pre.error (--repo /missing) never truncates --config or external files
    const outCfg = writeJson(path.join(root, 'outside-cfg.json'), { version: 2, ref: V2_REF, gates: [] });
    const outCfgOrig = fs.readFileSync(outCfg, 'utf8');
    const missingRepoRun = runCli(RUN_GATES, ['--repo', path.join(root, 'does-not-exist'), '--config', outCfg, '--receipt', outCfg, '--quiet']);
    assert.equal(missingRepoRun.status, 1);
    assert.equal(fs.readFileSync(outCfg, 'utf8'), outCfgOrig);

    // 3. Global override, inactive canonical config, and absent default rules.md are protected from receipt overwrite
    const ws3 = path.join(root, 'ws-protected');
    const xdgDir = path.join(root, 'xdg-r2');
    const globalCfgPath = writeJson(path.join(xdgDir, 'trust-gates', 'config.json'), { version: 2, receiptPath: null });
    const globalOrig = fs.readFileSync(globalCfgPath, 'utf8');
    writeJson(path.join(ws3, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r2-demo', receiptPath: null, gates: [],
    });
    const canonOrig = fs.readFileSync(path.join(ws3, 'config.json'), 'utf8');
    writeJson(path.join(ws3, 'alternate.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r2-demo', receiptPath: null, gates: [],
    });
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', ws3, '--receipt', globalCfgPath, '--quiet'], { env: { XDG_CONFIG_HOME: xdgDir } }).status, 1);
    assert.equal(fs.readFileSync(globalCfgPath, 'utf8'), globalOrig);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', ws3, '--config', 'alternate.json', '--receipt', 'config.json', '--quiet']).status, 1);
    assert.equal(fs.readFileSync(path.join(ws3, 'config.json'), 'utf8'), canonOrig);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', ws3, '--receipt', 'rules.md', '--quiet']).status, 1);
    assert.equal(fs.existsSync(path.join(ws3, 'rules.md')), false);

    // 4. Hard-link alias to rules.md (nlink=2) is refused before truncation
    const hlRules = path.join(ws3, 'rules.md');
    const hlAlias = path.join(ws3, 'runtime', 'hardlink-receipt.json');
    fs.writeFileSync(hlRules, '# Hardlink protected\n', 'utf8');
    fs.mkdirSync(path.dirname(hlAlias), { recursive: true });
    fs.linkSync(hlRules, hlAlias);
    const hlRun = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws3, '--receipt', 'runtime/hardlink-receipt.json', '--quiet']);
    assert.equal(hlRun.status, 1);
    assert.match(hlRun.json.error, /hard-linked/i);
    assert.equal(fs.readFileSync(hlRules, 'utf8'), '# Hardlink protected\n');
    fs.unlinkSync(hlAlias);
    fs.unlinkSync(hlRules);

    // 5. Dot-prefixed ..receipt.json and ..change.json inside repo are NOT treated as outside repo
    const dotRepo = initRepo(path.join(root, 'dot-prefix-repo'), {
      '.trust-gates/config.json': JSON.stringify({ version: 2, ref: V2_REF, receiptPath: null, gates: [] }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
      '..receipt.json': '{"keep":true}\n',
      '..change.json': JSON.stringify({ version: 1, gates: [{ id: 'CHG:1', command: 'node -e "process.exit(0)"' }] }),
    });
    const dotReceiptRes = runCli(RUN_GATES, ['--repo', dotRepo, '--receipt', '..receipt.json', '--quiet']);
    assert.equal(dotReceiptRes.status, 1);
    assert.match(dotReceiptRes.json.config_error ?? dotReceiptRes.json.error, /Git-tracked path/i);
    assert.equal(fs.readFileSync(path.join(dotRepo, '..receipt.json'), 'utf8'), '{"keep":true}\n');
    const dotCgRes = runCli(GATE_CHECK, ['--repo', dotRepo, '--change-gates', '..change.json']);
    assert.equal(dotCgRes.status, 1);
    assert.match(dotCgRes.json.change_gates_error, /Git-tracked path/i);

    // 6. Invalid UTF-8 in rules.md fails closed cleanly
    const badUtfRulesWs = path.join(root, 'bad-utf-rules-ws');
    writeJson(path.join(badUtfRulesWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r2-demo', receiptPath: null, gates: [],
    });
    fs.writeFileSync(path.join(badUtfRulesWs, 'rules.md'), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
    const badUtfRulesRes = runCli(GATE_CHECK, ['--repo', repo, '--workspace', badUtfRulesWs]);
    assert.equal(badUtfRulesRes.status, 1);
    assert.match(badUtfRulesRes.json.rules_error, /valid UTF-8/);

    // 7. Historical v1 baseline with legacy whitespace receiptPath still enforces gate ratchet
    const histRepo = initRepo(path.join(root, 'hist-ws-receipt'), {
      'trust-gates.json': JSON.stringify({
        version: 1, receiptPath: ' old.json ',
        gates: [{ id: 'L0:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
    });
    const emptyAlt = writeJson(path.join(root, 'empty-alt.json'), { version: 2, ref: V2_REF, receiptPath: null, gates: [] });
    const histRun = runCli(GATE_CHECK, ['--repo', histRepo, '--config', emptyAlt]);
    assert.equal(histRun.status, 2);
    assert.equal(histRun.json.gate_weakening.detected, true);

    // 8. Absolute --config enforces v2 expectedVersion, cannot bypass dual_config_conflict, and cannot hide canonical weakening
    const absRepo = initRepo(path.join(root, 'abs-cfg-repo'), {
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:canon', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
    });
    // Weakening canonical config while supplying strong external copy still triggers gate_weakening (exit 2)
    const strongCopy = writeJson(path.join(root, 'strong-copy.json'), {
      version: 2, ref: V2_REF, receiptPath: null,
      gates: [{ id: 'L0:canon', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    writeJson(path.join(absRepo, '.trust-gates/config.json'), { version: 2, ref: V2_REF, receiptPath: null, gates: [] });
    const shadowCheck = runCli(GATE_CHECK, ['--repo', absRepo, '--config', strongCopy]);
    assert.equal(shadowCheck.status, 2);
    assert.equal(shadowCheck.json.gate_weakening.detected, true);

    // Dual config conflict cannot be bypassed via explicit --config
    git(absRepo, ['checkout', '--', '.trust-gates/config.json']);
    writeJson(path.join(absRepo, 'trust-gates.json'), { version: 1, receiptPath: null, gates: [] });
    assert.equal(runCli(GATE_CHECK, ['--repo', absRepo, '--config', '.trust-gates/config.json']).status, 1);
    fs.rmSync(path.join(absRepo, 'trust-gates.json'));

    // Absolute path to v1 payload inside .trust-gates/config.json fails version check
    writeJson(path.join(absRepo, '.trust-gates/config.json'), { version: 1, receiptPath: null, gates: [] });
    const absV1 = runCli(GATE_CHECK, ['--repo', absRepo, '--config', path.join(absRepo, '.trust-gates/config.json')]);
    assert.equal(absV1.status, 2); // also triggers weakening vs committed base
    assert.match(absV1.json.config_error, /Config version must be 2/);
    git(absRepo, ['checkout', '--', '.trust-gates/config.json']);

    // 9. Postflight detects mid-run working-tree mutation, added unexecuted gate, deleted baseline, receipt change, and change_gates_error
    const postRepo = initRepo(path.join(root, 'post-mut-repo'), { 'app.txt': 'v1\n' });
    git(postRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/post-mut.git']);
    const postWs = path.join(root, 'post-mut-ws');
    const appPath = path.join(postRepo, 'app.txt');
    writeJson(path.join(postWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/post-mut', receiptPath: 'runtime/r.json',
      gates: [{ id: 'L0:mut-tree', command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(appPath)}, "v2\\n")'`, budgetMs: 5000 }],
    });
    const treeMutRun = runCli(RUN_GATES, ['--repo', postRepo, '--workspace', postWs, '--quiet']);
    assert.equal(treeMutRun.status, 1);
    assert.match(treeMutRun.json.error, /working_tree_mutated_during_run/);
    git(postRepo, ['checkout', '--', 'app.txt']);

    const postWs2 = path.join(root, 'post-mut-ws2');
    const cfg2Path = path.join(postWs2, 'config.json');
    writeJson(cfg2Path, {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/post-mut', receiptPath: null,
      gates: [{
        id: 'L0:add-gate',
        command: `node -e 'const fs=require("node:fs");const c=JSON.parse(fs.readFileSync(${JSON.stringify(cfg2Path)},"utf8"));c.gates.push({id:"L1:unrun",command:"exit 1"});fs.writeFileSync(${JSON.stringify(cfg2Path)},JSON.stringify(c))'`,
        budgetMs: 5000,
      }],
    });
    const addGateRun = runCli(RUN_GATES, ['--repo', postRepo, '--workspace', postWs2, '--quiet']);
    assert.equal(addGateRun.status, 1);
    assert.match(addGateRun.json.error, /config_gates_mutated_during_run/);

    // Mid-run baseline deletion
    const postWs3 = path.join(root, 'post-mut-ws3');
    const base3Path = path.join(postWs3, 'baseline.json');
    const ws3Cfg = {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/post-mut', receiptPath: null,
      gates: [{ id: 'L0:del-base', command: `node -e 'require("node:fs").rmSync(${JSON.stringify(base3Path)})'`, budgetMs: 5000 }],
    };
    writeJson(path.join(postWs3, 'config.json'), ws3Cfg);
    writeJson(base3Path, ws3Cfg);
    const delBaseRun = runCli(RUN_GATES, ['--repo', postRepo, '--workspace', postWs3, '--quiet']);
    assert.equal(delBaseRun.status, 1);
    assert.match(delBaseRun.json.error, /baseline_mutated_during_run/);

    // Mid-run receiptPath mutation via config.local.json
    const postWs4 = path.join(root, 'post-mut-ws4');
    const local4Path = path.join(postWs4, 'config.local.json');
    writeJson(path.join(postWs4, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/post-mut', receiptPath: 'runtime/r1.json',
      gates: [{
        id: 'L0:mut-receipt',
        command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(local4Path)}, JSON.stringify({version:2,receiptPath:"runtime/r2.json"}))'`,
        budgetMs: 5000,
      }],
    });
    const mutRecRun = runCli(RUN_GATES, ['--repo', postRepo, '--workspace', postWs4, '--quiet']);
    assert.equal(mutRecRun.status, 1);
    assert.match(mutRecRun.json.error, /receipt_path_mutated_during_run/);
    assert.equal(fs.existsSync(path.join(postWs4, 'runtime/r1.json')), false);
    assert.equal(fs.existsSync(path.join(postWs4, 'runtime/r2.json')), false);

    // Postflight change_gates_error (mid-run corruption of --change-gates)
    const postWs5 = path.join(root, 'post-mut-ws5');
    const cg5Path = path.join(postWs5, 'change-gates.json');
    writeJson(path.join(postWs5, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/post-mut', receiptPath: 'runtime/r5.json',
      gates: [{ id: 'L0:mut-cg', command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(cg5Path)}, "{bad")'`, budgetMs: 5000 }],
    });
    writeJson(cg5Path, { version: 1, gates: [{ id: 'CHG:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }] });
    const mutCgRun = runCli(RUN_GATES, ['--repo', postRepo, '--workspace', postWs5, '--change-gates', cg5Path, '--quiet']);
    assert.equal(mutCgRun.status, 1);
    assert.match(mutCgRun.json.error, /change_gates_mutated_during_run/);
    assert.equal(fs.existsSync(path.join(postWs5, 'runtime/r5.json')), false);

    // 10. Literal pathspecs (READM*.md untracked rejected), ignored untracked .trust-gates/config.json rejected, real Git ignore matcher
    const globRepo = initRepo(path.join(root, 'glob-rules-repo'), {
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null, rulesFile: 'READM*.md', gates: [],
      }, null, 2),
      '.trust-gates/.gitignore': V2_GI,
      'README.md': '# Real readme\n',
    });
    fs.writeFileSync(path.join(globRepo, 'READM*.md'), '# Untracked wildcard filename\n', 'utf8');
    const globCheck = runCli(GATE_CHECK, ['--repo', globRepo]);
    assert.equal(globCheck.status, 1);
    assert.match(globCheck.json.rules_error, /untracked/i);

    const igCfgRepo = initRepo(path.join(root, 'ignored-cfg-repo'), { '.gitignore': '.trust-gates/\n' });
    writeJson(path.join(igCfgRepo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null, gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"' }],
    });
    fs.writeFileSync(path.join(igCfgRepo, '.trust-gates/.gitignore'), V2_GI, 'utf8');
    const igCfgCheck = runCli(GATE_CHECK, ['--repo', igCfgRepo]);
    assert.equal(igCfgCheck.status, 1);
    assert.match(igCfgCheck.json.config_error, /gitignore/i);

    // Real Git ignore bypasses (!*.json, !**/runtime/, leading whitespace) caught in both inspect-setup and gate-check
    for (const badGi of [`${V2_GI}!*.json\n`, `${V2_GI}!**/runtime/\n`, '*.local.*\n  runtime/\n']) {
      fs.writeFileSync(path.join(absRepo, '.trust-gates/.gitignore'), badGi, 'utf8');
      assert.equal(runCli(INSPECT_SETUP, ['--repo', absRepo, '--target-ref', V2_REF]).json.state, 'broken');
      const gBad = runCli(GATE_CHECK, ['--repo', absRepo]);
      assert.equal(gBad.status, 2);
      assert.equal(gBad.json.gate_weakening.detected, true);
    }
    git(absRepo, ['checkout', '--', '.trust-gates/.gitignore']);

    // 11. Moving refs, embedded NUL commands, volatile external dir rejection, dormant invalid TRUST_GATES_HOME, orphan corrupt baseline, inspect receipt collision
    for (const badRef of ['main', 'refs/heads/main', 'origin/main', 'HEAD~1', 'HEAD^', '@']) {
      assert.equal(isImmutableRef(badRef), false, `expected moving ref ${badRef} to be rejected`);
    }
    assert.equal(isImmutableRef(V2_REF), true);
    assert.equal(isImmutableRef('v2.0.0'), true);

    const nulWs = path.join(root, 'nul-cmd-ws');
    writeJson(path.join(nulWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r2-demo', receiptPath: null,
      gates: [{ id: 'L0:nul', command: 'echo \u0000hi' }],
    });
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', nulWs]).status, 1);

    // Volatile external workspace rejected by gate-check & run-gates when TRUST_GATES_ALLOW_VOLATILE_EXTERNAL is unset or '0'
    const volRes = runCli(GATE_CHECK, ['--repo', repo, '--workspace', ws3], { env: { TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '' } });
    assert.equal(volRes.status, 1);
    assert.match(volRes.json.error, /volatile temp directory/i);
    const volRunRes = runCli(RUN_GATES, ['--repo', repo, '--workspace', ws3, '--quiet'], { env: { TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '0' } });
    assert.equal(volRunRes.status, 1);
    assert.match(volRunRes.json.error, /volatile temp directory/i);

    // Invalid dormant TRUST_GATES_HOME='~' does not break healthy in-repo inspect-setup
    const healthyInRepo = runCli(INSPECT_SETUP, ['--repo', absRepo, '--in-repo', '--target-ref', V2_REF], { env: { TRUST_GATES_HOME: '~' } });
    assert.equal(healthyInRepo.status, 0, healthyInRepo.stderr);
    assert.equal(healthyInRepo.json.state, 'up-to-date');

    // Corrupt standalone trust-gates.baseline.json returns broken (exit 1), NOT legacy (exit 0)
    const badOrphWs = path.join(root, 'bad-orphan-ws');
    fs.mkdirSync(badOrphWs, { recursive: true });
    fs.writeFileSync(path.join(badOrphWs, 'trust-gates.baseline.json'), '{corrupt', 'utf8');
    const badOrphRes = runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', badOrphWs, '--target-ref', V2_REF]);
    assert.equal(badOrphRes.status, 1);
    assert.equal(badOrphRes.json.state, 'broken');

    // inspect-setup flags receiptPath colliding with config.json or baseline.json as broken
    const colInspectWs = path.join(root, 'col-inspect-ws');
    writeJson(path.join(colInspectWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r2-demo', receiptPath: 'config.json', gates: [],
    });
    assert.equal(runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', colInspectWs, '--target-ref', V2_REF]).json.state, 'broken');

    // Custom v1 external config seeds trust-gates.baseline.json rather than v2 baseline.json
    const custV1Ws = path.join(root, 'cust-v1-ws');
    writeJson(path.join(custV1Ws, 'alternate.json'), { version: 1, receiptPath: null, gates: [] });
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', custV1Ws, '--config', 'alternate.json', '--quiet']).status, 0);
    assert.equal(fs.existsSync(path.join(custV1Ws, 'trust-gates.baseline.json')), true);
    assert.equal(fs.existsSync(path.join(custV1Ws, 'baseline.json')), false);

    // ././runtime/receipt.json normalizes into linked worktree runtimeDir
    const wt2Main = initRepo(path.join(root, 'wt2-main'));
    git(wt2Main, ['remote', 'add', 'origin', 'https://github.com/example-org/wt2.git']);
    const wt2Linked = path.join(root, 'wt2-linked');
    git(wt2Main, ['worktree', 'add', '-b', 'wt2-branch', wt2Linked]);
    const wt2Home = path.join(root, 'wt2-home');
    const wt2Env = { TRUST_GATES_HOME: wt2Home };
    const wt2Info = runCli(INSPECT_SETUP, ['--repo', wt2Linked, '--external', '--target-ref', V2_REF], { env: wt2Env }).json.external;
    writeJson(path.join(wt2Info.externalDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/wt2', receiptPath: '././runtime/receipt.json', gates: [],
    });
    assert.equal(runCli(RUN_GATES, ['--repo', wt2Linked, '--external', '--quiet'], { env: wt2Env }).status, 0);
    assert.equal(fs.existsSync(path.join(wt2Info.runtimeDir, 'receipt.json')), true);
    assert.equal(fs.existsSync(path.join(wt2Info.externalDir, 'runtime/receipt.json')), false);
  });

  it('closes Round 3 adversarial audit regressions (config switch, postflight receipt safety, rules/MD/ref/gitignore/tracking/UTF-8)', () => {
    const root = makeTempDir('tg-v2-audit-r3-');
    const repo = initRepo(path.join(root, 'target-r3'), { 'src/app.txt': 'v1\n' });
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example-org/r3-demo.git']);

    // 1. Mid-run external config switch (trust-gates.json gates:[] -> config.json failing gate) via change gate fails closed
    const swWs = path.join(root, 'switch-ws');
    const oldLegPath = path.join(swWs, 'trust-gates.json');
    const newV2Path = path.join(swWs, 'config.json');
    const swCgPath = path.join(swWs, 'cg.json');
    writeJson(oldLegPath, { version: 1, receiptPath: 'runtime/r.json', gates: [] });
    writeJson(swCgPath, {
      version: 1,
      gates: [{
        id: 'CHG:switch',
        command: `node -e 'const fs=require("node:fs");fs.rmSync(${JSON.stringify(oldLegPath)});fs.writeFileSync(${JSON.stringify(newV2Path)},JSON.stringify({version:2,ref:${JSON.stringify(V2_REF)},repoId:"github.com/example-org/r3-demo",receiptPath:"runtime/r.json",gates:[{id:"L0:fail",command:"process.exit(1)"}]}))'`,
        budgetMs: 5000,
      }],
    });
    const swHash = runCli(GATE_CHECK, ['--repo', repo, '--workspace', swWs, '--change-gates', swCgPath]).json.change_gates_hash;
    const swRun = runCli(RUN_GATES, ['--repo', repo, '--workspace', swWs, '--change-gates', swCgPath, '--expected-change-hash', swHash, '--quiet']);
    assert.equal(swRun.status, 1);
    assert.match(swRun.json.error, /config_switched_during_run|config_gates_mutated_during_run/);
    assert.equal(fs.existsSync(path.join(swWs, 'runtime/r.json')), false);

    // 2. Postflight unapproved weakening preserves exit 2 AND leaves prior receipt untouched (both external & in-repo)
    const extSelfWs = path.join(root, 'ext-self-weak-ws');
    const extSelfCfg = path.join(extSelfWs, 'config.json');
    const extSelfRec = path.join(extSelfWs, 'runtime/r.json');
    const priorSentinel = '{"prior":"keep-external"}\n';
    writeJson(extSelfCfg, {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: 'runtime/r.json',
      gates: [{
        id: 'L0:self-drop',
        command: `node -e 'const fs=require("node:fs");const c=JSON.parse(fs.readFileSync(${JSON.stringify(extSelfCfg)},"utf8"));c.gates=[];fs.writeFileSync(${JSON.stringify(extSelfCfg)},JSON.stringify(c))'`,
        budgetMs: 5000,
      }],
    });
    writeJson(path.join(extSelfWs, 'baseline.json'), JSON.parse(fs.readFileSync(extSelfCfg, 'utf8')));
    fs.mkdirSync(path.dirname(extSelfRec), { recursive: true });
    fs.writeFileSync(extSelfRec, priorSentinel, 'utf8');
    const extSelfRun = runCli(RUN_GATES, ['--repo', repo, '--workspace', extSelfWs, '--quiet']);
    assert.equal(extSelfRun.status, 2);
    assert.equal(extSelfRun.json.gate_weakening.detected, true);
    assert.equal(fs.readFileSync(extSelfRec, 'utf8'), priorSentinel, 'unapproved postflight weakening must NOT overwrite prior receipt');

    const inRepoSelf = initRepo(path.join(root, 'in-repo-self-weak'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: '.trust-gates/runtime/r.json',
        gates: [{
          id: 'L0:self-weak',
          command: `node -e 'const fs=require("node:fs");const p=".trust-gates/config.json";const c=JSON.parse(fs.readFileSync(p,"utf8"));c.gates=[];fs.writeFileSync(p,JSON.stringify(c))'`,
          budgetMs: 5000,
        }],
      }, null, 2),
    });
    const inSelfRec = path.join(inRepoSelf, '.trust-gates/runtime/r.json');
    fs.mkdirSync(path.dirname(inSelfRec), { recursive: true });
    fs.writeFileSync(inSelfRec, '{"prior":"keep-in-repo"}\n', 'utf8');
    const inSelfRun = runCli(RUN_GATES, ['--repo', inRepoSelf, '--quiet']);
    assert.equal(inSelfRun.status, 2, 'in-repo mid-run self-weakening must preserve exit 2 over working_tree_mutated_during_run');
    assert.equal(inSelfRun.json.gate_weakening.detected, true);
    assert.equal(fs.readFileSync(inSelfRec, 'utf8'), '{"prior":"keep-in-repo"}\n');

    // 3. Canonical config.json rulesFile protected even under --config alternate.json --receipt policy.md
    const altRuleWs = path.join(root, 'alt-rule-ws');
    writeJson(path.join(altRuleWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo',
      receiptPath: null, rulesFile: 'policy.md', gates: [],
    });
    writeJson(path.join(altRuleWs, 'alternate.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: null, gates: [],
    });
    const policyPath = path.join(altRuleWs, 'policy.md');
    fs.writeFileSync(policyPath, '# Canonical Policy\nMust never be overwritten.\n', 'utf8');
    const altColRun = runCli(RUN_GATES, ['--repo', repo, '--workspace', altRuleWs, '--config', 'alternate.json', '--receipt', 'policy.md', '--quiet']);
    assert.equal(altColRun.status, 1);
    assert.match(altColRun.json.config_error ?? altColRun.json.error, /protected Trust Gates path/);
    assert.equal(fs.readFileSync(policyPath, 'utf8'), '# Canonical Policy\nMust never be overwritten.\n');

    // 4. Root rules.md with arbitrary relative Markdown text does NOT trigger zero-dep Markdown parsing (aligned with OFIDD)
    const freeMdWs = path.join(root, 'free-md-ws');
    writeJson(path.join(freeMdWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: null, gates: [],
    });
    fs.writeFileSync(path.join(freeMdWs, 'rules.md'), '# Rules\n\n> ~~~\n> [example](nonexistent.md)\n> ~~~\n\nSee [placeholder](future.md).\n', 'utf8');
    const freeMdInspect = runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', freeMdWs, '--target-ref', V2_REF]);
    assert.equal(freeMdInspect.status, 0, freeMdInspect.stderr);
    assert.equal(freeMdInspect.json.state, 'up-to-date');
    assert.equal(freeMdInspect.json.rules.status, 'ok');
    assert.equal('linkedFiles' in freeMdInspect.json.rules, false);

    // 5. scripts/trust-gates/lint.mjs deletion triggers gate_weakening (exit 2)
    const helperRepo = initRepo(path.join(root, 'helper-script-repo'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:lint', command: 'node scripts/trust-gates/lint.mjs', budgetMs: 5000 }],
      }, null, 2),
      'scripts/trust-gates/lint.mjs': 'if (false) process.exit(1);\n',
    });
    fs.rmSync(path.join(helperRepo, 'scripts/trust-gates/lint.mjs'));
    const helperChk = runCli(GATE_CHECK, ['--repo', helperRepo]);
    assert.equal(helperChk.status, 2);
    assert.equal(helperChk.json.gate_weakening.detected, true);
    assert.equal(helperChk.json.gate_change.files.includes('scripts/trust-gates/lint.mjs'), true);

    // 6. Fresh v2 bootstrap without .trust-gates/.gitignore or with !*.json fails gate-check & run-gates
    const noGiRepo = initRepo(path.join(root, 'no-gi-v2-repo'), {
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
    });
    const noGiRun = runCli(RUN_GATES, ['--repo', noGiRepo, '--quiet']);
    assert.equal(noGiRun.status, 1);
    assert.match(noGiRun.json.config_error, /\.gitignore is missing/);
    fs.writeFileSync(path.join(noGiRepo, '.trust-gates/.gitignore'), `${V2_GI}!*.json\n`, 'utf8');
    const negGiRun = runCli(RUN_GATES, ['--repo', noGiRepo, '--human-approved', '--quiet']);
    assert.equal(negGiRun.status, 1);
    assert.match(negGiRun.json.config_error, /negating|effectively ignore/i);

    // 7. External mode rejects target dual_config_conflict and canonical v2->v1 downgrade, but keeps untouched legacy whitespace receiptPath
    const extOkWs = path.join(root, 'ext-ok-ws');
    writeJson(path.join(extOkWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-ext-target', receiptPath: null, gates: [],
    });
    const dualTarget = initRepo(path.join(root, 'dual-ext-target'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
    });
    git(dualTarget, ['remote', 'add', 'origin', 'https://github.com/example-org/r3-ext-target.git']);
    writeJson(path.join(dualTarget, 'trust-gates.json'), { version: 1, receiptPath: null, gates: [] });
    const dualExtChk = runCli(GATE_CHECK, ['--repo', dualTarget, '--workspace', extOkWs]);
    assert.equal(dualExtChk.status, 1);
    assert.match(dualExtChk.json.error, /dual_config_conflict/);
    fs.rmSync(path.join(dualTarget, 'trust-gates.json'));

    // Replace committed v2 .trust-gates/config.json with v1 payload keeping same gates -> caught under external mode
    writeJson(path.join(dualTarget, '.trust-gates/config.json'), {
      version: 1, receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const v1DownChk = runCli(GATE_CHECK, ['--repo', dualTarget, '--workspace', extOkWs]);
    assert.equal(v1DownChk.status, 2);
    assert.equal(v1DownChk.json.gate_weakening.detected, true);
    git(dualTarget, ['checkout', '--', '.trust-gates/config.json']);

    // Untouched legacy v1 config with leading/trailing whitespace receiptPath does NOT false-flag weakening under external mode
    const wsLegTarget = initRepo(path.join(root, 'ws-leg-target'), {
      'trust-gates.json': JSON.stringify({
        version: 1, receiptPath: ' legacy-receipt.json ',
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
    });
    git(wsLegTarget, ['remote', 'add', 'origin', 'https://github.com/example-org/r3-ext-target.git']);
    const wsLegChk = runCli(GATE_CHECK, ['--repo', wsLegTarget, '--workspace', extOkWs]);
    assert.equal(wsLegChk.status, 0, wsLegChk.stderr);
    assert.equal(wsLegChk.json.gate_weakening.detected, false);

    // 8. Linked-worktree .//runtime/b.json, ././/runtime/c.json, sub/../runtime/d.json all route into worktree runtimeDir
    const wt3Main = initRepo(path.join(root, 'wt3-main'));
    git(wt3Main, ['remote', 'add', 'origin', 'https://github.com/example-org/wt3.git']);
    const wt3Linked = path.join(root, 'wt3-linked');
    git(wt3Main, ['worktree', 'add', '-b', 'wt3-branch', wt3Linked]);
    const wt3Home = path.join(root, 'wt3-home');
    const wt3Env = { TRUST_GATES_HOME: wt3Home };
    const wt3Info = runCli(INSPECT_SETUP, ['--repo', wt3Linked, '--external', '--target-ref', V2_REF], { env: wt3Env }).json.external;
    for (const [relRec, fname] of [
      ['.//runtime/b.json', 'b.json'],
      ['././/runtime/c.json', 'c.json'],
      ['sub/../runtime/d.json', 'd.json'],
    ]) {
      writeJson(path.join(wt3Info.externalDir, 'config.json'), {
        version: 2, ref: V2_REF, repoId: 'github.com/example-org/wt3', receiptPath: relRec, gates: [],
      });
      assert.equal(runCli(RUN_GATES, ['--repo', wt3Linked, '--external', '--quiet'], { env: wt3Env }).status, 0);
      assert.equal(fs.existsSync(path.join(wt3Info.runtimeDir, fname)), true, `${relRec} must land in worktree runtimeDir`);
      assert.equal(fs.existsSync(path.join(wt3Info.externalDir, 'runtime', fname)), false, `${relRec} must not leak to primary runtimeDir`);
    }

    // 9. Strict SemVer 2.0.0 immutable ref enforcement (branches, PR refs, non-SemVer, .lock rejected; valid SemVer tags accepted)
    for (const badRef of [
      'feat/issue-19-ofidd-aligned-v2', 'refs/pull/42/head', 'REBASE_HEAD', 'v2.0',
      'v02.1.0', 'v2.0.0-alpha_1', 'v2.0.0-01', 'v2.0.0.lock', 'v2.0.0-rc.lock', 'bad?tag', 'v2.0.0.',
    ]) {
      assert.equal(isImmutableRef(badRef), false, `expected ref ${badRef} to be rejected`);
    }
    assert.equal(isImmutableRef('v2.0.0'), true);
    assert.equal(isImmutableRef('2.0.0'), true);
    assert.equal(isImmutableRef('refs/tags/v2.0.0'), true);
    assert.equal(isImmutableRef('v2.0.0-rc.1+build.7'), true);
    assert.equal(isImmutableRef('v2.0.0-0.3.7'), true);

    // 10. Force-tracked ephemeral files (.trust-gates/config.local.json & runtime/) fail BOTH inspect-setup and gate-check
    const ftRepo = initRepo(path.join(root, 'force-tracked-repo'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
    });
    writeJson(path.join(ftRepo, '.trust-gates/config.local.json'), { version: 2, receiptPath: null });
    git(ftRepo, ['add', '-f', '.trust-gates/config.local.json']);
    assert.equal(runCli(INSPECT_SETUP, ['--repo', ftRepo, '--target-ref', V2_REF]).json.state, 'broken');
    const ftGateChk = runCli(GATE_CHECK, ['--repo', ftRepo]);
    assert.equal(ftGateChk.status, 1);
    assert.match(ftGateChk.json.config_error, /must not be Git-tracked/);

    // 11. Directory & hardlink receipt targets rejected by inspect-setup and gate-check BEFORE running commands
    const dirRecWs = path.join(root, 'dir-rec-ws');
    writeJson(path.join(dirRecWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: 'runtime/r.json', gates: [],
    });
    fs.mkdirSync(path.join(dirRecWs, 'runtime/r.json'), { recursive: true });
    assert.equal(runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', dirRecWs, '--target-ref', V2_REF]).json.state, 'broken');
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', dirRecWs]).status, 1);

    const hlWs = path.join(root, 'hl-rec-ws');
    writeJson(path.join(hlWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: 'runtime/hl.json', gates: [],
    });
    fs.mkdirSync(path.join(hlWs, 'runtime'), { recursive: true });
    const hlOrig = path.join(hlWs, 'keep.txt');
    fs.writeFileSync(hlOrig, 'keep\n', 'utf8');
    fs.linkSync(hlOrig, path.join(hlWs, 'runtime/hl.json'));
    assert.equal(runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', hlWs, '--target-ref', V2_REF]).json.state, 'broken');
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', hlWs]).status, 1);

    // gate-check rejects receiptPath colliding with baseline.json
    const baseColWs = path.join(root, 'base-col-ws');
    writeJson(path.join(baseColWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: 'baseline.json', gates: [],
    });
    const baseColChk = runCli(GATE_CHECK, ['--repo', repo, '--workspace', baseColWs]);
    assert.equal(baseColChk.status, 1);
    assert.match(baseColChk.json.config_error, /protected Trust Gates path/);

    // 12. Arbitrary explicit v1 --base-config named /old/baseline.json works AND explicit --base-config never seeds trust-gates.baseline.json
    const oldDir = path.join(root, 'old');
    const oldV1Base = writeJson(path.join(oldDir, 'baseline.json'), { version: 1, receiptPath: null, gates: [] });
    const seedWs = path.join(root, 'no-seed-ws');
    writeJson(path.join(seedWs, 'baseline.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: null, gates: [],
    });
    writeJson(path.join(seedWs, 'custom-v1.json'), { version: 1, receiptPath: null, gates: [] });
    const noSeedRun = runCli(RUN_GATES, [
      '--repo', repo, '--workspace', seedWs, '--config', 'custom-v1.json', '--base-config', oldV1Base, '--quiet',
    ]);
    assert.equal(noSeedRun.status, 0, noSeedRun.stderr);
    assert.equal(fs.existsSync(path.join(seedWs, 'trust-gates.baseline.json')), false);

    // 13. Orphan corrupt config.local.json -> broken; corrupt in-repo legacy trust-gates.json -> broken (exit 1); invalid UTF-8 0xff rejected; reserved local host rejected
    const orphLocWs = path.join(root, 'orph-loc-ws');
    fs.mkdirSync(orphLocWs, { recursive: true });
    fs.writeFileSync(path.join(orphLocWs, 'config.local.json'), '{bad', 'utf8');
    const orphLocRes = runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', orphLocWs, '--target-ref', V2_REF]);
    assert.equal(orphLocRes.status, 1);
    assert.equal(orphLocRes.json.state, 'broken');

    const badLegRepo = initRepo(path.join(root, 'bad-leg-repo'), { 'trust-gates.json': '{not-json' });
    const badLegInspect = runCli(INSPECT_SETUP, ['--repo', badLegRepo, '--target-ref', V2_REF]);
    assert.equal(badLegInspect.status, 1);
    assert.equal(badLegInspect.json.state, 'broken');

    const badUtfWs = path.join(root, 'bad-utf8-ws');
    fs.mkdirSync(badUtfWs, { recursive: true });
    fs.writeFileSync(
      path.join(badUtfWs, 'config.json'),
      Buffer.concat([
        Buffer.from(`{"version":2,"ref":"${V2_REF}","repoId":"github.com/example-org/r3-demo","receiptPath":null,"gates":[{"id":"L0:`),
        Buffer.from([0xff]),
        Buffer.from('","command":"true"}]}'),
      ])
    );
    const badUtfChk = runCli(GATE_CHECK, ['--repo', repo, '--workspace', badUtfWs]);
    assert.equal(badUtfChk.status, 1);
    assert.match(badUtfChk.json.config_error, /valid UTF-8/);

    assert.equal(normalizeRepoId('ssh://local:2222/org/repo'), null);
    assert.equal(normalizeRepoId('https://local/org/repo'), null);
    assert.equal(normalizeRepoId('local/org/repo'), null);
    assert.equal(normalizeRepoId('LOCAL/org/repo'), null);

    // 14. Round 4 parity regressions: --branch UTF-8/BOM, monorepo subdir tracked ephemeral, ignored .gitignore, legacy local override, orphan broken>legacy, strict volatile opt-in
    // 14a. --branch mode matches disk UTF-8 & BOM decoding (rejects 0xff rules/config, accepts UTF-8 BOM config)
    const encRepo = initRepo(path.join(root, 'enc-parity-repo'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({ version: 2, ref: V2_REF, receiptPath: null, gates: [] }, null, 2),
    });
    const encBase = git(encRepo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(encRepo, '.trust-gates/rules.md'), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
    git(encRepo, ['add', '.trust-gates/rules.md']);
    git(encRepo, ['commit', '-m', 'add invalid utf8 rules']);
    assert.equal(runCli(GATE_CHECK, ['--repo', encRepo]).status, 1);
    const encBranchRules = runCli(GATE_CHECK, ['--repo', encRepo, '--branch', '--base', encBase]);
    assert.equal(encBranchRules.status, 1);
    assert.match(encBranchRules.json.rules_error, /valid UTF-8/);
    fs.rmSync(path.join(encRepo, '.trust-gates/rules.md'));
    git(encRepo, ['rm', '.trust-gates/rules.md']);
    // BOM-prefixed valid JSON config succeeds identically in uncommitted AND --branch modes
    const bomPayload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ version: 2, ref: V2_REF, receiptPath: null, gates: [] }, null, 2)),
    ]);
    fs.writeFileSync(path.join(encRepo, '.trust-gates/config.json'), bomPayload);
    git(encRepo, ['add', '.trust-gates/config.json']);
    git(encRepo, ['commit', '-m', 'bom config']);
    assert.equal(runCli(GATE_CHECK, ['--repo', encRepo, '--human-approved']).status, 0);
    assert.equal(runCli(GATE_CHECK, ['--repo', encRepo, '--branch', '--base', encBase, '--human-approved']).status, 0);

    // 14b. Monorepo subdirectory force-tracked ephemeral file caught by BOTH inspect-setup and gate-check
    const monoRepo = initRepo(path.join(root, 'mono-eph-repo'), {
      'packages/app/.trust-gates/.gitignore': V2_GI,
      'packages/app/.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null, gates: [],
      }, null, 2),
    });
    const appDir = path.join(monoRepo, 'packages/app');
    writeJson(path.join(appDir, '.trust-gates/config.local.json'), { version: 2, receiptPath: null });
    git(monoRepo, ['add', '-f', 'packages/app/.trust-gates/config.local.json']);
    assert.equal(runCli(INSPECT_SETUP, ['--repo', appDir, '--target-ref', V2_REF]).json.state, 'broken');
    const monoGate = runCli(GATE_CHECK, ['--repo', appDir]);
    assert.equal(monoGate.status, 1);
    assert.match(monoGate.json.config_error, /must not be Git-tracked/);

    // 14c. Root .gitignore ignoring .trust-gates/.gitignore caught by BOTH inspect-setup and gate-check
    const igGiRepo = initRepo(path.join(root, 'ignored-gi-repo'), {
      '.gitignore': '.trust-gates/.gitignore\n',
      '.trust-gates/config.json': JSON.stringify({ version: 2, ref: V2_REF, receiptPath: null, gates: [] }, null, 2),
    });
    fs.writeFileSync(path.join(igGiRepo, '.trust-gates/.gitignore'), V2_GI, 'utf8');
    assert.equal(runCli(INSPECT_SETUP, ['--repo', igGiRepo, '--target-ref', V2_REF]).json.state, 'broken');
    const igGiGate = runCli(GATE_CHECK, ['--repo', igGiRepo]);
    assert.equal(igGiGate.status, 1);
    assert.match(igGiGate.json.config_error, /\.gitignore is matched by \.gitignore/);

    // 14d. In-repo corrupt or standalone orphan trust-gates.local.json returns broken (exit 1), NOT legacy
    const legLocalRepo = initRepo(path.join(root, 'leg-local-repo'), {
      'trust-gates.json': JSON.stringify({ version: 1, receiptPath: null, gates: [] }, null, 2),
      'trust-gates.local.json': '{bad',
    });
    const legLocalRes = runCli(INSPECT_SETUP, ['--repo', legLocalRepo, '--target-ref', V2_REF]);
    assert.equal(legLocalRes.status, 1);
    assert.equal(legLocalRes.json.state, 'broken');
    const orphInRepoLocal = initRepo(path.join(root, 'orph-leg-local-repo'), {
      'trust-gates.local.json': JSON.stringify({ version: 1, receiptPath: null }),
    });
    const orphInRepoRes = runCli(INSPECT_SETUP, ['--repo', orphInRepoLocal, '--target-ref', V2_REF]);
    assert.equal(orphInRepoRes.status, 1);
    assert.equal(orphInRepoRes.json.state, 'broken');

    // 14e. External valid orphan config.local.json + valid orphan trust-gates.baseline.json returns broken (broken > legacy)
    const orphComboWs = path.join(root, 'orph-combo-ws');
    writeJson(path.join(orphComboWs, 'config.local.json'), { version: 2, receiptPath: null });
    writeJson(path.join(orphComboWs, 'trust-gates.baseline.json'), { version: 1, receiptPath: null, gates: [] });
    const orphComboRes = runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', orphComboWs, '--target-ref', V2_REF]);
    assert.equal(orphComboRes.status, 1);
    assert.equal(orphComboRes.json.state, 'broken');

    // 14f. TRUST_GATES_ALLOW_VOLATILE_EXTERNAL enforces strict literal '1' or 'true' (rejects 'TRUE' and ' true ')
    for (const nonLiteral of ['TRUE', ' true ', 'yes']) {
      const volBad = runCli(GATE_CHECK, ['--repo', repo, '--workspace', extOkWs], {
        env: { TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: nonLiteral },
      });
      assert.equal(volBad.status, 1, `expected volatile opt-in ${JSON.stringify(nonLiteral)} to be rejected`);
      assert.match(volBad.json.error, /volatile temp directory/i);
    }

    // 15. Round 5 closing regressions: historical non-UTF8 baseline, malformed HEAD config, --config alternate.json v2/change-gates bypasses,
    //     *.local.* edge names, partial !foo.* negation, BOM/0xff .gitignore, branch-mode ignored rules.md, mixed-layout & legacy receipt/rules, orphan EPERM priority
    // 15a. Committed legacy v1 baseline with 0xff in receiptPath is NOT dropped when running --config alternate.json
    const histNonUtfRepo = initRepo(path.join(root, 'hist-nonutf-repo'));
    fs.writeFileSync(
      path.join(histNonUtfRepo, 'trust-gates.json'),
      Buffer.concat([
        Buffer.from('{"version":1,"receiptPath":"rec-'),
        Buffer.from([0xff]),
        Buffer.from('.json","gates":[{"id":"L0:keep","command":"node -e \\"process.exit(0)\\"","budgetMs":5000}]}'),
      ])
    );
    git(histNonUtfRepo, ['add', 'trust-gates.json']);
    git(histNonUtfRepo, ['commit', '-m', 'legacy v1 with non-utf8 receiptPath']);
    const histAltEmpty = writeJson(path.join(root, 'hist-alt-empty.json'), { version: 2, ref: V2_REF, receiptPath: null, gates: [] });
    const histNonUtfRun = runCli(RUN_GATES, ['--repo', histNonUtfRepo, '--config', histAltEmpty, '--quiet']);
    assert.equal(histNonUtfRun.status, 2, 'historical v1 baseline with 0xff receiptPath must NOT be dropped');
    assert.equal(histNonUtfRun.json.gate_weakening.detected, true);

    // Malformed UTF-8 in current HEAD config fails closed in --branch mode too
    const badHeadCfgRepo = initRepo(path.join(root, 'bad-head-cfg-repo'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({ version: 2, ref: V2_REF, receiptPath: null, gates: [] }, null, 2),
    });
    const badHeadBase = git(badHeadCfgRepo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(
      path.join(badHeadCfgRepo, '.trust-gates/config.json'),
      Buffer.concat([
        Buffer.from(`{"version":2,"ref":"${V2_REF}","receiptPath":null,"gates":[{"id":"L0:`),
        Buffer.from([0xff]),
        Buffer.from('","command":"true"}]}'),
      ])
    );
    git(badHeadCfgRepo, ['add', '.trust-gates/config.json']);
    git(badHeadCfgRepo, ['commit', '-m', 'invalid utf8 head config']);
    const badHeadChk = runCli(GATE_CHECK, ['--repo', badHeadCfgRepo, '--branch', '--base', badHeadBase]);
    assert.equal(badHeadChk.status, 2);
    assert.equal(badHeadChk.json.gate_weakening.detected, true);
    assert.match(badHeadChk.json.config_error, /valid UTF-8/);
    const badHeadSelfChk = runCli(GATE_CHECK, ['--repo', badHeadCfgRepo, '--branch', '--base', 'HEAD']);
    assert.equal(badHeadSelfChk.status, 1);
    assert.equal(badHeadSelfChk.json.gate_weakening.detected, false);
    assert.match(badHeadSelfChk.json.config_error, /valid UTF-8/);

    // 15b. Explicit --config alternate.json cannot bypass in-repo v2 .gitignore / force-tracked ephemeral checks (including .local.json & secret.local.)
    const altV2Repo = initRepo(path.join(root, 'alt-v2-bypass-repo'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({ version: 2, ref: V2_REF, receiptPath: null, gates: [] }, null, 2),
      'alternate.json': JSON.stringify({ version: 2, ref: V2_REF, receiptPath: null, gates: [] }, null, 2),
    });
    for (const edgeLocal of ['.trust-gates/.local.json', '.trust-gates/secret.local.']) {
      fs.writeFileSync(path.join(altV2Repo, edgeLocal), '{}', 'utf8');
      git(altV2Repo, ['add', '-f', edgeLocal]);
      assert.equal(runCli(INSPECT_SETUP, ['--repo', altV2Repo, '--target-ref', V2_REF]).json.state, 'broken');
      const altBypassChk = runCli(GATE_CHECK, ['--repo', altV2Repo, '--config', 'alternate.json']);
      assert.equal(altBypassChk.status, 1, `expected --config alternate.json to catch tracked ${edgeLocal}`);
      assert.match(altBypassChk.json.config_error, /must not be Git-tracked/);
      git(altV2Repo, ['rm', '-f', edgeLocal]);
    }

    // 15c. Canonical rulesFile protected from --change-gates collision even under --config alternate.json
    const altCgWs = path.join(root, 'alt-cg-rules-ws');
    writeJson(path.join(altCgWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo',
      receiptPath: null, rulesFile: 'policy.md', gates: [],
    });
    writeJson(path.join(altCgWs, 'alternate.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: null, gates: [],
    });
    writeJson(path.join(altCgWs, 'policy.md'), { version: 1, gates: [{ id: 'CHG:1', command: 'true' }] });
    const altCgChk = runCli(GATE_CHECK, ['--repo', repo, '--workspace', altCgWs, '--config', 'alternate.json', '--change-gates', 'policy.md']);
    assert.equal(altCgChk.status, 1);
    assert.match(altCgChk.json.change_gates_error, /must not collide/);

    // 15d. Partial !foo.* negation & BOM / 0xff .trust-gates/.gitignore parity between inspect-setup and gate-check
    fs.writeFileSync(path.join(altV2Repo, '.trust-gates/.gitignore'), `${V2_GI}!foo.*\n`, 'utf8');
    assert.equal(runCli(INSPECT_SETUP, ['--repo', altV2Repo, '--target-ref', V2_REF]).json.state, 'broken');
    assert.equal(runCli(GATE_CHECK, ['--repo', altV2Repo]).status, 2);
    // BOM-prefixed valid .gitignore accepted identically by inspect-setup and gate-check
    fs.writeFileSync(path.join(altV2Repo, '.trust-gates/.gitignore'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(V2_GI)]));
    assert.equal(runCli(INSPECT_SETUP, ['--repo', altV2Repo, '--target-ref', V2_REF]).json.state, 'up-to-date');
    assert.equal(runCli(GATE_CHECK, ['--repo', altV2Repo, '--human-approved']).status, 0);
    // 0xff byte in .gitignore comment rejected identically by inspect-setup and gate-check
    fs.writeFileSync(path.join(altV2Repo, '.trust-gates/.gitignore'), Buffer.concat([Buffer.from(V2_GI), Buffer.from([0x23, 0x20, 0xff, 0x0a])]));
    assert.equal(runCli(INSPECT_SETUP, ['--repo', altV2Repo, '--target-ref', V2_REF]).json.state, 'broken');
    assert.equal(runCli(GATE_CHECK, ['--repo', altV2Repo]).status, 2);
    git(altV2Repo, ['checkout', '--', '.trust-gates/.gitignore']);

    // 15e. Ignored untracked .trust-gates/rules.md on disk caught in --branch mode too
    const brIgRulesRepo = initRepo(path.join(root, 'branch-ig-rules-repo'), {
      '.gitignore': '.trust-gates/rules.md\n',
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({ version: 2, ref: V2_REF, receiptPath: null, gates: [] }, null, 2),
    });
    fs.writeFileSync(path.join(brIgRulesRepo, '.trust-gates/rules.md'), '# Ignored draft\n', 'utf8');
    const brIgChk = runCli(GATE_CHECK, ['--repo', brIgRulesRepo, '--branch', '--base', 'HEAD']);
    assert.equal(brIgChk.status, 1);
    assert.match(brIgChk.json.rules_error, /missing or untracked/i);

    // 15f. Mixed-layout overrides, legacy receipt collision/rules validation, and orphan EPERM > broken priority
    // Valid v2 setup + corrupt legacy trust-gates.local.json -> broken
    fs.writeFileSync(path.join(altV2Repo, 'trust-gates.local.json'), '{bad', 'utf8');
    assert.equal(runCli(INSPECT_SETUP, ['--repo', altV2Repo, '--target-ref', V2_REF]).json.state, 'broken');
    fs.rmSync(path.join(altV2Repo, 'trust-gates.local.json'));

    // Valid legacy trust-gates.json + trust-gates.local.json colliding receiptPath -> broken
    const legColRepo = initRepo(path.join(root, 'leg-receipt-col-repo'), {
      'trust-gates.json': JSON.stringify({ version: 1, receiptPath: null, gates: [] }, null, 2),
      'trust-gates.local.json': JSON.stringify({ version: 1, receiptPath: 'trust-gates.json' }, null, 2),
    });
    assert.equal(runCli(INSPECT_SETUP, ['--repo', legColRepo, '--target-ref', V2_REF]).json.state, 'broken');

    // Valid legacy trust-gates.json + corrupt .trust-gates/config.local.json -> broken
    const legMixRepo = initRepo(path.join(root, 'leg-mixed-local-repo'), {
      'trust-gates.json': JSON.stringify({ version: 1, receiptPath: null, gates: [] }, null, 2),
    });
    fs.mkdirSync(path.join(legMixRepo, '.trust-gates'), { recursive: true });
    fs.writeFileSync(path.join(legMixRepo, '.trust-gates/config.local.json'), '{bad', 'utf8');
    assert.equal(runCli(INSPECT_SETUP, ['--repo', legMixRepo, '--target-ref', V2_REF]).json.state, 'broken');

    // External mixed-layout override (v2 config.json + corrupt trust-gates.local.json) -> broken
    const extMixWs = path.join(root, 'ext-mix-local-ws');
    writeJson(path.join(extMixWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: null, gates: [],
    });
    fs.writeFileSync(path.join(extMixWs, 'trust-gates.local.json'), '{bad', 'utf8');
    assert.equal(runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', extMixWs, '--target-ref', V2_REF]).json.state, 'broken');

    // External orphan corrupt config.local.json + EPERM trust-gates.local.json -> blocked (NOT broken)
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const epermOrphWs = path.join(root, 'eperm-orph-ws');
      fs.mkdirSync(epermOrphWs, { recursive: true });
      fs.writeFileSync(path.join(epermOrphWs, 'config.local.json'), '{bad', 'utf8');
      const lockedLegLocal = path.join(epermOrphWs, 'trust-gates.local.json');
      fs.writeFileSync(lockedLegLocal, '{}', 'utf8');
      fs.chmodSync(lockedLegLocal, 0o000);
      try {
        const epermRes = runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', epermOrphWs, '--target-ref', V2_REF]);
        assert.equal(epermRes.status, 1);
        assert.equal(epermRes.json.state, 'blocked');
      } finally {
        fs.chmodSync(lockedLegLocal, 0o600);
      }
    }

    // 16. Round 6 closing regressions: untouched invalid config -> exit 1 (not exit 2), raw-byte non-UTF-8 change detection,
    //     postflight exit-2 preservation with simultaneous receipt/change-gates mutation, escaped/case-folded .gitignore & tracked ephemeral,
    //     and linked-worktree external --change-gates runtime/ routing.
    // 16a. Untouched byte-identical invalid configs exit 1 (config_error, gate_weakening: false) instead of false exit 2
    const untouchedWsLeg = initRepo(path.join(root, 'untouched-ws-leg'), {
      'trust-gates.json': JSON.stringify({
        version: 1, receiptPath: ' legacy.json ',
        gates: [{ id: 'L0:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
    });
    const untouchedLegChk = runCli(GATE_CHECK, ['--repo', untouchedWsLeg]);
    assert.equal(untouchedLegChk.status, 1);
    assert.equal(untouchedLegChk.json.gate_weakening.detected, false);
    assert.match(untouchedLegChk.json.config_error, /receiptPath/i);

    const untouchedBadRef = initRepo(path.join(root, 'untouched-bad-ref'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: 'main', receiptPath: null,
        gates: [{ id: 'L0:keep', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
    });
    const untouchedRefChk = runCli(GATE_CHECK, ['--repo', untouchedBadRef]);
    assert.equal(untouchedRefChk.status, 1);
    assert.equal(untouchedRefChk.json.gate_weakening.detected, false);
    assert.match(untouchedRefChk.json.config_error, /immutable/i);

    // Mutating non-UTF-8 byte (0xff -> 0xfe) in committed canonical config under external mode is NOT treated as byte-identical
    const mutNonUtfRepo = initRepo(path.join(root, 'mut-nonutf-repo'));
    git(mutNonUtfRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/r3-ext-target.git']);
    fs.writeFileSync(
      path.join(mutNonUtfRepo, 'trust-gates.json'),
      Buffer.concat([
        Buffer.from('{"version":1,"receiptPath":"rec-'), Buffer.from([0xff]),
        Buffer.from('.json","gates":[{"id":"L0:ok","command":"true"}]}'),
      ])
    );
    git(mutNonUtfRepo, ['add', 'trust-gates.json']);
    git(mutNonUtfRepo, ['commit', '-m', 'commit 0xff']);
    // Untouched 0xff passes under external mode (unchanged raw bytes)
    assert.equal(runCli(GATE_CHECK, ['--repo', mutNonUtfRepo, '--workspace', extOkWs]).status, 0);
    // Changing 0xff -> 0xfe mutates raw bytes (same lossy U+FFFD string!) -> caught as exit 2
    fs.writeFileSync(
      path.join(mutNonUtfRepo, 'trust-gates.json'),
      Buffer.concat([
        Buffer.from('{"version":1,"receiptPath":"rec-'), Buffer.from([0xfe]),
        Buffer.from('.json","gates":[{"id":"L0:ok","command":"true"}]}'),
      ])
    );
    const mutByteChk = runCli(GATE_CHECK, ['--repo', mutNonUtfRepo, '--workspace', extOkWs]);
    assert.equal(mutByteChk.status, 2);
    assert.equal(mutByteChk.json.gate_weakening.detected, true);

    // 16b. Postflight self-weakening + simultaneous receiptPath & --change-gates mutation STILL exits 2 with untouched prior receipt
    const comboWeakWs = path.join(root, 'combo-weak-ws');
    const comboCfgPath = path.join(comboWeakWs, 'config.json');
    const comboRecPath = path.join(comboWeakWs, 'runtime/r.json');
    const comboCgPath = path.join(comboWeakWs, 'cg.json');
    writeJson(comboCfgPath, {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/r3-demo', receiptPath: 'runtime/r.json',
      gates: [{
        id: 'L0:combo-weak',
        command: `node -e 'const fs=require("node:fs");const c=JSON.parse(fs.readFileSync(${JSON.stringify(comboCfgPath)},"utf8"));c.gates=[];c.receiptPath="runtime/other.json";fs.writeFileSync(${JSON.stringify(comboCfgPath)},JSON.stringify(c));fs.writeFileSync(${JSON.stringify(comboCgPath)},"{bad")'`,
        budgetMs: 5000,
      }],
    });
    writeJson(path.join(comboWeakWs, 'baseline.json'), JSON.parse(fs.readFileSync(comboCfgPath, 'utf8')));
    writeJson(comboCgPath, { version: 1, gates: [{ id: 'CHG:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }] });
    fs.mkdirSync(path.dirname(comboRecPath), { recursive: true });
    fs.writeFileSync(comboRecPath, '{"prior":"combo-keep"}\n', 'utf8');
    const comboRun = runCli(RUN_GATES, ['--repo', repo, '--workspace', comboWeakWs, '--change-gates', comboCgPath, '--quiet']);
    assert.equal(comboRun.status, 2, 'simultaneous receiptPath + change-gates mutation must NOT clobber exit 2');
    assert.equal(comboRun.json.gate_weakening.detected, true);
    assert.equal(fs.readFileSync(comboRecPath, 'utf8'), '{"prior":"combo-keep"}\n');

    // 16c. Backslash-escaped and case-folded .gitignore negations & case-folded force-tracked ephemeral files rejected
    for (const bypassNeg of ['!secret\\.local\\.json\n', '!secret.LOCAL.json\n', '!RUNTIME/a.json\n']) {
      fs.writeFileSync(path.join(altV2Repo, '.trust-gates/.gitignore'), `${V2_GI}${bypassNeg}`, 'utf8');
      assert.equal(runCli(INSPECT_SETUP, ['--repo', altV2Repo, '--target-ref', V2_REF]).json.state, 'broken', `inspect-setup must reject ${bypassNeg.trim()}`);
      assert.equal(runCli(GATE_CHECK, ['--repo', altV2Repo]).status, 2, `gate-check must reject ${bypassNeg.trim()}`);
    }
    git(altV2Repo, ['checkout', '--', '.trust-gates/.gitignore']);
    fs.writeFileSync(path.join(altV2Repo, '.trust-gates/secret.LOCAL.json'), '{}', 'utf8');
    git(altV2Repo, ['add', '-f', '.trust-gates/secret.LOCAL.json']);
    assert.equal(runCli(INSPECT_SETUP, ['--repo', altV2Repo, '--target-ref', V2_REF]).json.state, 'broken');
    assert.equal(runCli(GATE_CHECK, ['--repo', altV2Repo]).status, 1);
    git(altV2Repo, ['rm', '-f', '.trust-gates/secret.LOCAL.json']);

    // 16d. External linked-worktree relative --change-gates runtime/cg.json resolves into worktree runtimeDir
    writeJson(path.join(wt3Info.externalDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/wt3', receiptPath: 'runtime/wt-cg-rec.json', gates: [],
    });
    writeJson(path.join(wt3Info.runtimeDir, 'wt-cg.json'), {
      version: 1, gates: [{ id: 'CHG:wt', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const wtCgRun = runCli(RUN_GATES, ['--repo', wt3Linked, '--external', '--change-gates', 'runtime/wt-cg.json', '--quiet'], { env: wt3Env });
    assert.equal(wtCgRun.status, 0, wtCgRun.stderr);
    assert.equal(wtCgRun.json.overall_status, 'passed');
    assert.equal(wtCgRun.json.change_gates[0].id, 'CHG:wt');

    // 16e. Untouched byte-identical invalid committed .trust-gates/.gitignore gives exit 1 (config_error, gate_weakening: false)
    const untouchedBadGi = initRepo(path.join(root, 'untouched-bad-gi'), {
      '.trust-gates/.gitignore': `${V2_GI}!foo.*\n`,
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
    });
    const badGiChk = runCli(GATE_CHECK, ['--repo', untouchedBadGi]);
    assert.equal(badGiChk.status, 1);
    assert.equal(badGiChk.json.gate_weakening.detected, false);
    assert.match(badGiChk.json.config_error, /negating|effectively ignore/i);
  });

  it('fails closed on stale/malformed .git gitfiles and corrupt .git directories across setup discovery and external containment (issue #20)', () => {
    const root = makeTempDir('tg-broken-git-');
    const tgHome = path.join(root, 'tg-home');
    fs.mkdirSync(tgHome, { recursive: true });
    const env = { TRUST_GATES_HOME: tgHome, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' };

    // 1. Clean non-Git directory fails closed with Not a Git work-tree (not corrupt metadata),
    //    while intact Git repo and intact linked worktree preserve repoId/repoKey/worktreeKey.
    const plainDir = path.join(root, 'plain-non-git');
    fs.mkdirSync(plainDir, { recursive: true });
    const plainInsp = runCli(INSPECT_SETUP, ['--repo', plainDir], { env });
    assert.equal(plainInsp.status, 1);
    assert.equal(plainInsp.json.state, 'broken');
    assert.ok(plainInsp.json.reasons.some(r => /Not a Git work-tree/i.test(r)), plainInsp.json.reasons.join('; '));
    assert.ok(!plainInsp.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), plainInsp.json.reasons.join('; '));
    assert.throws(() => detectRepoIdentity(fs.realpathSync(plainDir)), /Not a Git work-tree/i);

    const validRepo = initRepo(path.join(root, 'valid-repo'), { 'README.md': '# valid\n' });
    git(validRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/issue20-demo.git']);
    const validWt = path.join(root, 'valid-wt');
    git(validRepo, ['worktree', 'add', '-b', 'wt-branch', validWt]);
    const validMainInsp = runCli(INSPECT_SETUP, ['--repo', validRepo, '--external'], { env });
    assert.equal(validMainInsp.status, 0, validMainInsp.stderr);
    assert.equal(validMainInsp.json.state, 'uninitialized');
    assert.equal(validMainInsp.json.external.repoId, 'github.com/example-org/issue20-demo');
    assert.equal(validMainInsp.json.external.isLinkedWorktree, false);
    const validWtInsp = runCli(INSPECT_SETUP, ['--repo', validWt, '--external'], { env });
    assert.equal(validWtInsp.status, 0, validWtInsp.stderr);
    assert.equal(validWtInsp.json.state, 'uninitialized');
    assert.equal(validWtInsp.json.external.repoId, 'github.com/example-org/issue20-demo');
    assert.equal(validWtInsp.json.external.repoKey, validMainInsp.json.external.repoKey);
    assert.equal(validWtInsp.json.external.isLinkedWorktree, true);
    assert.ok(validWtInsp.json.external.worktreeKey);

    // 2. Stale/dangling .git gitfile (moved/deleted primary worktree) + nested subdirectory fail closed in both modes
    const staleWt = path.join(root, 'stale-wt');
    const staleSub = path.join(staleWt, 'src/nested');
    fs.mkdirSync(staleSub, { recursive: true });
    fs.writeFileSync(path.join(staleWt, '.git'), `gitdir: ${path.join(root, 'deleted-main/.git/worktrees/stale-wt')}\n`, 'utf8');
    for (const target of [staleWt, staleSub]) {
      for (const extraArgs of [[], ['--external']]) {
        const res = runCli(INSPECT_SETUP, ['--repo', target, ...extraArgs], { env });
        assert.equal(res.status, 1);
        assert.equal(res.json.state, 'broken');
        assert.ok(
          res.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r) && /not a git repository|gitfile does not point to a valid repository|git rev-parse/i.test(r)),
          res.json.reasons.join('; ')
        );
      }
      const gcRes = runCli(GATE_CHECK, ['--repo', target], { env });
      assert.equal(gcRes.status, 1);
      assert.match(gcRes.json.error, /Corrupt or unreadable Git metadata/i);
    }
    assert.throws(() => detectRepoIdentity(fs.realpathSync(staleWt)), /Corrupt or unreadable Git metadata/i);

    // 3. Malformed .git gitfile fails closed
    const badGitfile = path.join(root, 'malformed-gitfile');
    fs.mkdirSync(badGitfile, { recursive: true });
    fs.writeFileSync(path.join(badGitfile, '.git'), 'not-a-valid-gitfile\n', 'utf8');
    const badRes = runCli(INSPECT_SETUP, ['--repo', badGitfile, '--external'], { env });
    assert.equal(badRes.status, 1);
    assert.equal(badRes.json.state, 'broken');
    assert.ok(badRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), badRes.json.reasons.join('; '));
    assert.throws(() => detectRepoIdentity(fs.realpathSync(badGitfile)), /Corrupt or unreadable Git metadata/i);

    // 4. Corrupt/empty .git/ directory (missing HEAD) + nested subdirectory fail closed in both modes
    const emptyGitDir = path.join(root, 'empty-git-dir');
    const emptyGitSub = path.join(emptyGitDir, 'pkg');
    fs.mkdirSync(path.join(emptyGitDir, '.git'), { recursive: true });
    fs.mkdirSync(emptyGitSub, { recursive: true });
    for (const target of [emptyGitDir, emptyGitSub]) {
      for (const extraArgs of [[], ['--external']]) {
        const res = runCli(INSPECT_SETUP, ['--repo', target, ...extraArgs], { env });
        assert.equal(res.status, 1);
        assert.equal(res.json.state, 'broken');
        assert.ok(res.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), res.json.reasons.join('; '));
      }
    }
    assert.throws(() => detectRepoIdentity(fs.realpathSync(emptyGitDir)), /Corrupt or unreadable Git metadata/i);

    // 5. Corrupt .git/ with invalid HEAD fails closed
    const corruptHeadDir = path.join(root, 'corrupt-head-dir');
    fs.mkdirSync(path.join(corruptHeadDir, '.git/objects'), { recursive: true });
    fs.mkdirSync(path.join(corruptHeadDir, '.git/refs'), { recursive: true });
    fs.writeFileSync(path.join(corruptHeadDir, '.git/HEAD'), 'garbage\n', 'utf8');
    const corruptHeadRes = runCli(INSPECT_SETUP, ['--repo', corruptHeadDir], { env });
    assert.equal(corruptHeadRes.status, 1);
    assert.equal(corruptHeadRes.json.state, 'broken');
    assert.ok(corruptHeadRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), corruptHeadRes.json.reasons.join('; '));

    // 6. Dangling .git symlink fails closed on POSIX
    if (process.platform !== 'win32') {
      const symGitDir = path.join(root, 'dangling-sym-git');
      fs.mkdirSync(symGitDir, { recursive: true });
      fs.symlinkSync(path.join(root, 'missing-git-target'), path.join(symGitDir, '.git'));
      const symRes = runCli(INSPECT_SETUP, ['--repo', symGitDir, '--external'], { env });
      assert.equal(symRes.status, 1);
      assert.equal(symRes.json.state, 'broken');
      assert.ok(symRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), symRes.json.reasons.join('; '));
    }

    // 7. External workspace placed under broken .git/ or stale .git gitfile fails closed on containment check
    const brokenExtHolder = path.join(root, 'broken-ext-holder');
    fs.mkdirSync(path.join(brokenExtHolder, '.git'), { recursive: true });
    const extUnderBroken = path.join(brokenExtHolder, 'ext-ws');
    fs.mkdirSync(extUnderBroken, { recursive: true });
    const unsafeExtInsp = runCli(INSPECT_SETUP, ['--repo', validRepo, '--workspace', extUnderBroken], { env });
    assert.equal(unsafeExtInsp.status, 1);
    assert.equal(unsafeExtInsp.json.state, 'broken');
    assert.equal(unsafeExtInsp.json.external.safety.safe, false);
    assert.match(unsafeExtInsp.json.external.safety.reason, /corrupt or unreadable Git metadata/i);
    const unsafeExtGc = runCli(GATE_CHECK, ['--repo', validRepo, '--workspace', extUnderBroken], { env });
    assert.equal(unsafeExtGc.status, 1);
    assert.match(unsafeExtGc.json.error, /corrupt or unreadable Git metadata/i);

    const extUnderStale = path.join(staleWt, 'ext-ws');
    fs.mkdirSync(extUnderStale, { recursive: true });
    const unsafeStaleExt = runCli(INSPECT_SETUP, ['--repo', validRepo, '--workspace', extUnderStale], { env });
    assert.equal(unsafeStaleExt.status, 1);
    assert.equal(unsafeStaleExt.json.state, 'broken');
    assert.equal(unsafeStaleExt.json.external.safety.safe, false);

    // 8. Broken .git/ or dangling .git symlink nested inside a VALID enclosing Git repo must fail closed (never inherit parent)
    const outerRepo = initRepo(path.join(root, 'outer-valid-repo'), { 'README.md': '# outer\n' });
    const validSub = path.join(outerRepo, 'packages/app');
    fs.mkdirSync(validSub, { recursive: true });
    const validSubRes = runCli(INSPECT_SETUP, ['--repo', validSub], { env });
    assert.equal(validSubRes.status, 0, validSubRes.stderr);
    assert.equal(validSubRes.json.state, 'uninitialized');

    const validNestedRepo = initRepo(path.join(outerRepo, 'nested-valid'), { 'README.md': '# nested\n' });
    const validNestedRes = runCli(INSPECT_SETUP, ['--repo', validNestedRepo], { env });
    assert.equal(validNestedRes.status, 0, validNestedRes.stderr);
    assert.equal(validNestedRes.json.state, 'uninitialized');

    const nestedEmptyGit = path.join(outerRepo, 'nested-empty-git');
    const nestedEmptySub = path.join(nestedEmptyGit, 'src');
    fs.mkdirSync(path.join(nestedEmptyGit, '.git'), { recursive: true });
    fs.mkdirSync(nestedEmptySub, { recursive: true });
    for (const target of [nestedEmptyGit, nestedEmptySub]) {
      const res = runCli(INSPECT_SETUP, ['--repo', target], { env });
      assert.equal(res.status, 1);
      assert.equal(res.json.state, 'broken');
      assert.ok(res.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r) && /parent repository/i.test(r)), res.json.reasons.join('; '));
      const gcRes = runCli(GATE_CHECK, ['--repo', target], { env });
      assert.equal(gcRes.status, 1);
      assert.match(gcRes.json.error, /Corrupt or unreadable Git metadata/i);
    }

    const nestedCorruptHead = path.join(outerRepo, 'nested-corrupt-head');
    fs.mkdirSync(path.join(nestedCorruptHead, '.git/objects'), { recursive: true });
    fs.mkdirSync(path.join(nestedCorruptHead, '.git/refs'), { recursive: true });
    fs.writeFileSync(path.join(nestedCorruptHead, '.git/HEAD'), 'garbage\n', 'utf8');
    const nestedCorruptRes = runCli(INSPECT_SETUP, ['--repo', nestedCorruptHead, '--external'], { env });
    assert.equal(nestedCorruptRes.status, 1);
    assert.equal(nestedCorruptRes.json.state, 'broken');
    assert.ok(nestedCorruptRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), nestedCorruptRes.json.reasons.join('; '));

    if (process.platform !== 'win32') {
      const nestedSymGit = path.join(outerRepo, 'nested-dangling-sym');
      const nestedSymSrc = path.join(nestedSymGit, 'src');
      fs.mkdirSync(nestedSymSrc, { recursive: true });
      fs.symlinkSync(path.join(root, 'missing-nested-git'), path.join(nestedSymGit, '.git'));
      const nestedSymRes = runCli(INSPECT_SETUP, ['--repo', nestedSymSrc], { env });
      assert.equal(nestedSymRes.status, 1);
      assert.equal(nestedSymRes.json.state, 'broken');
      assert.ok(nestedSymRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), nestedSymRes.json.reasons.join('; '));
    }

    const extUnderNestedBroken = path.join(nestedEmptyGit, 'ext-ws');
    fs.mkdirSync(extUnderNestedBroken, { recursive: true });
    const unsafeNestedExt = runCli(INSPECT_SETUP, ['--repo', validRepo, '--workspace', extUnderNestedBroken], { env });
    assert.equal(unsafeNestedExt.status, 1);
    assert.equal(unsafeNestedExt.json.state, 'broken');
    assert.equal(unsafeNestedExt.json.external.safety.safe, false);
    assert.match(unsafeNestedExt.json.external.safety.reason, /corrupt or unreadable Git metadata/i);

    if (process.platform !== 'win32') {
      const outerTrailingSpace = initRepo(path.join(root, 'outer-space '), { 'README.md': '# space\n' });
      const spaceValidInsp = runCli(INSPECT_SETUP, ['--repo', outerTrailingSpace], { env });
      assert.equal(spaceValidInsp.status, 0, spaceValidInsp.stderr);
      assert.equal(spaceValidInsp.json.state, 'uninitialized');
      const spaceNestedBroken = path.join(outerTrailingSpace, 'nested-empty');
      const spaceExtWs = path.join(spaceNestedBroken, 'ext-ws');
      fs.mkdirSync(path.join(spaceNestedBroken, '.git'), { recursive: true });
      fs.mkdirSync(spaceExtWs, { recursive: true });
      const spaceUnsafeExt = runCli(INSPECT_SETUP, ['--repo', validRepo, '--workspace', spaceExtWs], { env });
      assert.equal(spaceUnsafeExt.status, 1);
      assert.equal(spaceUnsafeExt.json.state, 'broken');
      assert.equal(spaceUnsafeExt.json.external.safety.safe, false);
      assert.match(spaceUnsafeExt.json.external.safety.reason, /corrupt or unreadable Git metadata/i);
    }

    // 9. Non-English locale and leaked GIT_DIR/GIT_WORK_TREE env vars do not break discovery or mask broken .git
    const hostileEnv = {
      ...env,
      LC_ALL: 'zh_CN.UTF-8',
      LANG: 'zh_CN.UTF-8',
      LANGUAGE: 'zh_CN',
      GIT_DIR: path.join(validRepo, '.git'),
      GIT_WORK_TREE: validRepo,
    };
    const hostileEmpty = runCli(INSPECT_SETUP, ['--repo', emptyGitDir], { env: hostileEnv });
    assert.equal(hostileEmpty.status, 1);
    assert.equal(hostileEmpty.json.state, 'broken');
    assert.ok(hostileEmpty.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), hostileEmpty.json.reasons.join('; '));
    const hostilePlain = runCli(INSPECT_SETUP, ['--repo', plainDir], { env: hostileEnv });
    assert.equal(hostilePlain.status, 1);
    assert.equal(hostilePlain.json.state, 'broken');
    assert.ok(hostilePlain.json.reasons.some(r => /Not a Git work-tree/i.test(r)), hostilePlain.json.reasons.join('; '));

    // 10. ..-prefixed directory under a valid enclosing Git repo must NOT bypass findInterveningDotGitMarker
    const dotDotBroken = path.join(outerRepo, '..broken');
    const dotDotSub = path.join(dotDotBroken, 'src');
    fs.mkdirSync(path.join(dotDotBroken, '.git'), { recursive: true });
    fs.mkdirSync(dotDotSub, { recursive: true });
    for (const target of [dotDotBroken, dotDotSub]) {
      const res = runCli(INSPECT_SETUP, ['--repo', target], { env });
      assert.equal(res.status, 1);
      assert.equal(res.json.state, 'broken');
      assert.ok(res.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r) && /parent repository/i.test(r)), res.json.reasons.join('; '));
    }
    const dotDotWs = path.join(dotDotBroken, 'ext-ws-nonexistent/child');
    const dotDotWsRes = runCli(INSPECT_SETUP, ['--repo', validRepo, '--workspace', dotDotWs], { env });
    assert.equal(dotDotWsRes.status, 1);
    assert.equal(dotDotWsRes.json.state, 'broken');
    assert.equal(dotDotWsRes.json.external.safety.safe, false);
    assert.match(dotDotWsRes.json.external.safety.reason, /corrupt or unreadable Git metadata/i);

    // 11. Non-existent --workspace nested beneath broken .git/ (without pre-creating workspace dir) still fails closed
    const nonExistUnderBroken = path.join(brokenExtHolder, 'does-not-exist/deep/ws');
    const nonExistWsRes = runCli(INSPECT_SETUP, ['--repo', validRepo, '--workspace', nonExistUnderBroken], { env });
    assert.equal(nonExistWsRes.status, 1);
    assert.equal(nonExistWsRes.json.state, 'broken');
    assert.equal(nonExistWsRes.json.external.safety.safe, false);
    assert.match(nonExistWsRes.json.external.safety.reason, /corrupt or unreadable Git metadata/i);

    // 12. Symlinked target directory pointing into a subtree with a corrupt .git/ still reports corrupt metadata (POSIX)
    if (process.platform !== 'win32') {
      const symHolder = path.join(root, 'sym-holder');
      fs.mkdirSync(symHolder, { recursive: true });
      const symToBrokenSub = path.join(symHolder, 'link-to-empty-sub');
      fs.symlinkSync(emptyGitSub, symToBrokenSub);
      const symSubRes = runCli(INSPECT_SETUP, ['--repo', symToBrokenSub], { env });
      assert.equal(symSubRes.status, 1);
      assert.equal(symSubRes.json.state, 'broken');
      assert.ok(symSubRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), symSubRes.json.reasons.join('; '));
      assert.throws(() => detectRepoIdentity(symToBrokenSub), /Corrupt or unreadable Git metadata/i);
    }

    // 13. Valid bare repo -> Not a Git work-tree; corrupt bare repo -> Corrupt metadata; .git dir itself -> fail closed
    const validBare = path.join(root, 'valid-bare.git');
    fs.mkdirSync(validBare, { recursive: true });
    git(validBare, ['init', '--bare']);
    const bareRes = runCli(INSPECT_SETUP, ['--repo', validBare], { env });
    assert.equal(bareRes.status, 1);
    assert.equal(bareRes.json.state, 'broken');
    assert.ok(bareRes.json.reasons.some(r => /Not a Git work-tree/i.test(r)), bareRes.json.reasons.join('; '));

    const corruptBare = path.join(root, 'corrupt-bare.git');
    fs.mkdirSync(path.join(corruptBare, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(corruptBare, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(corruptBare, 'HEAD'), 'garbage\n', 'utf8');
    const corruptBareRes = runCli(INSPECT_SETUP, ['--repo', corruptBare], { env });
    assert.equal(corruptBareRes.status, 1);
    assert.equal(corruptBareRes.json.state, 'broken');
    assert.ok(corruptBareRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), corruptBareRes.json.reasons.join('; '));

    const dotGitAsRepo = runCli(INSPECT_SETUP, ['--repo', path.join(validRepo, '.git')], { env });
    assert.equal(dotGitAsRepo.status, 1);
    assert.equal(dotGitAsRepo.json.state, 'broken');
    assert.ok(dotGitAsRepo.json.reasons.some(r => /Not a Git work-tree/i.test(r)), dotGitAsRepo.json.reasons.join('; '));

    const unrelatedDotGitWs = runCli(INSPECT_SETUP, ['--repo', validRepo, '--workspace', path.join(outerRepo, '.git')], { env });
    assert.equal(unrelatedDotGitWs.status, 1);
    assert.equal(unrelatedDotGitWs.json.state, 'broken');
    assert.equal(unrelatedDotGitWs.json.external.safety.safe, false);

    // 14. Sparse/null/undefined-key programmatic env works without breaking Git execution
    const sparseRes = inspectSetup({ repoDir: validRepo, external: true, env });
    assert.equal(sparseRes.state, 'uninitialized');
    assert.equal(sparseRes.external.repoId, 'github.com/example-org/issue20-demo');
    const nullEnv = buildSanitizedGitEnv(null);
    assert.ok(Object.keys(nullEnv).some(k => k.toUpperCase() === 'PATH'));
    const undefPathEnv = buildSanitizedGitEnv({ TRUST_GATES_HOME: tgHome, PATH: undefined });
    assert.ok(Object.keys(undefPathEnv).some(k => k.toUpperCase() === 'PATH' && undefPathEnv[k]));
    const emptyPathEnv = buildSanitizedGitEnv({ TRUST_GATES_HOME: tgHome, PATH: '' });
    assert.equal(emptyPathEnv.PATH, '');

    // 15. Nested corrupt bare repo inside a valid enclosing Git repo & symlinked objects/refs must fail closed
    const nestedCorruptBare = path.join(outerRepo, 'nested-corrupt-bare.git');
    fs.mkdirSync(path.join(nestedCorruptBare, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(nestedCorruptBare, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(nestedCorruptBare, 'HEAD'), 'garbage\n', 'utf8');
    const nestedBareRes = runCli(INSPECT_SETUP, ['--repo', nestedCorruptBare], { env });
    assert.equal(nestedBareRes.status, 1);
    assert.equal(nestedBareRes.json.state, 'broken');
    assert.ok(nestedBareRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r) && /parent repository/i.test(r)), nestedBareRes.json.reasons.join('; '));
    const nestedBareWs = runCli(INSPECT_SETUP, ['--repo', validRepo, '--workspace', path.join(nestedCorruptBare, 'ws')], { env });
    assert.equal(nestedBareWs.status, 1);
    assert.equal(nestedBareWs.json.state, 'broken');
    assert.equal(nestedBareWs.json.external.safety.safe, false);

    if (process.platform !== 'win32') {
      const symBare = path.join(root, 'sym-corrupt-bare.git');
      const realObjs = path.join(root, 'real-bare-objects');
      const realRefs = path.join(root, 'real-bare-refs');
      fs.mkdirSync(symBare, { recursive: true });
      fs.mkdirSync(realObjs, { recursive: true });
      fs.mkdirSync(realRefs, { recursive: true });
      fs.symlinkSync(realObjs, path.join(symBare, 'objects'));
      fs.symlinkSync(realRefs, path.join(symBare, 'refs'));
      fs.writeFileSync(path.join(symBare, 'HEAD'), 'garbage\n', 'utf8');
      const symBareRes = runCli(INSPECT_SETUP, ['--repo', symBare], { env });
      assert.equal(symBareRes.status, 1);
      assert.equal(symBareRes.json.state, 'broken');
      assert.ok(symBareRes.json.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), symBareRes.json.reasons.join('; '));
    }

    // 16. EACCES permission failures on repo dirs, .git dir, .git/HEAD, .git/config, .git gitfile,
    //     sandbox-blocked linked-worktree targets, and external containment propagate as state: 'blocked' (POSIX non-root)
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const restoreModes = [];
      const lock = (p, mode, restore = 0o755) => {
        fs.chmodSync(p, mode);
        restoreModes.push([p, restore]);
      };
      try {
        const noAccessRepo = path.join(root, 'no-access-repo');
        const noAccessChild = path.join(noAccessRepo, 'sub');
        fs.mkdirSync(noAccessChild, { recursive: true });
        lock(noAccessRepo, 0o000);
        const blockedRepo = inspectSetup({ repoDir: noAccessChild, env });
        assert.equal(blockedRepo.state, 'blocked');
        assert.equal(blockedRepo.sandboxBlocked, true);

        const noAccessExtParent = path.join(root, 'no-access-ext-parent');
        const noAccessExtWs = path.join(noAccessExtParent, 'ws');
        fs.mkdirSync(noAccessExtWs, { recursive: true });
        lock(noAccessExtParent, 0o000);
        const blockedExt = inspectSetup({ repoDir: validRepo, workspaceDir: noAccessExtWs, env });
        assert.equal(blockedExt.state, 'blocked');
        assert.equal(blockedExt.external.safety.sandboxBlocked, true);

        // Mode 0000 .git directory itself (standalone and nested inside outerRepo)
        const lockedDotGitRepo = initRepo(path.join(root, 'locked-dotgit'), { 'README.md': '# locked\n' });
        lock(path.join(lockedDotGitRepo, '.git'), 0o000);
        const blockedDotGit = inspectSetup({ repoDir: lockedDotGitRepo, env });
        assert.equal(blockedDotGit.state, 'blocked');
        assert.equal(blockedDotGit.sandboxBlocked, true);

        const nestedLockedDotGit = path.join(outerRepo, 'nested-locked-dotgit');
        fs.mkdirSync(path.join(nestedLockedDotGit, '.git'), { recursive: true });
        lock(path.join(nestedLockedDotGit, '.git'), 0o000);
        const blockedNestedDotGit = inspectSetup({ repoDir: nestedLockedDotGit, env });
        assert.equal(blockedNestedDotGit.state, 'blocked');
        assert.equal(blockedNestedDotGit.sandboxBlocked, true);

        // Mode 0000 .git/HEAD
        const lockedHeadRepo = initRepo(path.join(root, 'locked-head'), { 'README.md': '# head\n' });
        lock(path.join(lockedHeadRepo, '.git/HEAD'), 0o000, 0o644);
        const blockedHead = inspectSetup({ repoDir: lockedHeadRepo, env });
        assert.equal(blockedHead.state, 'blocked');
        assert.equal(blockedHead.sandboxBlocked, true);

        // Mode 0000 .git/config
        const lockedCfgRepo = initRepo(path.join(root, 'locked-config'), { 'README.md': '# cfg\n' });
        lock(path.join(lockedCfgRepo, '.git/config'), 0o000, 0o644);
        const blockedCfg = inspectSetup({ repoDir: lockedCfgRepo, env });
        assert.equal(blockedCfg.state, 'blocked');
        assert.equal(blockedCfg.sandboxBlocked, true);

        // Mode 0000 .git gitfile
        const lockedGitfile = path.join(root, 'locked-gitfile');
        fs.mkdirSync(lockedGitfile, { recursive: true });
        fs.writeFileSync(path.join(lockedGitfile, '.git'), `gitdir: ${path.join(validRepo, '.git')}\n`, 'utf8');
        lock(path.join(lockedGitfile, '.git'), 0o000, 0o644);
        const blockedGitfile = inspectSetup({ repoDir: lockedGitfile, env });
        assert.equal(blockedGitfile.state, 'blocked');
        assert.equal(blockedGitfile.sandboxBlocked, true);

        // Readable .git gitfile pointing to a sandbox-blocked (mode 0000) worktree parent
        const blockedMainHolder = path.join(root, 'blocked-main-holder');
        const blockedMainGitdir = path.join(blockedMainHolder, '.git/worktrees/sb-wt');
        fs.mkdirSync(blockedMainGitdir, { recursive: true });
        const sbWt = path.join(root, 'sb-wt');
        fs.mkdirSync(sbWt, { recursive: true });
        fs.writeFileSync(path.join(sbWt, '.git'), `gitdir: ${blockedMainGitdir}\n`, 'utf8');
        lock(blockedMainHolder, 0o000);
        const blockedWt = inspectSetup({ repoDir: sbWt, env });
        assert.equal(blockedWt.state, 'blocked');
        assert.equal(blockedWt.sandboxBlocked, true);
        // Verify both Git 2.48+ Linux and legacy macOS gitfile stderr formats directly across platforms
        assert.equal(
          isGitPermissionFailure({ stderr: `fatal: gitfile does not point to a valid repository: ${path.join(sbWt, '.git')}\n` }, sbWt),
          true
        );
        assert.equal(
          isGitPermissionFailure({ stderr: `fatal: gitfile does not point to a valid repository: ${path.join(staleWt, '.git')}\n` }, staleWt),
          false
        );
      } finally {
        for (const [p, mode] of restoreModes.reverse()) {
          try { fs.chmodSync(p, mode); } catch {}
        }
      }
    }
  });

  it('wraps per-gate stderr logs in GitHub Actions ::group::/::endgroup:: markers only when GITHUB_ACTIONS=true and not --quiet', () => {
    const root = makeTempDir('tg-gh-groups-');
    const V2_REF = 'a'.repeat(40);
    const repo = initRepo(path.join(root, 'repo'), {
      '.trust-gates/.gitignore': '*.local.*\nruntime/\n',
      '.trust-gates/config.json': JSON.stringify({
        version: 2,
        ref: V2_REF,
        receiptPath: null,
        gates: [
          { id: 'L0:no-newline', command: 'node -e "process.stdout.write(\'hello-no-nl\')"', budgetMs: 5000 },
          { id: 'L1:ok', command: 'node -e "console.log(\'second-gate-ok\')"', budgetMs: 5000 },
        ],
      }, null, 2),
    });

    // Under GITHUB_ACTIONS=true (default streaming), stderr wraps each gate cleanly and stdout stays pure JSON
    const ghRun = runCli(RUN_GATES, ['--repo', repo], { env: { GITHUB_ACTIONS: 'true' } });
    assert.equal(ghRun.status, 0, ghRun.stderr);
    assert.equal(ghRun.json.overall_status, 'passed');
    assert.match(ghRun.stderr, /^::group::\[trust-gates\] L0:no-newline:/m);
    assert.match(ghRun.stderr, /hello-no-nl\n::endgroup::\n/);
    assert.match(ghRun.stderr, /^::group::\[trust-gates\] L1:ok:/m);
    assert.match(ghRun.stderr, /second-gate-ok\n::endgroup::\n/);
    assert.ok(!ghRun.stdout.includes('::group::'), 'stdout must remain a clean JSON receipt');

    // Under --quiet, no group markers are emitted even when GITHUB_ACTIONS=true
    const quietRun = runCli(RUN_GATES, ['--repo', repo, '--quiet'], { env: { GITHUB_ACTIONS: 'true' } });
    assert.equal(quietRun.status, 0, quietRun.stderr);
    assert.equal(quietRun.stderr, '');

    // Outside GitHub Actions (GITHUB_ACTIONS unset), standard banner is emitted without ::group::
    const localRun = runCli(RUN_GATES, ['--repo', repo], { env: { GITHUB_ACTIONS: '' } });
    assert.equal(localRun.status, 0, localRun.stderr);
    assert.ok(!localRun.stderr.includes('::group::'));
    assert.match(localRun.stderr, /=== \[trust-gates\] Running L0:no-newline:/);
  });

  it('conforms to all shared canonical repoId & repoKey vectors and external schema regexes (D4)', () => {
    const vectorsPath = path.join(REPO_ROOT, 'tests/fixtures/repo-id-vectors.json');
    const vectors = JSON.parse(fs.readFileSync(vectorsPath, 'utf8'));
    assert.equal(vectors.valid.length, 17);
    assert.equal(vectors.invalid.length, 28);

    const extSchemaPath = path.join(REPO_ROOT, 'skills/trust-gates/assets/templates/trust-gates.external.schema.json');
    const extSchema = JSON.parse(fs.readFileSync(extSchemaPath, 'utf8'));
    const repoIdDef = extSchema.$defs.repoId;
    const matchesSchemaRepoId = (val) => {
      if (typeof val !== 'string') return false;
      return repoIdDef.anyOf.some((branch) => {
        if (!new RegExp(branch.pattern).test(val)) return false;
        if (branch.not?.anyOf?.some(rule => new RegExp(rule.pattern).test(val))) return false;
        return true;
      });
    };

    for (const entry of vectors.valid) {
      const normalized = normalizeRepoId(entry.input);
      assert.equal(normalized, entry.expected, `valid input failed: ${JSON.stringify(entry.input)}`);
      assert.equal(normalizeRepoId(entry.expected), entry.expected, `expected repoId not idempotent: ${entry.expected}`);
      assert.equal(deriveRepoKey(normalized), entry.expectedRepoKey, `repoKey mismatch for ${entry.expected}`);
      assert.equal(matchesSchemaRepoId(entry.expected), true, `external schema rejected canonical repoId: ${entry.expected}`);
    }

    for (const invalidInput of vectors.invalid) {
      assert.equal(normalizeRepoId(invalidInput), null, `invalid input unexpectedly accepted: ${JSON.stringify(invalidInput)}`);
      assert.equal(matchesSchemaRepoId(invalidInput), false, `external schema accepted invalid repoId: ${JSON.stringify(invalidInput)}`);
    }

    // Additional edge-case parity: URL-scheme single-letter host:port, default-port single-letter host, local* hosts, IPv6, root Windows drive
    for (const rejectedUrl of [
      'https://a:8080/org/repo.git',
      'ssh://git@a:2222/org/repo.git',
      'https://C:8443/org/repo.git',
      'https://[::1]:8443/org/repo.git',
      'local:C:/',
    ]) {
      assert.equal(normalizeRepoId(rejectedUrl), null, `expected null for ${rejectedUrl}`);
      assert.equal(matchesSchemaRepoId(rejectedUrl), false, `expected schema rejection for ${rejectedUrl}`);
    }
    for (const [input, expected] of [
      ['https://a/org/repo.git', 'a/org/repo'],
      ['https://a:443/org/repo.git', 'a/org/repo'],
      ['localhost/org/repo', 'localhost/org/repo'],
      ['localhost:3000/org/repo', 'localhost:3000/org/repo'],
      ['local.example.com/org/repo', 'local.example.com/org/repo'],
    ]) {
      assert.equal(normalizeRepoId(input), expected, `unexpected normalization for ${input}`);
      assert.equal(normalizeRepoId(expected), expected, `expected idempotency for ${expected}`);
      assert.equal(matchesSchemaRepoId(expected), true, `expected schema acceptance for ${expected}`);
    }
  });

  it('fails closed on ambiguous multi-remote external execution while supporting single-binding disambiguation (X6)', () => {
    const root = makeTempDir('tg-multi-remote-');
    const repo = initRepo(path.join(root, 'multi-repo'), { 'README.md': '# multi\n' });
    git(repo, ['remote', 'add', 'origin', 'https://github.com/fork-user/multi-demo.git']);
    git(repo, ['remote', 'add', 'upstream', 'https://github.com/canonical-org/multi-demo.git']);
    const tgHome = path.join(root, 'tg-home');
    const env = { TRUST_GATES_HOME: tgHome, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' };

    const originRepoId = 'github.com/fork-user/multi-demo';
    const upstreamRepoId = 'github.com/canonical-org/multi-demo';
    const originExtDir = path.join(tgHome, 'projects', deriveRepoKey(originRepoId));
    const upstreamExtDir = path.join(tgHome, 'projects', deriveRepoKey(upstreamRepoId));

    // 1. Zero existing bindings: execution fails closed; inspect-setup reports uninitialized + remoteAmbiguous
    const gcZero = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env });
    assert.equal(gcZero.status, 1);
    assert.match(gcZero.json.error, /ambiguous_remote/i);
    assert.match(gcZero.json.error, /--remote.*--workspace/i);

    const runZero = runCli(RUN_GATES, ['--repo', repo, '--external', '--quiet'], { env });
    assert.equal(runZero.status, 1);
    assert.equal(runZero.json.overall_status, 'failed');
    assert.match(runZero.json.error, /ambiguous_remote/i);

    const inspZeroExt = runCli(INSPECT_SETUP, ['--repo', repo, '--external', '--target-ref', V2_REF], { env });
    assert.equal(inspZeroExt.status, 0, inspZeroExt.stderr);
    assert.equal(inspZeroExt.json.state, 'uninitialized');
    assert.equal(inspZeroExt.json.external.remoteAmbiguous, true);
    assert.deepEqual(new Set(inspZeroExt.json.external.candidateRepoIds), new Set([originRepoId, upstreamRepoId]));

    // 2. Single existing binding on origin: keeps existing origin-keyed workspaces working seamlessly
    writeJson(path.join(originExtDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: originRepoId, receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const inspOrigin = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF], { env });
    assert.equal(inspOrigin.status, 0, inspOrigin.stderr);
    assert.equal(inspOrigin.json.activeMode, 'external');
    assert.equal(inspOrigin.json.state, 'up-to-date');
    assert.equal(inspOrigin.json.external.repoId, originRepoId);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--external'], { env }).status, 0);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--external', '--quiet'], { env }).status, 0);

    // 3. Single existing binding on non-origin remote (upstream): disambiguates cleanly in inspect-setup, gate-check, run-gates
    fs.rmSync(originExtDir, { recursive: true, force: true });
    writeJson(path.join(upstreamExtDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: upstreamRepoId, receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const inspUpstreamAuto = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF], { env });
    assert.equal(inspUpstreamAuto.status, 0, inspUpstreamAuto.stderr);
    assert.equal(inspUpstreamAuto.json.activeMode, 'external');
    assert.equal(inspUpstreamAuto.json.state, 'up-to-date');
    assert.equal(inspUpstreamAuto.json.external.repoId, upstreamRepoId);
    const inspUpstreamExt = runCli(INSPECT_SETUP, ['--repo', repo, '--external', '--target-ref', V2_REF], { env });
    assert.equal(inspUpstreamExt.status, 0, inspUpstreamExt.stderr);
    assert.equal(inspUpstreamExt.json.state, 'up-to-date');
    assert.equal(inspUpstreamExt.json.external.repoId, upstreamRepoId);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--external'], { env }).status, 0);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--external', '--quiet'], { env }).status, 0);

    // 4. Multiple existing bindings (both origin and upstream): inspect-setup, gate-check, and run-gates ALL fail closed
    writeJson(path.join(originExtDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: originRepoId, receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    for (const args of [['--repo', repo, '--target-ref', V2_REF], ['--repo', repo, '--external', '--target-ref', V2_REF]]) {
      const inspMulti = runCli(INSPECT_SETUP, args, { env });
      assert.equal(inspMulti.status, 1);
      assert.equal(inspMulti.json.activeMode, 'external');
      assert.equal(inspMulti.json.state, 'broken');
      assert.ok(inspMulti.json.reasons.some(r => /ambiguous_remote/i.test(r)), inspMulti.json.reasons.join('; '));
    }
    const gcMulti = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env });
    assert.equal(gcMulti.status, 1);
    assert.match(gcMulti.json.error, /ambiguous_remote/i);
    assert.match(gcMulti.json.error, /--remote.*--workspace/i);
    const runMulti = runCli(RUN_GATES, ['--repo', repo, '--external', '--quiet'], { env });
    assert.equal(runMulti.status, 1);
    assert.match(runMulti.json.error, /ambiguous_remote/i);

    // Explicit --remote <name> or --workspace <dir> resolves ambiguity cleanly
    assert.equal(runCli(INSPECT_SETUP, ['--repo', repo, '--external', '--remote', 'upstream', '--target-ref', V2_REF], { env }).status, 0);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--external', '--remote', 'upstream'], { env }).status, 0);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--external', '--remote', 'upstream', '--quiet'], { env }).status, 0);
    assert.equal(runCli(INSPECT_SETUP, ['--repo', repo, '--workspace', upstreamExtDir, '--target-ref', V2_REF], { env }).status, 0);
    assert.equal(runCli(GATE_CHECK, ['--repo', repo, '--workspace', upstreamExtDir], { env }).status, 0);
    assert.equal(runCli(RUN_GATES, ['--repo', repo, '--workspace', upstreamExtDir, '--quiet'], { env }).status, 0);

    // Explicit --remote origin + upstream workspace still enforces strict repoId_mismatch
    const mismatchWs = runCli(GATE_CHECK, ['--repo', repo, '--workspace', upstreamExtDir, '--remote', 'origin'], { env });
    assert.equal(mismatchWs.status, 1);
    assert.match(mismatchWs.json.error ?? mismatchWs.json.config_error, /repoId_mismatch/);

    // Unrelated repoId in --workspace still fails repoId_mismatch even without --remote
    const unrelatedWs = path.join(root, 'unrelated-ws');
    writeJson(path.join(unrelatedWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/other-org/unrelated', receiptPath: null, gates: [],
    });
    const unrelatedRes = runCli(GATE_CHECK, ['--repo', repo, '--workspace', unrelatedWs], { env });
    assert.equal(unrelatedRes.status, 1);
    assert.match(unrelatedRes.json.config_error, /repoId_mismatch/);

    // 5. Multi-remote EACCES on TRUST_GATES_HOME reports blocked (not uninitialized) in inspect-setup and EACCES (not ambiguous_remote) in execution
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lockedHome = path.join(root, 'locked-tg-home');
      fs.mkdirSync(path.join(lockedHome, 'projects'), { recursive: true });
      fs.chmodSync(lockedHome, 0o000);
      try {
        const lockedEnv = { TRUST_GATES_HOME: lockedHome, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' };
        for (const args of [['--repo', repo, '--target-ref', V2_REF], ['--repo', repo, '--external', '--target-ref', V2_REF]]) {
          const inspLocked = runCli(INSPECT_SETUP, args, { env: lockedEnv });
          assert.equal(inspLocked.status, 1);
          assert.equal(inspLocked.json.state, 'blocked');
        }
        const gcLocked = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env: lockedEnv });
        assert.equal(gcLocked.status, 1);
        assert.match(gcLocked.json.error, /EACCES|permission denied/i);
        assert.doesNotMatch(gcLocked.json.error, /ambiguous_remote/i);
        const runLocked = runCli(RUN_GATES, ['--repo', repo, '--external', '--quiet'], { env: lockedEnv });
        assert.equal(runLocked.status, 1);
        assert.match(runLocked.json.error, /EACCES|permission denied/i);
        assert.doesNotMatch(runLocked.json.error, /ambiguous_remote/i);
      } finally {
        fs.chmodSync(lockedHome, 0o755);
      }
    }

    // 6. Multi-remote symlinked / non-directory candidate workspace dir fails closed (never dereferenced into blocked, never silently ignored)
    const anomHome = path.join(root, 'anom-tg-home');
    const anomEnv = { TRUST_GATES_HOME: anomHome, TRUST_GATES_ALLOW_VOLATILE_EXTERNAL: '1' };
    const anomOriginDir = path.join(anomHome, 'projects', deriveRepoKey(originRepoId));
    const anomUpstreamDir = path.join(anomHome, 'projects', deriveRepoKey(upstreamRepoId));
    fs.mkdirSync(path.join(anomHome, 'projects'), { recursive: true });

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      // 6a. Non-origin candidate is a symlink to a mode 0000 directory -> state: 'broken' (NOT 'blocked'), gate-check rejects symlink
      const lockedTarget = path.join(root, 'locked-sym-target');
      fs.mkdirSync(lockedTarget, { recursive: true });
      fs.chmodSync(lockedTarget, 0o000);
      fs.symlinkSync(lockedTarget, anomUpstreamDir);
      try {
        for (const args of [['--repo', repo, '--target-ref', V2_REF], ['--repo', repo, '--external', '--target-ref', V2_REF]]) {
          const inspSymLocked = runCli(INSPECT_SETUP, args, { env: anomEnv });
          assert.equal(inspSymLocked.status, 1);
          assert.equal(inspSymLocked.json.activeMode, 'external');
          assert.equal(inspSymLocked.json.state, 'broken');
          assert.ok(inspSymLocked.json.reasons.some(r => /symlink/i.test(r)), inspSymLocked.json.reasons.join('; '));
        }
        const gcSymLocked = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env: anomEnv });
        assert.equal(gcSymLocked.status, 1);
        assert.match(gcSymLocked.json.error, /symbolic link/i);
        assert.doesNotMatch(gcSymLocked.json.error, /EACCES|ambiguous_remote/i);
      } finally {
        fs.unlinkSync(anomUpstreamDir);
        fs.chmodSync(lockedTarget, 0o755);
      }

      // 6b. Non-origin candidate is a dangling symlink -> not silently ignored; alongside origin binding -> ambiguous_remote
      fs.symlinkSync(path.join(root, 'missing-sym-target'), anomUpstreamDir);
      for (const args of [['--repo', repo, '--target-ref', V2_REF], ['--repo', repo, '--external', '--target-ref', V2_REF]]) {
        const inspDangling = runCli(INSPECT_SETUP, args, { env: anomEnv });
        assert.equal(inspDangling.status, 1);
        assert.equal(inspDangling.json.activeMode, 'external');
        assert.equal(inspDangling.json.state, 'broken');
        assert.ok(inspDangling.json.reasons.some(r => /symlink/i.test(r)), inspDangling.json.reasons.join('; '));
      }
      const gcDangling = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env: anomEnv });
      assert.equal(gcDangling.status, 1);
      assert.match(gcDangling.json.error, /symbolic link/i);
      writeJson(path.join(anomOriginDir, 'config.json'), {
        version: 2, ref: V2_REF, repoId: originRepoId, receiptPath: null, gates: [],
      });
      const inspOriginPlusDangling = runCli(INSPECT_SETUP, ['--repo', repo, '--external', '--target-ref', V2_REF], { env: anomEnv });
      assert.equal(inspOriginPlusDangling.status, 1);
      assert.equal(inspOriginPlusDangling.json.state, 'broken');
      assert.ok(inspOriginPlusDangling.json.reasons.some(r => /ambiguous_remote/i.test(r)), inspOriginPlusDangling.json.reasons.join('; '));
      const gcOriginPlusDangling = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env: anomEnv });
      assert.equal(gcOriginPlusDangling.status, 1);
      assert.match(gcOriginPlusDangling.json.error, /ambiguous_remote/i);
      fs.rmSync(anomOriginDir, { recursive: true, force: true });
      fs.unlinkSync(anomUpstreamDir);
    }

    // 6c. Non-origin candidate is a regular file -> not silently ignored; alongside origin binding -> ambiguous_remote
    fs.writeFileSync(anomUpstreamDir, 'not-a-directory\n', 'utf8');
    for (const args of [['--repo', repo, '--target-ref', V2_REF], ['--repo', repo, '--external', '--target-ref', V2_REF]]) {
      const inspFileCand = runCli(INSPECT_SETUP, args, { env: anomEnv });
      assert.equal(inspFileCand.status, 1);
      assert.equal(inspFileCand.json.activeMode, 'external');
      assert.equal(inspFileCand.json.state, 'broken');
      assert.ok(inspFileCand.json.reasons.some(r => /must be a directory/i.test(r)), inspFileCand.json.reasons.join('; '));
    }
    const gcFileCand = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env: anomEnv });
    assert.equal(gcFileCand.status, 1);
    assert.match(gcFileCand.json.error, /must be a directory/i);
    writeJson(path.join(anomOriginDir, 'config.json'), {
      version: 2, ref: V2_REF, repoId: originRepoId, receiptPath: null, gates: [],
    });
    const inspOriginPlusFile = runCli(INSPECT_SETUP, ['--repo', repo, '--external', '--target-ref', V2_REF], { env: anomEnv });
    assert.equal(inspOriginPlusFile.status, 1);
    assert.equal(inspOriginPlusFile.json.state, 'broken');
    assert.ok(inspOriginPlusFile.json.reasons.some(r => /ambiguous_remote/i.test(r)), inspOriginPlusFile.json.reasons.join('; '));
    const gcOriginPlusFile = runCli(GATE_CHECK, ['--repo', repo, '--external'], { env: anomEnv });
    assert.equal(gcOriginPlusFile.status, 1);
    assert.match(gcOriginPlusFile.json.error, /ambiguous_remote/i);
    fs.rmSync(anomHome, { recursive: true, force: true });

    // Healthy in-repo setup still takes precedence cleanly with externalBindingDormant: true
    writeJson(path.join(repo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null, gates: [],
    });
    fs.writeFileSync(path.join(repo, '.trust-gates/.gitignore'), V2_GI, 'utf8');
    const inRepoWins = runCli(INSPECT_SETUP, ['--repo', repo, '--target-ref', V2_REF], { env });
    assert.equal(inRepoWins.status, 0, inRepoWins.stderr);
    assert.equal(inRepoWins.json.activeMode, 'in-repo');
    assert.equal(inRepoWins.json.state, 'up-to-date');
    assert.equal(inRepoWins.json.externalBindingDormant, true);
  });

  it('enforces strict historical blob reads, malformed historical config handling, and fail-closed evaluateMonotonicRatchet API (TG-2.4)', () => {
    const root = makeTempDir('tg-strict-hist-');

    // 1. Strict historical blob read failure in checkRatchetFile (git show failure fails closed instead of silently skipping)
    const blobRepo = initRepo(path.join(root, 'corrupt-blob-repo'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': JSON.stringify({
        version: 2, ref: V2_REF, receiptPath: null,
        gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
      }, null, 2),
      'tests/sample.test.mjs': 'assert(1 === 1);\nassert(2 === 2);\n',
    });
    // Reduce assertions in the working tree so checkRatchetFile must read the historical blob via showGitFileStrict
    fs.writeFileSync(path.join(blobRepo, 'tests/sample.test.mjs'), 'assert(1 === 1);\n', 'utf8');
    if (process.platform !== 'win32') {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const fakeBin = path.join(root, 'fake-git-bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const shimPath = path.join(fakeBin, 'git');
      fs.writeFileSync(
        shimPath,
        `#!/bin/sh\nif [ "$1" = "show" ] && case "$2" in *:tests/sample.test.mjs) true;; *) false;; esac; then\n  echo "fatal: simulated git show blob failure" >&2\n  exit 128\nfi\nexec "${realGit}" "$@"\n`,
        'utf8'
      );
      fs.chmodSync(shimPath, 0o755);
      const shimEnv = { PATH: `${fakeBin}:${process.env.PATH}` };
      const showFailGc = runCli(GATE_CHECK, ['--repo', blobRepo], { env: shimEnv });
      assert.equal(showFailGc.status, 1);
      assert.match(showFailGc.json.error, /git show .* failed/i);
      assert.match(showFailGc.json.error, /simulated git show blob failure/i);
      const showFailRun = runCli(RUN_GATES, ['--repo', blobRepo, '--quiet'], { env: shimEnv });
      assert.equal(showFailRun.status, 1);
      assert.equal(showFailRun.json.overall_status, 'failed');
      assert.match(showFailRun.json.error, /git show .* failed/i);
    }
    const blobSha = git(blobRepo, ['rev-parse', 'HEAD:tests/sample.test.mjs']);
    const looseBlobPath = path.join(blobRepo, '.git', 'objects', blobSha.slice(0, 2), blobSha.slice(2));
    assert.equal(fs.existsSync(looseBlobPath), true, 'expected loose blob object for freshly committed test file');
    fs.chmodSync(looseBlobPath, 0o644);
    fs.writeFileSync(looseBlobPath, 'corrupted-zlib-payload', 'utf8');
    const corruptBlobGc = runCli(GATE_CHECK, ['--repo', blobRepo]);
    assert.equal(corruptBlobGc.status, 1);
    assert.match(corruptBlobGc.json.error, /git .* failed/i);

    // 2. Malformed historical config is distinguished from absent: catches deletion/bypass/unapproved edits while preserving repairs & untouched legacy configs
    const malRepo = initRepo(path.join(root, 'malformed-hist-repo'), {
      '.trust-gates/.gitignore': V2_GI,
      '.trust-gates/config.json': '{bad json',
    });
    // 2a. Untouched malformed config stays config_error (exit 1), NOT gate_weakening (exit 2)
    const untouchedMal = runCli(GATE_CHECK, ['--repo', malRepo]);
    assert.equal(untouchedMal.status, 1);
    assert.equal(untouchedMal.json.gate_weakening.detected, false);
    assert.ok(untouchedMal.json.config_error);

    // 2b. Deleting malformed historical config triggers exit 2 gate_weakening
    fs.rmSync(path.join(malRepo, '.trust-gates/config.json'));
    const deletedMal = runCli(GATE_CHECK, ['--repo', malRepo]);
    assert.equal(deletedMal.status, 2);
    assert.equal(deletedMal.json.gate_weakening.detected, true);
    assert.ok(deletedMal.json.gate_weakening.violations.some(v => /Deleted/.test(v)));
    git(malRepo, ['checkout', '--', '.trust-gates/config.json']);

    // 2c. Explicit --config alternate.json cannot silently bypass malformed committed baseline
    const altValid = writeJson(path.join(root, 'alt-valid.json'), {
      version: 2, ref: V2_REF, receiptPath: null,
      gates: [{ id: 'L0:ok', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const bypassMal = runCli(GATE_CHECK, ['--repo', malRepo, '--config', altValid]);
    assert.equal(bypassMal.status, 2);
    assert.equal(bypassMal.json.gate_weakening.detected, true);
    assert.ok(bypassMal.json.gate_weakening.violations.some(v => /malformed historical config/i.test(v)));

    // 2d. Valid repair fails closed without --human-approved (exit 2) and succeeds with --human-approved (exit 0)
    writeJson(path.join(malRepo, '.trust-gates/config.json'), {
      version: 2, ref: V2_REF, receiptPath: null,
      gates: [{ id: 'L0:repaired', command: 'node -e "process.exit(0)"', budgetMs: 5000 }],
    });
    const repairUnapprovedGc = runCli(GATE_CHECK, ['--repo', malRepo]);
    assert.equal(repairUnapprovedGc.status, 2);
    assert.equal(repairUnapprovedGc.json.gate_weakening.detected, true);
    assert.ok(repairUnapprovedGc.json.gate_weakening.violations.some(v => /malformed historical config/i.test(v)));
    const repairUnapprovedRun = runCli(RUN_GATES, ['--repo', malRepo, '--quiet']);
    assert.equal(repairUnapprovedRun.status, 2);
    const repairApprovedGc = runCli(GATE_CHECK, ['--repo', malRepo, '--human-approved']);
    assert.equal(repairApprovedGc.status, 0, repairApprovedGc.stderr);
    assert.equal(repairApprovedGc.json.gate_weakening.human_approved, true);
    const repairApprovedRun = runCli(RUN_GATES, ['--repo', malRepo, '--human-approved', '--quiet']);
    assert.equal(repairApprovedRun.status, 0, repairApprovedRun.stderr);
    assert.equal(repairApprovedRun.json.overall_status, 'passed');

    // 2e. External mode preserves untouched malformed legacy config in target repo while catching modifications to it
    const legMalTarget = initRepo(path.join(root, 'leg-mal-ext-target'), {
      'trust-gates.json': '{legacy bad json',
    });
    git(legMalTarget, ['remote', 'add', 'origin', 'https://github.com/example-org/leg-mal-ext.git']);
    const legMalWs = path.join(root, 'leg-mal-ws');
    writeJson(path.join(legMalWs, 'config.json'), {
      version: 2, ref: V2_REF, repoId: 'github.com/example-org/leg-mal-ext', receiptPath: null, gates: [],
    });
    const untouchedExtMal = runCli(GATE_CHECK, ['--repo', legMalTarget, '--workspace', legMalWs]);
    assert.equal(untouchedExtMal.status, 0, untouchedExtMal.stderr);
    fs.writeFileSync(path.join(legMalTarget, 'trust-gates.json'), JSON.stringify({ version: 1, gates: [] }), 'utf8');
    const touchedExtMal = runCli(GATE_CHECK, ['--repo', legMalTarget, '--workspace', legMalWs]);
    assert.equal(touchedExtMal.status, 2);
    assert.equal(touchedExtMal.json.gate_weakening.detected, true);
    assert.ok(touchedExtMal.json.gate_weakening.violations.some(v => /malformed historical config/i.test(v)));

    // 3. Exported evaluateMonotonicRatchet() throws explicit errors on invalid repo/base while CLI JSON envelopes remain intact
    const plainNonGit = path.join(root, 'not-a-git-repo');
    fs.mkdirSync(plainNonGit, { recursive: true });
    assert.throws(() => evaluateMonotonicRatchet(plainNonGit), /Not a Git work-tree/i);
    assert.throws(() => evaluateMonotonicRatchet(malRepo, 'nonexistent-ref-xyz'), /Invalid base ref/i);
    assert.throws(
      () => evaluateMonotonicRatchet(malRepo, undefined, undefined, { mode: 'branch' }),
      /Branch mode requires explicit --base/i
    );

    const cliBadBaseGc = runCli(GATE_CHECK, ['--repo', malRepo, '--base', 'nonexistent-ref-xyz']);
    assert.equal(cliBadBaseGc.status, 1);
    assert.equal(cliBadBaseGc.json.schema, 'trust-gates/diff-check/v2');
    assert.match(cliBadBaseGc.json.error, /Invalid base ref/);
    const cliBadBaseRun = runCli(RUN_GATES, ['--repo', malRepo, '--base', 'nonexistent-ref-xyz', '--quiet']);
    assert.equal(cliBadBaseRun.status, 1);
    assert.equal(cliBadBaseRun.json.schema, 'trust-gates/receipt/v2');
    assert.equal(cliBadBaseRun.json.overall_status, 'failed');
    assert.match(cliBadBaseRun.json.error, /Invalid base ref/);
  });
});
