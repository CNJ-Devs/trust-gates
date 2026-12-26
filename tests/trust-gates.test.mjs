import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const RUN_GATES = path.join(REPO_ROOT, 'skills/trust-gates/assets/node/run-gates.mjs');
const GATE_CHECK = path.join(REPO_ROOT, 'skills/trust-gates/assets/node/gate-check.mjs');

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
  const proc = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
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
        encoding: 'utf8', timeout: 5000,
      });
      assert.equal(normalFifo.signal, null, 'FIFO receipt must not hang on normal path');
      assert.equal(normalFifo.status, 1);

      const errFifo = spawnSync(process.execPath, [RUN_GATES, '--repo', repo, '--workspace', path.join(repo, 'bad'), '--receipt', fifo, '--quiet'], {
        encoding: 'utf8', timeout: 5000,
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
    assert.match(wtReceiptRes.json.error, /Git metadata/);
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
    assert.match(noBaseRes.json.config_error, /No trust-gates\.json found/i);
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
