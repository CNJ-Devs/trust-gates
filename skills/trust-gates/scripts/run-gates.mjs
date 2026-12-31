#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BASELINE_CONFIG_FILENAME, DEFAULT_CONFIG_PATH, checkExternalPathContainment, checkFileTypeIfExists,
  checkInRepoReceiptPath, collectBaselineConfigPaths, collectReceiptProtectedPaths, evaluateRepoGate,
  expandHomePath, findSymlinkInPath, inspectRulesFile, isMainScript, loadChangeGatesStrict,
  loadConfigFileStrict, loadRepoConfig, normalizeCliPath, parseCommonCli, pathsCollideCanonical,
  resolveActiveInRepoConfig, resolveChangeGatesAbsPath, resolveConfigLocation, resolveExternalContext,
  resolveReceiptSetting, validateReceiptPathValue, validateReceiptTargetFile, validateRepoAndBase,
} from './gate-check.mjs';
import { LEGACY_EXT_BASELINE_FILENAME } from './setup-utils.mjs';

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

function seedExternalBaseline(extCtx, realRepoDir, cfg, env = process.env) {
  const { absWorkspace, baselinePath, hadBaseline, forbiddenRoots } = extCtx;
  if (!baselinePath || !cfg || hadBaseline) return { seeded: false, error: null };
  const baseName = path.basename(baselinePath);
  const symDir = findSymlinkInPath(absWorkspace);
  if (symDir) return { seeded: false, error: `--workspace must not be or traverse a symbolic link: ${symDir}` };
  const contErr = checkExternalPathContainment(baselinePath, baseName, realRepoDir, { forbiddenRoots, env });
  if (contErr) return { seeded: false, error: contErr };
  try {
    fs.mkdirSync(absWorkspace, { recursive: true });
    const symPost = findSymlinkInPath(baselinePath);
    if (symPost) return { seeded: false, error: `${baseName} must not be or traverse a symbolic link: ${symPost}` };
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(baselinePath, flags, 0o644);
    try { fs.writeFileSync(fd, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8'); }
    finally { fs.closeSync(fd); }
    return { seeded: true, error: null };
  } catch (err) {
    if (err?.code === 'EEXIST') return { seeded: false, error: `${baseName} already exists; refusing to overwrite` };
    return { seeded: false, error: `Failed to initialize ${baseName}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function finalizeReceipt(receiptPath, resolvedDir, fields, streamLogs = false, { externalMode = false, realRepoDir = null, env = process.env } = {}) {
  const receipt = {
    schema: 'trust-gates/receipt/v2', overall_status: 'failed', verified_at: new Date().toISOString(),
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
  const typeErr = checkFileTypeIfExists(absReceipt, 'receiptPath', 'file');
  if (typeErr) {
    failWrite(typeErr);
    return receipt;
  }
  const guardSym = () => {
    const hit = findSymlinkInPath(absReceipt);
    if (!hit) return false;
    failWrite(`Refusing to write receipt through symbolic link: ${hit}`);
    return true;
  };
  if (guardSym()) return receipt;
  let repoErr = null;
  try {
    repoErr = externalMode
      ? checkExternalPathContainment(absReceipt, 'receiptPath', realRepoDir ?? resolvedDir, { env })
      : checkInRepoReceiptPath(resolvedDir, absReceipt);
  } catch (err) {
    repoErr = err instanceof Error ? err.message : String(err);
  }
  if (repoErr) {
    failWrite(repoErr);
    return receipt;
  }
  try {
    fs.mkdirSync(path.dirname(absReceipt), { recursive: true });
    if (!guardSym()) {
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
      const fd = fs.openSync(absReceipt, flags, 0o666);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          failWrite(`Refusing to write receipt to non-regular file: ${absReceipt}`);
          return receipt;
        }
        if (typeof st.nlink === 'number' && st.nlink > 1) {
          failWrite(`Refusing to overwrite hard-linked receipt path (nlink=${st.nlink}): ${absReceipt}`);
          return receipt;
        }
        fs.ftruncateSync(fd, 0);
        fs.writeFileSync(fd, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
      } finally { fs.closeSync(fd); }
    }
  } catch (err) {
    failWrite(`Failed to write receipt to ${absReceipt}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return receipt;
}

function executeGateList(declaredList, { realRepoDir, streamLogsToStderr, trackOverBudget = true, labelPrefix = '', env = process.env }) {
  const emitErr = msg => streamLogsToStderr && process.stderr.write(`${msg}\n`);
  const useGhGroups = Boolean(streamLogsToStderr && env?.GITHUB_ACTIONS === 'true');
  const [results, overBudget] = [[], []];
  let failed = false;
  for (let i = 0; i < declaredList.length; i += 1) {
    const gate = declaredList[i];
    const safeTitle = `${labelPrefix}${gate.id}: ${gate.command}`.replace(/[\r\n]+/g, ' ');
    if (useGhGroups) {
      emitErr(`::group::[trust-gates] ${safeTitle}`);
    } else {
      emitErr(`\n=== [trust-gates] Running ${labelPrefix}${gate.id}: ${gate.command} ===`);
    }
    const t0 = Date.now();
    // Configured gates can use shell pipelines and command chains.
    const proc = spawnSync(gate.command, {
      cwd: realRepoDir, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    });
    const duration_ms = Date.now() - t0;
    // Forward both child streams to stderr to keep stdout a single JSON receipt.
    if (streamLogsToStderr) {
      let endedWithNewline = true;
      const writeChunk = (chunk) => {
        if (!chunk) return;
        process.stderr.write(chunk);
        endedWithNewline = chunk.endsWith('\n');
      };
      writeChunk(proc.stdout);
      writeChunk(proc.stderr);
      if (proc.error) {
        if (!endedWithNewline) process.stderr.write('\n');
        emitErr(`[trust-gates] Gate "${labelPrefix}${gate.id}" spawn error: ${proc.error.message}`);
        endedWithNewline = true;
      }
      if (proc.signal) {
        if (!endedWithNewline) process.stderr.write('\n');
        emitErr(`[trust-gates] Gate "${labelPrefix}${gate.id}" terminated by signal: ${proc.signal}`);
        endedWithNewline = true;
      }
      if (useGhGroups) {
        if (!endedWithNewline) process.stderr.write('\n');
        emitErr('::endgroup::');
      }
    }

    const rawOk = !proc.error && !proc.signal && proc.status === 0;
    const skipped = rawOk && !gate.allowSkipped && hasSkippedTestsOutput(proc.stdout, proc.stderr);
    const passed = rawOk && !skipped;
    const withinBudget = gate.budgetMs === undefined || duration_ms <= gate.budgetMs;
    if (trackOverBudget && !withinBudget) overBudget.push(gate.id);

    results.push({
      id: gate.id, status: passed ? 'passed' : 'failed', duration_ms, exit_code: proc.status,
      ...(gate.budgetMs !== undefined ? { budget_ms: gate.budgetMs, within_budget: withinBudget } : {}),
      ...(skipped ? { fake_green_reason: 'skipped_tests_detected' } : {}),
      ...(proc.signal ? { signal: proc.signal } : {}), ...(proc.error ? { error: proc.error.message } : {}),
    });
    if (!passed) {
      failed = true;
      for (const rem of declaredList.slice(i + 1)) {
        results.push({ id: rem.id, status: 'skipped', duration_ms: 0, ...(rem.budgetMs !== undefined ? { budget_ms: rem.budgetMs } : {}) });
      }
      break;
    }
  }
  return { results, overBudget, failed };
}

function hashExistingFiles(pathsList) {
  const map = new Map();
  for (const p of [...new Set(pathsList.filter(Boolean))]) {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') continue;
      throw new Error(`Failed to inspect baseline file ${p}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Baseline file must be a regular non-symlink file: ${p}`);
    }
    const digest = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    map.set(p, digest);
  }
  return map;
}

export function runTrustGates({
  repoDir = process.cwd(), baseRef = undefined, configPath = undefined, mode = 'uncommitted',
  humanApproved = false, receiptPath = undefined, allowEmptyGates = false, streamLogsToStderr = true,
  globalConfigPath = undefined, env = process.env, workspaceDir = undefined, external = false,
  externalDir = undefined, preferredRemote = null, baseConfigPath = undefined,
  changeGatesPath = undefined, expectedChangeHash = undefined,
} = {}) {
  const emitErr = msg => streamLogsToStderr && process.stderr.write(`${msg}\n`);
  const rawWs = workspaceDir ?? externalDir;
  const pre = evaluateRepoGate({
    repoDir, baseRef, configPath, mode, humanApproved, globalConfigPath, env,
    workspaceDir: rawWs, external, preferredRemote, baseConfigPath,
    changeGatesPath, expectedChangeHash, cliReceiptPath: receiptPath,
  });
  let effectiveReceipt = null;
  const externalMode = rawWs !== undefined || Boolean(external);
  const wsField = pre.workspace_dir ? { workspace_dir: pre.workspace_dir } : {};
  let cachedRealRepoDir = null;
  const abort = (msg, extra, outPath = effectiveReceipt) => {
    emitErr(msg);
    return finalizeReceipt(outPath, pre.repo_dir, {
      ...wsField, mode, base_ref: null, working_tree_hash: null,
      gate_change: pre.gate_change, gate_weakening: pre.gate_weakening, ...extra,
    }, streamLogsToStderr, { externalMode, realRepoDir: cachedRealRepoDir, env });
  };
  if (pre.error) {
    // Fatal preflight errors never write or truncate a receipt file on disk; still surface receipt/change-gates diagnostics.
    let combinedErr = pre.error;
    if (receiptPath !== undefined) {
      let expanded = null;
      try {
        validateReceiptPathValue(receiptPath, '--receipt');
        expanded = typeof receiptPath === 'string' ? expandHomePath(receiptPath) : null;
      } catch (err) {
        combinedErr = `${combinedErr}; ${err instanceof Error ? err.message : String(err)}`;
      }
      if (expanded && changeGatesPath !== undefined) {
        try {
          let bestRepoDir = pre.repo_dir;
          try { if (fs.statSync(pre.repo_dir).isDirectory()) bestRepoDir = fs.realpathSync(pre.repo_dir); } catch {}
          let wsAbs = pre.workspace_dir ? path.resolve(pre.workspace_dir) : null;
          if (!wsAbs && externalMode && rawWs !== undefined) {
            try { wsAbs = path.resolve(normalizeCliPath(rawWs, '--workspace', { allowTrailingSlash: true })); } catch {}
          }
          let cgExtCtx = null;
          if (externalMode && wsAbs) {
            try {
              const diagExt = resolveExternalContext({
                realRepoDir: bestRepoDir, workspaceDir: rawWs, external, configPath, baseConfigPath, env, preferredRemote,
              });
              if (diagExt?.externalMode) cgExtCtx = diagExt;
            } catch {}
            if (!cgExtCtx) cgExtCtx = { externalMode: true, absWorkspace: wsAbs };
          }
          let absExplicit;
          if (path.isAbsolute(expanded)) {
            absExplicit = path.resolve(expanded);
          } else if (cgExtCtx) {
            const normRec = path.posix.normalize(expanded.replace(/\\/g, '/'));
            const recBase = (normRec === 'runtime' || normRec.startsWith('runtime/')) && cgExtCtx.ephemeralRoot
              ? cgExtCtx.ephemeralRoot
              : cgExtCtx.absWorkspace;
            absExplicit = path.resolve(recBase, normRec);
          } else {
            absExplicit = path.resolve(bestRepoDir, expanded);
          }
          const cgCand = resolveChangeGatesAbsPath(bestRepoDir, changeGatesPath, cgExtCtx);
          if (pathsCollideCanonical(absExplicit, cgCand)) {
            combinedErr = `${combinedErr}; --receipt must not collide with --change-gates`;
          }
        } catch {}
      }
    }
    return abort(`[trust-gates] ${combinedErr}`, { error: combinedErr }, null);
  }
  const repoValidation = validateRepoAndBase(repoDir, baseRef, { mode, env });
  if (!repoValidation.ok) {
    return abort(`[trust-gates] ${repoValidation.error}`, { error: repoValidation.error }, null);
  }
  const { resolvedDir, realRepoDir, repoPrefix } = repoValidation;
  cachedRealRepoDir = realRepoDir;
  let extCtx;
  try {
    extCtx = resolveExternalContext({
      realRepoDir, workspaceDir: rawWs, external, configPath, baseConfigPath, env, preferredRemote,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return abort(`[trust-gates] ${msg}`, { error: msg }, null);
  }
  const inRepoRes = extCtx.externalMode
    ? null
    : resolveActiveInRepoConfig(realRepoDir, repoPrefix, mode, configPath);
  const activeConfigPath = extCtx.externalMode ? configPath : inRepoRes.configPath;
  const expectedRepoId = extCtx.expectedRepoId ?? extCtx.identity?.repoId ?? null;
  const displayConfig = extCtx.externalMode ? extCtx.displayConfig : activeConfigPath;
  const activeLayout = extCtx.externalMode ? extCtx.layout : inRepoRes.layout;
  const expectedVersion = activeLayout === 'v2' ? 2 : (activeLayout === 'legacy' ? 1 : null);
  let [cfg, config_error, cfgForRatchet] = [null, pre.config_error, null];
  try {
    cfg = extCtx.externalMode
      ? loadConfigFileStrict(extCtx.absConfig, displayConfig, { externalMode: true, expectedRepoId, expectedVersion })
      : loadRepoConfig(realRepoDir, activeConfigPath, mode === 'branch' ? 'HEAD' : null, repoPrefix, { expectedVersion });
  } catch (err) {
    config_error = err instanceof Error ? err.message : String(err);
    if (err?.unsupportedKeysOnly) cfgForRatchet = err.parsedConfig;
    emitErr(`[trust-gates] Config error: ${config_error}`);
  }
  let receiptResolveErr = null;
  try {
    effectiveReceipt = resolveReceiptSetting({
      repoDir: realRepoDir, configPath: activeConfigPath, projectCfg: cfg, cliReceiptPath: receiptPath,
      globalConfigPath, env, workspaceDir: rawWs, extCtx,
    }).receiptPath;
  } catch (err) {
    receiptResolveErr = err instanceof Error ? err.message : String(err);
    if (!pre.gate_weakening.detected || humanApproved) {
      return abort(`[trust-gates] Config error: ${receiptResolveErr}`, { error: receiptResolveErr }, null);
    }
    effectiveReceipt = null;
  }
  const absReceipt = effectiveReceipt
    ? (path.isAbsolute(effectiveReceipt) ? path.resolve(effectiveReceipt) : path.resolve(resolvedDir, effectiveReceipt))
    : null;
  const baselineAbsPaths = collectBaselineConfigPaths(realRepoDir, activeConfigPath, extCtx, { globalConfigPath, env });
  const receiptProtectedPaths = collectReceiptProtectedPaths(realRepoDir, activeConfigPath, extCtx, {
    globalConfigPath, env, cfg: cfg ?? cfgForRatchet,
  });
  let receiptCollisionErr = null;
  if (absReceipt) {
    const targetErr = validateReceiptTargetFile(absReceipt, 'receiptPath', {
      externalMode: extCtx.externalMode, realRepoDir,
    });
    if (targetErr) {
      effectiveReceipt = null;
      receiptCollisionErr = targetErr;
    } else {
      for (const b of receiptProtectedPaths) {
        if (pathsCollideCanonical(absReceipt, b)) {
          effectiveReceipt = null;
          receiptCollisionErr = `receiptPath must not collide with protected Trust Gates path: ${b}`;
          break;
        }
      }
    }
  }
  let receiptCgCollisionErr = null;
  if (absReceipt && changeGatesPath !== undefined) {
    try {
      const cgAbsGuard = resolveChangeGatesAbsPath(realRepoDir, changeGatesPath, extCtx);
      if (pathsCollideCanonical(absReceipt, cgAbsGuard)) {
        effectiveReceipt = null;
        receiptCgCollisionErr = `--change-gates must not collide with receiptPath: ${cgAbsGuard}`;
      }
    } catch {
      effectiveReceipt = null;
    }
  }
  // Never truncate a rules.md / rulesFile document via receiptPath.
  let cgAbsForRules = null;
  if (changeGatesPath !== undefined) {
    try { cgAbsForRules = resolveChangeGatesAbsPath(realRepoDir, changeGatesPath, extCtx); } catch {}
  }
  const rulesInfo = inspectRulesFile({
    realRepoDir, repoPrefix, mode, cfg: cfg ?? cfgForRatchet, extCtx,
    protectedAbsPaths: [...baselineAbsPaths, ...(absReceipt ? [absReceipt] : []), ...(cgAbsForRules ? [cgAbsForRules] : [])],
    env,
  });
  const rules_error = rulesInfo.status === 'invalid' ? rulesInfo.error : null;
  // Never write or truncate a receipt file on disk when config or rules validation failed.
  if (rules_error || config_error) effectiveReceipt = null;
  const mergeChangeGatesErr = () => {
    const parts = [];
    if (pre.change_gates_error) parts.push(pre.change_gates_error);
    if (receiptCgCollisionErr && !pre.change_gates_error?.includes(receiptCgCollisionErr)) {
      parts.push(receiptCgCollisionErr);
    }
    return parts.length > 0 ? parts.join('; ') : null;
  };
  if ((pre.gate_weakening.detected || pre.gate_change.human_approval_required) && !humanApproved) {
    const blocked_reason = `gate_${pre.gate_weakening.detected ? 'weakening' : 'change'} detected without explicit human authorization (--human-approved)`;
    const cgErr = mergeChangeGatesErr();
    return abort(`[trust-gates] Blocked before executing gates: ${blocked_reason}`, {
      base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, blocked_reason,
      ...(pre.config_error ? { config_error: pre.config_error } : {}),
      ...(rules_error ? { rules_error } : {}),
      ...(cgErr ? { change_gates_error: cgErr } : {}),
      ...(pre.change_gates_hash ? { change_gates_hash: pre.change_gates_hash } : {}),
      ...(pre.expected_change_hash ? { expected_change_hash: pre.expected_change_hash } : {}),
    }, receiptCollisionErr || rules_error || config_error ? null : effectiveReceipt);
  }
  if (receiptCollisionErr && !(rules_error && /rules_collision:/i.test(rules_error))) {
    return abort(`[trust-gates] ${receiptCollisionErr}`, {
      base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, error: receiptCollisionErr,
      ...(rules_error ? { rules_error } : {}),
    }, null);
  }
  if (rules_error) {
    const cgErr = mergeChangeGatesErr();
    return abort(`[trust-gates] Rules error: ${rules_error}`, {
      base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, rules_error,
      ...(pre.rules_file ? { rules_file: pre.rules_file } : {}),
      ...(config_error ? { config_error } : {}),
      ...(cgErr ? { change_gates_error: cgErr } : {}),
      ...(pre.change_gates_hash ? { change_gates_hash: pre.change_gates_hash } : {}),
      ...(pre.expected_change_hash ? { expected_change_hash: pre.expected_change_hash } : {}),
    }, null);
  }

  let changeGates = null;
  if (changeGatesPath !== undefined || expectedChangeHash !== undefined) {
    try {
      changeGates = loadChangeGatesStrict({
        realRepoDir, changeGatesPath, expectedChangeHash, extCtx,
        baselineAbsPaths: receiptProtectedPaths, receiptAbsPath: absReceipt, env,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return abort(`[trust-gates] ${msg}`, {
        base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, error: msg,
        ...(err?.actualHash ? { change_gates_hash: err.actualHash } : {}),
        ...(err?.expectedHash ? { expected_change_hash: err.expectedHash } : {}),
      }, null);
    }
  }

  const declared = cfg?.gates ?? [];
  const hasExplicitEmptyGates = cfg !== null && Array.isArray(cfg.gates) && cfg.gates.length === 0;
  let failed = Boolean(config_error);
  if (!failed && declared.length === 0 && !hasExplicitEmptyGates && !allowEmptyGates) {
    failed = true;
    const where = extCtx.externalMode ? extCtx.absWorkspace : resolvedDir;
    config_error = cfg === null
      ? `No ${extCtx.externalMode ? path.basename(extCtx.absConfig) : displayConfig} found in ${where}. Run bootstrap or pass --allow-empty-gates.`
      : `No gates field declared in ${displayConfig}. Declare "gates": [] for Day-0 empty repos, add gate commands, or pass --allow-empty-gates.`;
    emitErr(`[trust-gates] ${config_error}`);
  }
  if (config_error) effectiveReceipt = null;
  const emptyGates = !failed && declared.length === 0;
  if (emptyGates) {
    emitErr(`[trust-gates] Note: 0 command gates declared${cfg ? ` in ${displayConfig}` : ''}; verified pre-flight and monotonic ratchet only.`);
  }

  if (!failed && extCtx.externalMode && !extCtx.absBaseConfig && extCtx.baselinePath && cfg !== null && !pre.gate_weakening.detected) {
    // Custom v1 external configs must seed legacy trust-gates.baseline.json rather than v2 baseline.json.
    let seedCtx = extCtx;
    if (extCtx.layout === 'custom' && cfg.version === 1) {
      const legacyTarget = path.join(extCtx.absWorkspace, LEGACY_EXT_BASELINE_FILENAME);
      seedCtx = { ...extCtx, baselinePath: legacyTarget, hadBaseline: fs.existsSync(legacyTarget) };
    }
    const seed = seedExternalBaseline(seedCtx, realRepoDir, cfg, env);
    if (seed.error) {
      return abort(`[trust-gates] ${seed.error}`, {
        base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, error: seed.error,
      }, null);
    }
  }

  const preActiveConfigId = extCtx.externalMode ? extCtx.absConfig : resolveConfigLocation(realRepoDir, activeConfigPath).absConfig;
  const preGatesSnapshot = JSON.stringify(declared);
  const preBaselineFiles = extCtx.externalMode
    ? [
      extCtx.baselinePath,
      ...(extCtx.extraBaselinePaths ?? []),
      extCtx.absBaseConfig,
      path.join(extCtx.absWorkspace, LEGACY_EXT_BASELINE_FILENAME),
    ]
    : [extCtx.absBaseConfig];
  let preBaselineHashes;
  try {
    preBaselineHashes = hashExistingFiles(preBaselineFiles);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return abort(`[trust-gates] ${msg}`, {
      base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, error: msg,
    }, null);
  }

  let [gates, overBudgetGates] = [[], []];
  if (!failed && declared.length > 0) {
    const baseRun = executeGateList(declared, { realRepoDir, streamLogsToStderr, trackOverBudget: true, env });
    gates = baseRun.results;
    overBudgetGates = baseRun.overBudget;
    if (baseRun.failed) failed = true;
  }

  let changeGateResults = null;
  if (changeGates !== null) {
    if (!failed) {
      const cgRun = executeGateList(changeGates.cfg.gates, {
        realRepoDir, streamLogsToStderr, trackOverBudget: false, labelPrefix: '[change] ', env,
      });
      changeGateResults = cgRun.results;
      if (cgRun.failed) failed = true;
    } else {
      changeGateResults = changeGates.cfg.gates.map(rem => ({
        id: rem.id, status: 'skipped', duration_ms: 0,
        ...(rem.budgetMs !== undefined ? { budget_ms: rem.budgetMs } : {}),
      }));
    }
  }

  const post = evaluateRepoGate({
    repoDir: resolvedDir, baseRef, configPath, mode, humanApproved, globalConfigPath, env,
    workspaceDir: rawWs, external, preferredRemote, baseConfigPath,
    changeGatesPath, cliReceiptPath: receiptPath,
  });
  const unapprovedPostGateBlock = !humanApproved && (post.gate_weakening.detected || post.gate_change.human_approval_required);
  let postError = post.error ?? null;
  let postMutated = false;
  const appendPostErr = (msg) => {
    postError = postError ? `${postError}; ${msg}` : msg;
    failed = true;
  };
  // Always suppress receipt writes on postflight mutations, while preserving exit 2 precedence when unapproved postflight gate_weakening fired.
  const recordPostMutation = (msg) => {
    postMutated = true;
    failed = true;
    if (!post.gate_weakening.detected || humanApproved) {
      appendPostErr(msg);
    }
  };
  const executedAnyGate = gates.length > 0 || (changeGateResults !== null && changeGateResults.some(g => g.status !== 'skipped'));
  if (executedAnyGate && pre.working_tree_hash && post.working_tree_hash && post.working_tree_hash !== pre.working_tree_hash) {
    recordPostMutation(`working_tree_mutated_during_run: hash changed from ${pre.working_tree_hash} to ${post.working_tree_hash}`);
  }
  if (executedAnyGate) {
    for (const [bPath, oldDigest] of preBaselineHashes.entries()) {
      let curDigest = null;
      try {
        curDigest = hashExistingFiles([bPath]).get(bPath) ?? null;
      } catch (err) {
        recordPostMutation(`baseline_mutated_during_run: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (curDigest !== oldDigest) {
        recordPostMutation(`baseline_mutated_during_run: ${bPath} changed or was removed during gate execution`);
      }
    }
    try {
      // Re-resolve active config identity so a mid-run switch (e.g. trust-gates.json -> config.json) cannot bypass postflight.
      const postExtCtx = resolveExternalContext({
        realRepoDir, workspaceDir: rawWs, external, configPath, baseConfigPath, env, preferredRemote,
      });
      const postInRepoRes = postExtCtx.externalMode
        ? null
        : resolveActiveInRepoConfig(realRepoDir, repoPrefix, mode, configPath);
      const postActiveConfigPath = postExtCtx.externalMode ? configPath : postInRepoRes.configPath;
      const postActiveConfigId = postExtCtx.externalMode ? postExtCtx.absConfig : resolveConfigLocation(realRepoDir, postActiveConfigPath).absConfig;
      const postLayout = postExtCtx.externalMode ? postExtCtx.layout : postInRepoRes.layout;
      const postExpectedVersion = postLayout === 'v2' ? 2 : (postLayout === 'legacy' ? 1 : null);
      const postDisplay = postExtCtx.externalMode ? postExtCtx.displayConfig : postActiveConfigPath;
      const postCfg = postExtCtx.externalMode
        ? loadConfigFileStrict(postExtCtx.absConfig, postDisplay, {
          externalMode: true, expectedRepoId: postExtCtx.expectedRepoId ?? postExtCtx.identity?.repoId ?? expectedRepoId, expectedVersion: postExpectedVersion,
        })
        : loadRepoConfig(realRepoDir, postActiveConfigPath, mode === 'branch' ? 'HEAD' : null, repoPrefix, {
          expectedVersion: postExpectedVersion,
        });
      if (!pathsCollideCanonical(postActiveConfigId, preActiveConfigId)) {
        recordPostMutation(`config_switched_during_run: active config changed from ${preActiveConfigId} to ${postActiveConfigId}`);
      }
      if (JSON.stringify(postCfg?.gates ?? []) !== preGatesSnapshot) {
        recordPostMutation(`config_gates_mutated_during_run: gates in ${postDisplay} changed during gate execution`);
      }
      const postReceipt = resolveReceiptSetting({
        repoDir: realRepoDir, configPath: postActiveConfigPath, projectCfg: postCfg, cliReceiptPath: receiptPath,
        globalConfigPath, env, workspaceDir: rawWs, extCtx: postExtCtx,
      }).receiptPath;
      if (postReceipt !== effectiveReceipt) {
        recordPostMutation('receipt_path_mutated_during_run: effective receiptPath changed during gate execution');
      }
    } catch (err) {
      recordPostMutation(`postflight_config_error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (changeGates !== null) {
    try {
      loadChangeGatesStrict({
        realRepoDir, changeGatesPath, expectedChangeHash: changeGates.hash, extCtx,
        baselineAbsPaths: receiptProtectedPaths, receiptAbsPath: absReceipt, env,
      });
    } catch (err) {
      recordPostMutation(`change_gates_mutated_during_run: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (post.error || post.config_error || post.rules_error || post.change_gates_error || unapprovedPostGateBlock) {
    failed = true;
  }
  const finalReceiptOut = (
    postError || postMutated || post.error || post.config_error || post.rules_error
    || post.change_gates_error || unapprovedPostGateBlock
  )
    ? null
    : effectiveReceipt;
  return finalizeReceipt(finalReceiptOut, resolvedDir, {
    ...wsField, overall_status: failed ? 'failed' : 'passed', mode,
    base_ref: post.base_ref, working_tree_hash: post.working_tree_hash,
    ...(postError ? { error: postError } : {}), ...(config_error ? { config_error } : (post.config_error ? { config_error: post.config_error } : {})),
    ...(post.rules_file ? { rules_file: post.rules_file } : {}),
    ...(post.rules_error ? { rules_error: post.rules_error } : {}),
    ...(post.change_gates_error ? { change_gates_error: post.change_gates_error } : {}),
    ...(emptyGates ? { empty_gates: true } : {}),
    over_budget_gates: overBudgetGates, gate_change: post.gate_change,
    gate_weakening: post.gate_weakening, gates,
    ...(changeGates !== null ? {
      change_gates_hash: changeGates.hash,
      ...(changeGates.expectedHash !== null ? { expected_change_hash: changeGates.expectedHash } : {}),
      change_gates: changeGateResults,
    } : {}),
  }, streamLogsToStderr, { externalMode, realRepoDir, env });
}

const USAGE = `Usage: run-gates.mjs [options]
  --repo <dir> --base <ref> --mode <uncommitted|branch> --branch --config <path>
  --in-repo --external --workspace <dir> --external-dir <dir> --remote <name>
  --base-config <path> --change-gates <path> --expected-change-hash <16-hex>
  --receipt <path> --human-approved --allow-empty-gates --quiet -h|--help
`;

function main() {
  const v = parseCommonCli(USAGE, {
    receipt: { type: 'string' }, 'allow-empty-gates': { type: 'boolean', default: false },
    quiet: { type: 'boolean', default: false },
  });
  if (!v) return;
  const receipt = runTrustGates({
    repoDir: v.repo, baseRef: v.base, configPath: v.config, mode: v.mode, receiptPath: v.receipt,
    workspaceDir: v.workspace, external: v.external, preferredRemote: v.remote ?? null,
    baseConfigPath: v['base-config'],
    changeGatesPath: v['change-gates'], expectedChangeHash: v['expected-change-hash'],
    humanApproved: v['human-approved'],
    allowEmptyGates: v['allow-empty-gates'], streamLogsToStderr: !v.quiet,
  });
  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.overall_status !== 'passed') {
    process.exitCode = (receipt.gate_weakening.detected && !receipt.gate_weakening.human_approved && !receipt.error) ? 2 : 1;
  }
}

if (isMainScript(import.meta.url)) main();
