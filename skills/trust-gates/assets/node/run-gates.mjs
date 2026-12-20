#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CONFIG_PATH, checkInRepoReceiptPath, evaluateRepoGate, expandHomePath, isMainScript, isSymlink,
  loadRepoConfig, parseCommonCli, resolveReceiptSetting, validateReceiptPathValue, validateRepoAndBase,
} from './gate-check.mjs';

const SKIP_WORDS = '(?:skipped|skips|todo|xfailed|xpassed|ignored)';
const SKIPPED_OUTPUT_PATTERNS = Object.freeze([
  new RegExp(`(?:^|\\n)[ \\t]*(?:#|ℹ|\\*)[ \\t]*${SKIP_WORDS}[ \\t]+[1-9]\\d*\\b`, 'im'),
  new RegExp(`^[ \\t]*(?:Tests?:?|Test Files?:?|test result:|=+)[ \\t][^\\n]*\\b[1-9]\\d*[ \\t]+${SKIP_WORDS}\\b`, 'im'),
  new RegExp(`^[ \\t]*(?:\\d+[ \\t]+(?:passed|failed|failures?|errors?|runs?|assertions?|${SKIP_WORDS})[ \\t]*[,;|][ \\t]*)*` +
    `[1-9]\\d*[ \\t]+${SKIP_WORDS}(?:[ \\t]*(?:[,;|(]|in[ \\t]+\\d|$))`, 'im'),
  new RegExp(`\\b${SKIP_WORDS}[ \\t]*(?:=|:)[ \\t]*['"]?[1-9]\\d*['"]?`, 'i'),
  /^[ \t]*(?:(?:not[ \t]+)?ok(?:[ \t]+\d+)?(?:[ \t]|$)|1\.\.0\b)[^\n]*#[ \t]*(?:SKIP|TODO)\b/im,
  /\bTests run:[^\n]*\bSkipped:[ \t]*[1-9]\d*\b/i, /<skipped\b[^>]*>/i, /^---\s+SKIP:/m,
]);

function hasSkippedTestsOutput(stdout = '', stderr = '') {
  // Colorized reporters can insert ANSI escapes inside skip summaries.
  const combined = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  return SKIPPED_OUTPUT_PATTERNS.some(re => re.test(combined));
}

function findSymlinkInReceiptPath(absReceipt) {
  let norm = absReceipt;
  if (process.platform === 'darwin') {
    // Resolve only macOS system aliases so later symlink components remain visible to the receipt guard.
    const lower = norm.toLowerCase();
    for (const r of ['/tmp', '/var', '/etc']) {
      if (lower === r || lower.startsWith(`${r}${path.sep}`)) {
        try { norm = fs.realpathSync(r) + norm.slice(r.length); } catch {}
        break;
      }
    }
  }
  if (isSymlink(absReceipt) || isSymlink(norm)) return absReceipt;
  for (let cur = path.dirname(norm); cur && cur !== path.dirname(cur); cur = path.dirname(cur)) {
    if (isSymlink(cur)) return cur;
  }
  return null;
}

function finalizeReceipt(receiptPath, resolvedDir, fields, streamLogs = false) {
  const receipt = {
    schema: 'trust-gates/receipt/v1', overall_status: 'failed', verified_at: new Date().toISOString(),
    node_version: process.version, repo_dir: resolvedDir, over_budget_gates: [],
    prune_recommended: false, gate_proposals: [], gates: [], ...fields,
  };
  receipt.prune_recommended = receipt.over_budget_gates.length > 0;
  if (!receiptPath) return receipt;
  let dirOk = false;
  try { dirOk = fs.statSync(resolvedDir).isDirectory(); } catch {}
  if (!dirOk && !path.isAbsolute(receiptPath)) return receipt;

  const absReceipt = path.isAbsolute(receiptPath) ? path.resolve(receiptPath) : path.resolve(resolvedDir, receiptPath);
  const failWrite = (msg) => {
    receipt.overall_status = 'failed';
    receipt.error = receipt.error ? `${receipt.error}; ${msg}` : msg;
    if (streamLogs) process.stderr.write(`[trust-gates] ${msg}\n`);
  };
  if (/[\\/]$/.test(receiptPath)) {
    failWrite(`Refusing to write receipt to directory path: ${absReceipt}`);
    return receipt;
  }
  try {
    if (fs.existsSync(absReceipt) && fs.statSync(absReceipt).isDirectory()) {
      failWrite(`Refusing to write receipt to directory path: ${absReceipt}`);
      return receipt;
    }
  } catch {}
  const guardSym = () => {
    const hit = findSymlinkInReceiptPath(absReceipt);
    if (!hit) return false;
    failWrite(`Refusing to write receipt through symbolic link: ${hit}`);
    return true;
  };
  if (guardSym()) return receipt;
  const repoErr = checkInRepoReceiptPath(resolvedDir, absReceipt);
  if (repoErr) {
    failWrite(repoErr);
    return receipt;
  }
  try {
    fs.mkdirSync(path.dirname(absReceipt), { recursive: true });
    if (!guardSym()) {
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(absReceipt, flags, 0o666);
      try { fs.writeFileSync(fd, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8'); }
      finally { fs.closeSync(fd); }
    }
  } catch (err) {
    failWrite(`Failed to write receipt to ${absReceipt}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return receipt;
}

export function runTrustGates({
  repoDir = process.cwd(), baseRef = undefined, configPath = DEFAULT_CONFIG_PATH, mode = 'uncommitted',
  rework = false, humanApproved = false, receiptPath = undefined, allowEmptyGates = false, streamLogsToStderr = true,
  globalConfigPath = undefined, env = process.env,
} = {}) {
  const emitErr = msg => streamLogsToStderr && process.stderr.write(`${msg}\n`);
  const pre = evaluateRepoGate({ repoDir, baseRef, configPath, mode, rework, humanApproved, globalConfigPath, env });
  let effectiveReceipt = null;
  const abort = (msg, extra, outPath = effectiveReceipt) => {
    emitErr(msg);
    return finalizeReceipt(outPath, pre.repo_dir, {
      mode, base_ref: null, working_tree_hash: null,
      review_gate: pre.review_gate, gate_weakening: pre.gate_weakening, ...extra,
    }, streamLogsToStderr);
  };
  if (pre.error) {
    let explicit = null;
    let combinedErr = pre.error;
    if (receiptPath !== undefined) {
      try {
        validateReceiptPathValue(receiptPath, '--receipt');
        explicit = typeof receiptPath === 'string' ? expandHomePath(receiptPath.trim()) : null;
      } catch (err) {
        combinedErr = `${combinedErr}; ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return abort(`[trust-gates] ${combinedErr}`, { error: combinedErr }, explicit);
  }
  const { resolvedDir, realRepoDir, repoPrefix } = validateRepoAndBase(repoDir, baseRef, { mode });
  let [cfg, config_error] = [null, undefined];
  try { cfg = loadRepoConfig(realRepoDir, configPath, mode === 'branch' ? 'HEAD' : null, repoPrefix); }
  catch (err) { config_error = err instanceof Error ? err.message : String(err); emitErr(`[trust-gates] Config error: ${config_error}`); }
  try {
    effectiveReceipt = resolveReceiptSetting({
      repoDir: realRepoDir, configPath, projectCfg: cfg, cliReceiptPath: receiptPath, globalConfigPath, env,
    }).receiptPath;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return abort(`[trust-gates] Config error: ${msg}`, { error: msg }, null);
  }
  if ((pre.gate_weakening.detected || pre.review_gate.human_approval_required) && !humanApproved) {
    const blocked_reason = `gate_${pre.gate_weakening.detected ? 'weakening' : 'change'} detected without explicit human authorization (--human-approved)`;
    return abort(`[trust-gates] Blocked before executing gates: ${blocked_reason}`, {
      base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, blocked_reason,
    });
  }

  const declared = cfg?.gates ?? [];
  let failed = Boolean(config_error);
  if (!failed && declared.length === 0 && !allowEmptyGates) {
    failed = true;
    config_error = cfg === null
      ? `No ${configPath} found in ${resolvedDir}. Run bootstrap or pass --allow-empty-gates.`
      : `No gates declared in ${configPath}. Add at least one gate command to avoid fake-green verification.`;
    emitErr(`[trust-gates] ${config_error}`);
  }

  const [gates, overBudgetGates] = [[], []];
  for (let i = 0; !failed && i < declared.length; i += 1) {
    const gate = declared[i];
    emitErr(`\n=== [trust-gates] Running ${gate.id}: ${gate.command} ===`);
    const t0 = Date.now();
    // Configured gates can use shell pipelines and command chains.
    const proc = spawnSync(gate.command, {
      cwd: realRepoDir, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    });
    const duration_ms = Date.now() - t0;
    // Forward both child streams to stderr to keep stdout a single JSON receipt.
    if (streamLogsToStderr) {
      if (proc.stdout) process.stderr.write(proc.stdout);
      if (proc.stderr) process.stderr.write(proc.stderr);
      if (proc.error) emitErr(`[trust-gates] Gate "${gate.id}" spawn error: ${proc.error.message}`);
      if (proc.signal) emitErr(`[trust-gates] Gate "${gate.id}" terminated by signal: ${proc.signal}`);
    }

    const rawOk = !proc.error && !proc.signal && proc.status === 0;
    const skipped = rawOk && !gate.allowSkipped && hasSkippedTestsOutput(proc.stdout, proc.stderr);
    const passed = rawOk && !skipped;
    const withinBudget = gate.budgetMs === undefined || duration_ms <= gate.budgetMs;
    if (!withinBudget) overBudgetGates.push(gate.id);

    gates.push({
      id: gate.id, status: passed ? 'passed' : 'failed', duration_ms, exit_code: proc.status,
      ...(gate.budgetMs !== undefined ? { budget_ms: gate.budgetMs, within_budget: withinBudget } : {}),
      ...(skipped ? { fake_green_reason: 'skipped_tests_detected' } : {}),
      ...(proc.signal ? { signal: proc.signal } : {}), ...(proc.error ? { error: proc.error.message } : {}),
    });
    if (!passed) {
      failed = true;
      for (const rem of declared.slice(i + 1)) {
        gates.push({ id: rem.id, status: 'skipped', duration_ms: 0, ...(rem.budgetMs !== undefined ? { budget_ms: rem.budgetMs } : {}) });
      }
    }
  }

  // A gate can modify its own checks while running. Verify the final tree before issuing the receipt.
  const post = evaluateRepoGate({ repoDir: resolvedDir, baseRef, configPath, mode, rework, humanApproved, globalConfigPath, env });
  if (post.error || (!humanApproved && (post.gate_weakening.detected || post.review_gate.human_approval_required))) {
    failed = true;
  }
  return finalizeReceipt(effectiveReceipt, resolvedDir, {
    overall_status: failed ? 'failed' : 'passed', mode,
    base_ref: post.base_ref, working_tree_hash: post.working_tree_hash,
    ...(post.error ? { error: post.error } : {}), ...(config_error ? { config_error } : {}),
    over_budget_gates: overBudgetGates, review_gate: post.review_gate,
    gate_weakening: post.gate_weakening, gates,
  }, streamLogsToStderr);
}

const USAGE = `Usage: run-gates.mjs [options]
  --repo <dir> --base <ref> --mode <uncommitted|branch> --branch --config <path>
  --receipt <path> --rework --human-approved --allow-empty-gates --quiet -h|--help
`;

function main() {
  const v = parseCommonCli(USAGE, {
    receipt: { type: 'string' }, 'allow-empty-gates': { type: 'boolean', default: false },
    quiet: { type: 'boolean', default: false },
  });
  if (!v) return;
  const receipt = runTrustGates({
    repoDir: v.repo, baseRef: v.base, configPath: v.config, mode: v.mode, receiptPath: v.receipt,
    rework: v.rework, humanApproved: v['human-approved'],
    allowEmptyGates: v['allow-empty-gates'], streamLogsToStderr: !v.quiet,
  });
  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.overall_status !== 'passed') {
    process.exitCode = (receipt.gate_weakening.detected && !receipt.gate_weakening.human_approved && !receipt.error) ? 2 : 1;
  }
}

if (isMainScript(import.meta.url)) main();
