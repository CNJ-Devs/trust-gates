#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  checkExternalPathContainment, checkFileTypeIfExists, checkInRepoReceiptPath,
  collectBaselineConfigPaths, collectReceiptProtectedPaths, deriveLocalConfigPath,
  findInRepoSymlink, findSymlinkInPath, findTrackedEphemeralFiles, gitCheckIgnoreNoIndex, inspectRulesFile,
  isAccessDenied, isMainScript, isSameOrSubpath, isSymlink, loadConfigFileStrict, loadOverrideConfig,
  pathsCollideCanonical, readRegularFileUtf8, resolveExternalContext, resolveReceiptSetting,
  validateReceiptTargetFile, validateRepoAndBase,
} from './gate-check.mjs';
import {
  LEGACY_CONFIG_REL, LEGACY_EXT_BASELINE_FILENAME, LEGACY_EXT_CONFIG_FILENAME,
  LEGACY_LOCAL_CONFIG_REL, V2_CONFIG_REL, V2_DEFAULT_RULES_REL, V2_EXT_BASELINE_FILENAME,
  V2_EXT_CONFIG_FILENAME, V2_GITIGNORE_REL, V2_LOCAL_CONFIG_REL, V2_RUNTIME_DIR_REL, V2_STATE_DIR,
  checkTrustGatesGitignoreContent, detectRepoIdentity, getVolatileDirs, isImmutableRef,
  isVolatileExternalAllowed, resolveExternalPaths,
} from './setup-utils.mjs';

const LEGACY_SCRIPT_CANDIDATES = [
  'scripts/gate-check.mjs',
  'scripts/run-gates.mjs',
  'scripts/trust-gates/gate-check.mjs',
  'scripts/trust-gates/run-gates.mjs',
];

function existsOrSymlink(absPath) {
  return isSymlink(absPath) || fs.existsSync(absPath);
}

function existsOrSymlinkStrict(absPath) {
  try {
    fs.lstatSync(absPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    if (isAccessDenied(err)) throw err;
    return false;
  }
}

function hasRealInRepoStateDir(realRepoDir) {
  const absState = path.join(realRepoDir, V2_STATE_DIR);
  let st;
  try { st = fs.lstatSync(absState); }
  catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    return true;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return true;
  let entries;
  try { entries = fs.readdirSync(absState); } catch { return true; }
  for (const name of entries) {
    if (name === 'runtime') {
      const rtAbs = path.join(absState, 'runtime');
      try {
        const rtSt = fs.lstatSync(rtAbs);
        if (!rtSt.isSymbolicLink() && rtSt.isDirectory() && fs.readdirSync(rtAbs).length === 0) {
          continue;
        }
      } catch {}
    }
    return true;
  }
  return false;
}

function detectLegacyInRepoArtifacts(realRepoDir) {
  const found = [];
  for (const rel of [LEGACY_CONFIG_REL, LEGACY_LOCAL_CONFIG_REL, ...LEGACY_SCRIPT_CANDIDATES]) {
    if (existsOrSymlink(path.join(realRepoDir, rel))) found.push(rel);
  }
  return found;
}

function inspectInRepoGitignore(realRepoDir, gitTop) {
  const absGi = path.join(realRepoDir, V2_GITIGNORE_REL);
  if (!existsOrSymlink(absGi)) {
    return { status: 'missing', path: V2_GITIGNORE_REL, missingEntries: ['*.local.*', 'runtime/'], negations: [], ignoresTrackedFiles: false, error: `${V2_GITIGNORE_REL} is missing` };
  }
  const sym = findInRepoSymlink(realRepoDir, absGi);
  if (sym) {
    return { status: 'invalid', path: V2_GITIGNORE_REL, missingEntries: [], negations: [], ignoresTrackedFiles: false, error: `${V2_GITIGNORE_REL} must not be or traverse a symlink: ${sym}` };
  }
  const typeErr = checkFileTypeIfExists(absGi, V2_GITIGNORE_REL, 'file');
  if (typeErr) {
    return { status: 'invalid', path: V2_GITIGNORE_REL, missingEntries: [], negations: [], ignoresTrackedFiles: false, error: typeErr };
  }
  let raw;
  try { raw = readRegularFileUtf8(absGi, V2_GITIGNORE_REL, { repoRoot: realRepoDir }); }
  catch (err) {
    return { status: 'invalid', path: V2_GITIGNORE_REL, missingEntries: [], negations: [], ignoresTrackedFiles: false, error: err instanceof Error ? err.message : String(err) };
  }
  const check = checkTrustGatesGitignoreContent(raw);
  const relFromTop = rel => path.relative(gitTop, path.join(realRepoDir, rel)).replace(/\\/g, '/');
  const trackedMustNotBeIgnored = [V2_CONFIG_REL, V2_GITIGNORE_REL];
  if (existsOrSymlink(path.join(realRepoDir, V2_DEFAULT_RULES_REL))) trackedMustNotBeIgnored.push(V2_DEFAULT_RULES_REL);
  let ignoredTracked = [];
  let trackedEphemeral = [];
  let effectiveLocalIgnored = true;
  let effectiveRuntimeIgnored = true;
  let gitErr = null;
  try {
    ignoredTracked = trackedMustNotBeIgnored.filter(r => gitCheckIgnoreNoIndex(gitTop, relFromTop(r)));
    effectiveLocalIgnored = gitCheckIgnoreNoIndex(gitTop, relFromTop(V2_LOCAL_CONFIG_REL));
    effectiveRuntimeIgnored = gitCheckIgnoreNoIndex(gitTop, relFromTop(`${V2_RUNTIME_DIR_REL}/receipt.json`));
    const repoRelFromTop = path.relative(gitTop, realRepoDir).replace(/\\/g, '/');
    const normPrefix = repoRelFromTop && repoRelFromTop !== '.' ? repoRelFromTop : '';
    trackedEphemeral = findTrackedEphemeralFiles(gitTop, normPrefix);
  } catch (err) {
    gitErr = err instanceof Error ? err.message : String(err);
  }
  const ignoresTrackedFiles = ignoredTracked.length > 0;
  const ok = !gitErr && check.ok && !ignoresTrackedFiles && trackedEphemeral.length === 0 && effectiveLocalIgnored && effectiveRuntimeIgnored;
  const errors = [];
  if (gitErr) errors.push(gitErr);
  if (!check.ok) errors.push(`Missing/negated required entries in ${V2_GITIGNORE_REL}: ${[...check.missing, ...check.negations].join(', ')}`);
  if (!effectiveLocalIgnored || !effectiveRuntimeIgnored) {
    errors.push(`Effective Git ignore rules fail to ignore ${[!effectiveLocalIgnored ? '*.local.*' : null, !effectiveRuntimeIgnored ? 'runtime/' : null].filter(Boolean).join(' and ')}`);
  }
  if (ignoresTrackedFiles) errors.push(`Gitignore rules ignore tracked ${V2_STATE_DIR} file(s): ${ignoredTracked.join(', ')}`);
  if (trackedEphemeral.length > 0) errors.push(`Ephemeral/local ${V2_STATE_DIR} file(s) must not be Git-tracked: ${trackedEphemeral.join(', ')}`);
  return {
    status: ok ? 'ok' : 'invalid',
    path: V2_GITIGNORE_REL,
    missingEntries: check.missing,
    negations: check.negations,
    ignoresTrackedFiles,
    ignoredTracked,
    error: errors.length > 0 ? errors.join('; ') : null,
  };
}

function inspectExternalDirSafety(extDir, realRepoDir, env) {
  let sandboxBlocked = false;
  try {
    const sym = findSymlinkInPath(extDir, { rethrowAccessDenied: true });
    if (sym) return { safe: false, sandboxBlocked: false, reason: `External directory must not be or traverse a symlink: ${sym}` };
    const typeErr = checkFileTypeIfExists(extDir, 'externalDir', 'dir', { rethrowAccessDenied: true });
    if (typeErr) return { safe: false, sandboxBlocked: false, reason: typeErr };
    // Probe directory readability explicitly so mode 0000 directories report blocked rather than uninitialized.
    let dirExists = false;
    try { dirExists = fs.lstatSync(extDir).isDirectory(); }
    catch (err) {
      if (isAccessDenied(err)) throw err;
    }
    if (dirExists) fs.readdirSync(extDir);
    const contErr = checkExternalPathContainment(extDir, 'externalDir', realRepoDir, { disallowAncestorOfRepo: true, rethrowAccessDenied: true, env });
    if (contErr) return { safe: false, sandboxBlocked: false, reason: contErr };
    for (const v of getVolatileDirs(env)) {
      if (isSameOrSubpath(v, extDir) && !isVolatileExternalAllowed(env)) {
        return { safe: false, sandboxBlocked: false, reason: `External directory must not reside in a volatile temp directory: ${extDir}` };
      }
    }
    return { safe: true, sandboxBlocked: false, reason: null };
  } catch (err) {
    if (isAccessDenied(err)) sandboxBlocked = true;
    return { safe: false, sandboxBlocked, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function inspectSetup({
  repoDir = process.cwd(),
  targetRef = undefined,
  inRepo = false,
  external = false,
  externalDir = undefined,
  workspaceDir = undefined,
  remote = null,
  env = process.env,
} = {}) {
  const rawExtDir = workspaceDir ?? externalDir;
  if (targetRef !== undefined && !isImmutableRef(targetRef)) {
    return {
      schema: 'trust-gates/setup-inspect/v2',
      activeMode: external || rawExtDir !== undefined ? 'external' : 'in-repo',
      state: 'broken',
      intact: false,
      reasons: [`Invalid --target-ref "${targetRef}": must be an immutable revision`],
      repoDir: path.resolve(repoDir),
    };
  }
  if (rawExtDir !== undefined && (typeof rawExtDir !== 'string' || !rawExtDir.trim() || rawExtDir.includes('\0'))) {
    return {
      schema: 'trust-gates/setup-inspect/v2',
      activeMode: 'external',
      state: 'broken',
      intact: false,
      reasons: ['Invalid --workspace/--external-dir: must be a non-empty path string'],
      repoDir: path.resolve(repoDir),
    };
  }
  const validation = validateRepoAndBase(repoDir, undefined, { mode: 'uncommitted', env });
  if (!validation.ok) {
    return {
      schema: 'trust-gates/setup-inspect/v2',
      activeMode: external || rawExtDir !== undefined ? 'external' : 'in-repo',
      state: validation.sandboxBlocked ? 'blocked' : 'broken',
      intact: false,
      sandboxBlocked: Boolean(validation.sandboxBlocked),
      reasons: [validation.error],
      repoDir: validation.resolvedDir,
    };
  }

  const { resolvedDir, realRepoDir, repoPrefix } = validation;
  let identity;
  try {
    identity = detectRepoIdentity(realRepoDir, null, { preferredRemote: remote, env });
  } catch (err) {
    const blocked = Boolean(err?.sandboxBlocked) || isAccessDenied(err);
    return {
      schema: 'trust-gates/setup-inspect/v2',
      activeMode: external || rawExtDir !== undefined ? 'external' : 'in-repo',
      state: blocked ? 'blocked' : 'broken',
      intact: false,
      sandboxBlocked: blocked,
      reasons: [err instanceof Error ? err.message : String(err)],
      repoDir: resolvedDir,
    };
  }

  // Evaluate in-repo presence before resolving dormant external paths so invalid dormant env vars never break in-repo setups.
  const hasInRepoV2 = existsOrSymlink(path.join(realRepoDir, V2_CONFIG_REL));
  const hasInRepoDir = hasRealInRepoStateDir(realRepoDir);
  const legacyArtifacts = detectLegacyInRepoArtifacts(realRepoDir);
  const hasInRepoLegacy = legacyArtifacts.length > 0;
  const hasAnyInRepo = hasInRepoV2 || hasInRepoDir || hasInRepoLegacy;
  const explicitExternal = external || rawExtDir !== undefined;
  const inRepoSelected = !explicitExternal && (inRepo || hasAnyInRepo);

  let extPaths = null;
  let extSafety = { safe: false, sandboxBlocked: false, reason: null };
  let hasExtV2 = false;
  let hasExtLegacy = false;
  let hasExtBaseline = false;
  let hasExtLegacyBaseline = false;
  let hasExtLocal = false;
  let hasExtLegacyLocal = false;
  let hasExtBinding = false;
  let ambiguousBoundRepoIds = [];

  const probeExternalCandidate = (candRepoId, explicitDir = undefined) => {
    const paths = resolveExternalPaths({
      repoId: candRepoId,
      worktreePath: identity.worktreePath,
      isLinkedWorktree: identity.isLinkedWorktree,
      externalDir: explicitDir,
      env,
    });
    let dirSt = null;
    let lstatErr = null;
    try {
      dirSt = fs.lstatSync(paths.externalDir);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        lstatErr = err;
      }
    }
    if (lstatErr && isAccessDenied(lstatErr)) {
      return {
        repoId: candRepoId,
        extPaths: paths,
        extSafety: { safe: false, sandboxBlocked: true, reason: lstatErr instanceof Error ? lstatErr.message : String(lstatErr) },
        hasExtV2: false, hasExtLegacy: false, hasExtBaseline: false,
        hasExtLegacyBaseline: false, hasExtLocal: false, hasExtLegacyLocal: false,
        bindingPresent: false,
      };
    }
    const safety = inspectExternalDirSafety(paths.externalDir, realRepoDir, env);
    if (lstatErr && !safety.sandboxBlocked && safety.safe) {
      safety.safe = false;
      safety.reason = lstatErr instanceof Error ? lstatErr.message : String(lstatErr);
    }
    let v2 = false;
    let legacy = false;
    let baseline = false;
    let legacyBaseline = false;
    let local = false;
    let legacyLocal = false;
    const nonDirOrSymlink = Boolean(dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory()));
    if (!safety.sandboxBlocked && !nonDirOrSymlink && dirSt && dirSt.isDirectory()) {
      try {
        v2 = existsOrSymlinkStrict(paths.configPath);
        legacy = existsOrSymlinkStrict(paths.legacyConfigPath);
        baseline = existsOrSymlinkStrict(paths.baselinePath);
        legacyBaseline = existsOrSymlinkStrict(paths.legacyBaselinePath);
        local = existsOrSymlinkStrict(deriveLocalConfigPath(paths.configPath));
        legacyLocal = existsOrSymlinkStrict(deriveLocalConfigPath(paths.legacyConfigPath));
      } catch (err) {
        if (isAccessDenied(err)) {
          safety.safe = false;
          safety.sandboxBlocked = true;
          safety.reason = err instanceof Error ? err.message : String(err);
        }
      }
    }
    const bindingPresent = nonDirOrSymlink || v2 || legacy || baseline || legacyBaseline || local || legacyLocal;
    return {
      repoId: candRepoId, extPaths: paths, extSafety: safety,
      hasExtV2: v2, hasExtLegacy: legacy, hasExtBaseline: baseline,
      hasExtLegacyBaseline: legacyBaseline, hasExtLocal: local, hasExtLegacyLocal: legacyLocal,
      bindingPresent,
    };
  };

  try {
    let selected;
    if (rawExtDir === undefined && !remote && identity.remoteAmbiguous) {
      const candidates = identity.candidateRepoIds.map(candRepoId => probeExternalCandidate(candRepoId));
      const blockedCand = candidates.find(c => c.extSafety.sandboxBlocked);
      const boundCands = candidates.filter(c => c.bindingPresent);
      if (blockedCand) {
        selected = blockedCand;
      } else if (boundCands.length === 1) {
        selected = boundCands[0];
        identity = { ...identity, repoId: selected.repoId };
      } else {
        if (boundCands.length > 1) {
          ambiguousBoundRepoIds = boundCands.map(c => c.repoId);
        }
        selected = candidates.find(c => c.repoId === identity.repoId) ?? boundCands[0] ?? candidates[0];
      }
    } else {
      selected = probeExternalCandidate(identity.repoId, rawExtDir);
    }
    extPaths = selected.extPaths;
    extSafety = selected.extSafety;
    hasExtV2 = selected.hasExtV2;
    hasExtLegacy = selected.hasExtLegacy;
    hasExtBaseline = selected.hasExtBaseline;
    hasExtLegacyBaseline = selected.hasExtLegacyBaseline;
    hasExtLocal = selected.hasExtLocal;
    hasExtLegacyLocal = selected.hasExtLegacyLocal;
    hasExtBinding = selected.bindingPresent;
  } catch (err) {
    if (!inRepoSelected) {
      return {
        schema: 'trust-gates/setup-inspect/v2',
        activeMode: explicitExternal ? 'external' : 'in-repo',
        state: 'broken',
        intact: false,
        reasons: [err instanceof Error ? err.message : String(err)],
        repoDir: resolvedDir,
      };
    }
    extSafety = { safe: false, sandboxBlocked: false, reason: err instanceof Error ? err.message : String(err) };
  }

  const extBindingPresent = ambiguousBoundRepoIds.length > 1 || hasExtBinding;
  const expectedRepoId = (rawExtDir !== undefined && !remote && identity.remoteAmbiguous)
    ? identity.candidateRepoIds
    : identity.repoId;
  const extLayout = hasExtV2 && hasExtLegacy ? 'dual'
    : (hasExtV2 ? 'v2'
      : (hasExtLegacy ? 'legacy'
        : (hasExtBaseline ? 'v2'
          : (hasExtLegacyBaseline ? 'legacy' : 'none'))));

  // Dynamic mode resolution: explicit flags override, otherwise tracked in-repo wins over external.
  let activeMode = 'in-repo';
  if (explicitExternal) activeMode = 'external';
  else if (inRepo) activeMode = 'in-repo';
  else if (hasAnyInRepo) activeMode = 'in-repo';
  else if (extBindingPresent || extSafety.sandboxBlocked) activeMode = 'external';

  const externalBindingDormant = activeMode === 'in-repo' && extBindingPresent;
  const reasons = [];

  const externalSummary = {
    source: extPaths?.source ?? null,
    repoId: identity.repoId,
    repoKey: extPaths?.repoKey ?? null,
    isLinkedWorktree: identity.isLinkedWorktree,
    worktreeKey: extPaths?.worktreeKey ?? null,
    externalDir: extPaths?.externalDir ?? null,
    runtimeDir: extPaths?.runtimeDir ?? null,
    configPath: extPaths?.configPath ?? null,
    legacyConfigPath: extPaths?.legacyConfigPath ?? null,
    baselinePath: extPaths?.baselinePath ?? null,
    legacyBaselinePath: extPaths?.legacyBaselinePath ?? null,
    bindingPresent: extBindingPresent,
    layout: extLayout,
    remoteAmbiguous: identity.remoteAmbiguous,
    candidateRepoIds: identity.candidateRepoIds,
    safety: extSafety,
  };

  if (activeMode === 'external') {
    const footprintLeaks = [];
    for (const rel of [V2_STATE_DIR, LEGACY_CONFIG_REL, LEGACY_LOCAL_CONFIG_REL]) {
      if (existsOrSymlink(path.join(realRepoDir, rel))) footprintLeaks.push(rel);
    }
    if (extSafety.sandboxBlocked) {
      return {
        schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'blocked', intact: false,
        reasons: [extSafety.reason ?? 'External workspace read denied by sandbox'],
        recordedRef: null, targetRef: targetRef ?? null, layout: extLayout,
        externalBindingDormant: false, legacyArtifacts: [], footprintLeaks, external: externalSummary,
      };
    }
    if (!extSafety.safe) {
      return {
        schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'broken', intact: false,
        reasons: [extSafety.reason],
        recordedRef: null, targetRef: targetRef ?? null, layout: extLayout,
        externalBindingDormant: false, legacyArtifacts: [], footprintLeaks, external: externalSummary,
      };
    }
    if (ambiguousBoundRepoIds.length > 1) {
      return {
        schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'broken', intact: false,
        reasons: [
          `ambiguous_remote: multiple existing external workspace bindings found (${ambiguousBoundRepoIds.join(', ')}); pass --remote <name> or --workspace <dir>`,
        ],
        recordedRef: null, targetRef: targetRef ?? null, layout: extLayout,
        externalBindingDormant: false, legacyArtifacts: [], footprintLeaks, external: externalSummary,
      };
    }
    const blockedResult = (err) => ({
      schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'blocked', intact: false,
      reasons: [err instanceof Error ? err.message : String(err)],
      recordedRef: null, targetRef: targetRef ?? null, layout: extLayout,
      externalBindingDormant: false, legacyArtifacts: [], footprintLeaks, external: externalSummary,
    });
    if (!hasExtV2 && !hasExtLegacy) {
      // Validate ALL orphan external baselines and overrides before classifying so blocked always takes priority over broken/legacy.
      if (hasExtBaseline) {
        try {
          loadConfigFileStrict(extPaths.baselinePath, extPaths.baselinePath, {
            required: true, externalMode: true, expectedRepoId, expectedVersion: 2, rethrowAccessDenied: true,
          });
        } catch (err) {
          if (isAccessDenied(err)) return blockedResult(err);
          reasons.push(`Invalid ${V2_EXT_BASELINE_FILENAME}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (hasExtLegacyBaseline) {
        try {
          loadConfigFileStrict(extPaths.legacyBaselinePath, extPaths.legacyBaselinePath, {
            required: true, externalMode: true, expectedRepoId: null, expectedVersion: 1, rethrowAccessDenied: true,
          });
        } catch (err) {
          if (isAccessDenied(err)) return blockedResult(err);
          reasons.push(`Invalid ${LEGACY_EXT_BASELINE_FILENAME}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (hasExtLocal || hasExtLegacyLocal) {
        let orphanCtx = null;
        try {
          orphanCtx = resolveExternalContext({
            realRepoDir, workspaceDir: extPaths.externalDir, env, preferredRemote: remote, rethrowAccessDenied: true,
          });
        } catch (err) {
          if (isAccessDenied(err)) return blockedResult(err);
          reasons.push(err instanceof Error ? err.message : String(err));
        }
        if (orphanCtx && hasExtLocal) {
          try {
            resolveReceiptSetting({ repoDir: realRepoDir, projectCfg: null, env, extCtx: orphanCtx, rethrowAccessDenied: true });
          } catch (err) {
            if (isAccessDenied(err)) return blockedResult(err);
            reasons.push(err instanceof Error ? err.message : String(err));
          }
        }
        if (orphanCtx && hasExtLegacyLocal) {
          try {
            const legCtx = { ...orphanCtx, absConfig: extPaths.legacyConfigPath };
            resolveReceiptSetting({ repoDir: realRepoDir, projectCfg: null, env, extCtx: legCtx, rethrowAccessDenied: true });
          } catch (err) {
            if (isAccessDenied(err)) return blockedResult(err);
            reasons.push(err instanceof Error ? err.message : String(err));
          }
        }
        reasons.push(`Orphan local override exists without config in ${extPaths.externalDir}`);
      }
      if (hasExtBaseline) {
        reasons.unshift(`${V2_EXT_BASELINE_FILENAME} exists without ${V2_EXT_CONFIG_FILENAME} in ${extPaths.externalDir}`);
        return {
          schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'broken', intact: false,
          reasons,
          recordedRef: null, targetRef: targetRef ?? null, layout: 'v2',
          externalBindingDormant: false,
          legacyArtifacts: hasExtLegacyBaseline ? [LEGACY_EXT_BASELINE_FILENAME] : [],
          footprintLeaks, external: externalSummary,
        };
      }
      if (reasons.length > 0) {
        return {
          schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'broken', intact: false,
          reasons,
          recordedRef: null, targetRef: targetRef ?? null, layout: hasExtLegacyBaseline ? 'legacy' : 'none',
          externalBindingDormant: false,
          legacyArtifacts: hasExtLegacyBaseline ? [LEGACY_EXT_BASELINE_FILENAME] : [],
          footprintLeaks, external: externalSummary,
        };
      }
      if (hasExtLegacyBaseline) {
        return {
          schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'legacy', intact: false,
          reasons: [`Legacy ${LEGACY_EXT_BASELINE_FILENAME} exists without config in ${extPaths.externalDir}; migrate via upgrade or repair`],
          recordedRef: null, targetRef: targetRef ?? null, layout: 'legacy',
          externalBindingDormant: false, legacyArtifacts: [LEGACY_EXT_BASELINE_FILENAME],
          footprintLeaks, external: externalSummary,
        };
      }
      return {
        schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'uninitialized', intact: false,
        reasons: identity.remoteAmbiguous ? ['Multiple distinct remotes detected; confirm canonical --remote or --workspace'] : [],
        recordedRef: null, targetRef: targetRef ?? null, layout: 'none',
        externalBindingDormant: false, legacyArtifacts: [], footprintLeaks, external: externalSummary,
      };
    }
    if (extLayout === 'dual') {
      reasons.push(`Both ${V2_EXT_CONFIG_FILENAME} and legacy ${LEGACY_EXT_CONFIG_FILENAME} exist in ${extPaths.externalDir}`);
      return {
        schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'broken', intact: false, reasons,
        recordedRef: null, targetRef: targetRef ?? null, layout: 'dual',
        externalBindingDormant: false, legacyArtifacts: [LEGACY_EXT_CONFIG_FILENAME], footprintLeaks, external: externalSummary,
      };
    }

    let extCtx;
    try {
      extCtx = resolveExternalContext({
        realRepoDir, workspaceDir: extPaths.externalDir, env, preferredRemote: remote, rethrowAccessDenied: true,
      });
    } catch (err) {
      if (isAccessDenied(err)) return blockedResult(err);
      reasons.push(err instanceof Error ? err.message : String(err));
      return {
        schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'broken', intact: false, reasons,
        recordedRef: null, targetRef: targetRef ?? null, layout: extLayout,
        externalBindingDormant: false, legacyArtifacts: extLayout === 'legacy' ? [LEGACY_EXT_CONFIG_FILENAME] : [],
        footprintLeaks, external: externalSummary,
      };
    }

    let cfg = null;
    try {
      cfg = loadConfigFileStrict(extCtx.absConfig, extCtx.displayConfig, {
        required: true, externalMode: true, expectedRepoId,
        expectedVersion: extLayout === 'v2' ? 2 : 1,
        rethrowAccessDenied: true,
      });
    } catch (err) {
      if (isAccessDenied(err)) return blockedResult(err);
      reasons.push(err instanceof Error ? err.message : String(err));
    }

    // Validate existing external baseline files so corrupt or mismatched baselines fail inspection immediately.
    if (hasExtBaseline) {
      try {
        loadConfigFileStrict(extPaths.baselinePath, extPaths.baselinePath, {
          required: true, externalMode: true, expectedRepoId, expectedVersion: 2, rethrowAccessDenied: true,
        });
      } catch (err) {
        if (isAccessDenied(err)) return blockedResult(err);
        reasons.push(`Invalid ${V2_EXT_BASELINE_FILENAME}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (hasExtLegacyBaseline) {
      try {
        loadConfigFileStrict(extPaths.legacyBaselinePath, extPaths.legacyBaselinePath, {
          required: true, externalMode: true, expectedRepoId: null, expectedVersion: 1, rethrowAccessDenied: true,
        });
      } catch (err) {
        if (isAccessDenied(err)) return blockedResult(err);
        reasons.push(`Invalid ${LEGACY_EXT_BASELINE_FILENAME}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    let receiptAbs = null;
    try {
      const r = resolveReceiptSetting({
        repoDir: realRepoDir, projectCfg: cfg, env, extCtx, rethrowAccessDenied: true,
      }).receiptPath;
      if (r) receiptAbs = path.resolve(r);
    } catch (err) {
      if (isAccessDenied(err)) return blockedResult(err);
      reasons.push(err instanceof Error ? err.message : String(err));
    }
    // Validate mixed-layout external local override if present (e.g., trust-gates.local.json alongside v2 config.json or vice versa).
    const otherExtLocalExists = extLayout === 'v2' ? hasExtLegacyLocal : hasExtLocal;
    if (otherExtLocalExists) {
      const otherCfgPath = extLayout === 'v2' ? extPaths.legacyConfigPath : extPaths.configPath;
      try {
        resolveReceiptSetting({
          repoDir: realRepoDir, projectCfg: null, env, extCtx: { ...extCtx, absConfig: otherCfgPath }, rethrowAccessDenied: true,
        });
      } catch (err) {
        if (isAccessDenied(err)) return blockedResult(err);
        reasons.push(err instanceof Error ? err.message : String(err));
      }
    }
    const baselineAbsPaths = collectBaselineConfigPaths(realRepoDir, undefined, extCtx, { env });
    const receiptProtectedPaths = collectReceiptProtectedPaths(realRepoDir, undefined, extCtx, { env, cfg });
    if (receiptAbs) {
      try {
        const targetErr = validateReceiptTargetFile(receiptAbs, 'receiptPath', { externalMode: true, rethrowAccessDenied: true });
        if (targetErr) reasons.push(targetErr);
      } catch (err) {
        if (isAccessDenied(err)) return blockedResult(err);
        reasons.push(err instanceof Error ? err.message : String(err));
      }
      for (const b of receiptProtectedPaths) {
        if (pathsCollideCanonical(receiptAbs, b)) {
          reasons.push(`receiptPath must not collide with protected Trust Gates path: ${b}`);
          break;
        }
      }
    }
    let rules;
    try {
      rules = inspectRulesFile({
        realRepoDir, repoPrefix, mode: 'uncommitted', cfg, extCtx,
        protectedAbsPaths: [...baselineAbsPaths, ...(receiptAbs ? [receiptAbs] : [])],
        rethrowAccessDenied: true, env,
      });
    } catch (err) {
      if (isAccessDenied(err)) return blockedResult(err);
      rules = { status: 'invalid', source: 'auto', path: null, error: err instanceof Error ? err.message : String(err) };
    }
    if (rules.status === 'invalid') reasons.push(rules.error);

    const extLegacyArtifacts = [];
    if (hasExtLegacy) extLegacyArtifacts.push(LEGACY_EXT_CONFIG_FILENAME);
    if (hasExtLegacyBaseline) extLegacyArtifacts.push(LEGACY_EXT_BASELINE_FILENAME);

    let state;
    if (reasons.length > 0) state = 'broken';
    else if (extLayout === 'legacy') state = 'legacy';
    else if (targetRef && cfg.ref !== targetRef) state = 'outdated';
    else state = 'up-to-date';

    return {
      schema: 'trust-gates/setup-inspect/v2', activeMode, state,
      intact: reasons.length === 0 && extLayout === 'v2',
      reasons, recordedRef: cfg?.ref ?? null, targetRef: targetRef ?? null, layout: extLayout,
      externalBindingDormant: false, legacyArtifacts: extLegacyArtifacts, footprintLeaks,
      config: { path: extCtx.absConfig, status: cfg ? 'valid' : 'invalid', version: cfg?.version ?? null, gatesCount: Array.isArray(cfg?.gates) ? cfg.gates.length : null },
      rules: { status: rules.status, source: rules.source, path: rules.path, error: rules.error },
      external: externalSummary,
    };
  }

  // In-repo mode inspection
  if (!hasAnyInRepo) {
    return {
      schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'uninitialized', intact: false, reasons,
      recordedRef: null, targetRef: targetRef ?? null, layout: 'none',
      externalBindingDormant, legacyArtifacts: [], footprintLeaks: [], external: externalSummary,
    };
  }
  const validateInRepoLegacyIfPresent = () => {
    const legErrors = [];
    const absLegacyCfg = path.join(realRepoDir, LEGACY_CONFIG_REL);
    const hasLegacyCfg = existsOrSymlink(absLegacyCfg);
    let legacyCfg = null;
    if (hasLegacyCfg) {
      try {
        legacyCfg = loadConfigFileStrict(absLegacyCfg, LEGACY_CONFIG_REL, {
          required: true, checkAncestors: false, repoRoot: realRepoDir, externalMode: false, expectedVersion: 1,
        });
      } catch (err) {
        legErrors.push(`Invalid legacy ${LEGACY_CONFIG_REL}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const absLegacyLocal = path.join(realRepoDir, LEGACY_LOCAL_CONFIG_REL);
    if (existsOrSymlink(absLegacyLocal)) {
      try {
        loadOverrideConfig(absLegacyLocal, LEGACY_LOCAL_CONFIG_REL, { checkAncestors: false, repoRoot: realRepoDir });
      } catch (err) {
        legErrors.push(`Invalid legacy ${LEGACY_LOCAL_CONFIG_REL}: ${err instanceof Error ? err.message : String(err)}`);
      }
      const hasLegacyScripts = legacyArtifacts.some(a => a !== LEGACY_LOCAL_CONFIG_REL && a !== LEGACY_CONFIG_REL);
      if (!hasLegacyCfg && !hasLegacyScripts) {
        legErrors.push(`Orphan legacy override ${LEGACY_LOCAL_CONFIG_REL} exists without ${LEGACY_CONFIG_REL}`);
      }
    }
    // Validate mixed-layout .trust-gates/config.local.json if present alongside legacy config.
    const absV2Local = path.join(realRepoDir, V2_LOCAL_CONFIG_REL);
    if (existsOrSymlink(absV2Local)) {
      try {
        loadOverrideConfig(absV2Local, V2_LOCAL_CONFIG_REL, { checkAncestors: false, repoRoot: realRepoDir });
      } catch (err) {
        legErrors.push(`Invalid ${V2_LOCAL_CONFIG_REL}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Validate effective receipt safety and discovered rules.md for legacy setups consistently with gate-check.
    let legReceiptAbs = null;
    if (hasLegacyCfg) {
      try {
        const r = resolveReceiptSetting({
          repoDir: realRepoDir, configPath: LEGACY_CONFIG_REL, projectCfg: legacyCfg, env,
        }).receiptPath;
        if (r) legReceiptAbs = path.isAbsolute(r) ? path.resolve(r) : path.resolve(realRepoDir, r);
      } catch (err) {
        legErrors.push(err instanceof Error ? err.message : String(err));
      }
      const legBaselinePaths = collectBaselineConfigPaths(realRepoDir, LEGACY_CONFIG_REL, null, { env });
      const legProtectedPaths = collectReceiptProtectedPaths(realRepoDir, LEGACY_CONFIG_REL, null, { env, cfg: legacyCfg });
      if (legReceiptAbs) {
        const targetErr = validateReceiptTargetFile(legReceiptAbs, 'receiptPath', { externalMode: false, realRepoDir });
        if (targetErr) legErrors.push(targetErr);
        for (const b of legProtectedPaths) {
          if (pathsCollideCanonical(legReceiptAbs, b)) {
            legErrors.push(`receiptPath must not collide with protected Trust Gates path: ${b}`);
            break;
          }
        }
        try {
          const inRepoRecErr = checkInRepoReceiptPath(realRepoDir, legReceiptAbs);
          if (inRepoRecErr) legErrors.push(inRepoRecErr);
        } catch (err) {
          legErrors.push(err instanceof Error ? err.message : String(err));
        }
      }
      const legRules = inspectRulesFile({
        realRepoDir, repoPrefix, mode: 'uncommitted', cfg: legacyCfg, extCtx: null,
        protectedAbsPaths: [...legBaselinePaths, ...(legReceiptAbs ? [legReceiptAbs] : [])],
      });
      if (legRules.status === 'invalid') legErrors.push(legRules.error);
    } else {
      const legRules = inspectRulesFile({
        realRepoDir, repoPrefix, mode: 'uncommitted', cfg: null, extCtx: null,
        protectedAbsPaths: collectBaselineConfigPaths(realRepoDir, LEGACY_CONFIG_REL, null, { env }),
      });
      if (legRules.status === 'invalid') legErrors.push(legRules.error);
    }
    return legErrors;
  };
  if (!hasInRepoV2 && hasInRepoLegacy && !hasInRepoDir) {
    const legErrs = validateInRepoLegacyIfPresent();
    if (legErrs.length > 0) {
      return {
        schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'broken', intact: false,
        reasons: legErrs,
        recordedRef: null, targetRef: targetRef ?? null, layout: 'legacy',
        externalBindingDormant, legacyArtifacts, footprintLeaks: [], external: externalSummary,
      };
    }
    return {
      schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'legacy', intact: false,
      reasons: [`Legacy root layout detected (${legacyArtifacts.join(', ')}); migrate to ${V2_STATE_DIR}/ via upgrade`],
      recordedRef: null, targetRef: targetRef ?? null, layout: 'legacy',
      externalBindingDormant, legacyArtifacts, footprintLeaks: [], external: externalSummary,
    };
  }
  if (hasInRepoV2 && existsOrSymlink(path.join(realRepoDir, LEGACY_CONFIG_REL))) {
    reasons.push(`Dual config conflict: both ${V2_CONFIG_REL} and legacy ${LEGACY_CONFIG_REL} exist`);
  }
  if (!hasInRepoV2 && hasInRepoDir) {
    if (hasInRepoLegacy) {
      const legErrs = validateInRepoLegacyIfPresent();
      if (legErrs.length > 0) {
        return {
          schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'broken', intact: false,
          reasons: legErrs,
          recordedRef: null, targetRef: targetRef ?? null, layout: 'legacy',
          externalBindingDormant, legacyArtifacts, footprintLeaks: [], external: externalSummary,
        };
      }
      return {
        schema: 'trust-gates/setup-inspect/v2', activeMode, state: 'legacy', intact: false,
        reasons: [`Legacy root layout detected alongside ${V2_STATE_DIR}/ (${legacyArtifacts.join(', ')}); migrate via upgrade`],
        recordedRef: null, targetRef: targetRef ?? null, layout: 'legacy',
        externalBindingDormant, legacyArtifacts, footprintLeaks: [], external: externalSummary,
      };
    }
    reasons.push(`${V2_STATE_DIR}/ exists without ${V2_CONFIG_REL}`);
  }

  let cfg = null;
  const absV2Cfg = path.join(realRepoDir, V2_CONFIG_REL);
  if (hasInRepoV2) {
    try {
      cfg = loadConfigFileStrict(absV2Cfg, V2_CONFIG_REL, {
        required: true, checkAncestors: false, repoRoot: realRepoDir, externalMode: false, expectedVersion: 2,
      });
    } catch (err) {
      reasons.push(err instanceof Error ? err.message : String(err));
    }
  }

  const gitignore = inspectInRepoGitignore(realRepoDir, identity.gitTop);
  if (gitignore.status !== 'ok') reasons.push(gitignore.error);

  let receiptAbs = null;
  try {
    const r = resolveReceiptSetting({ repoDir: realRepoDir, configPath: V2_CONFIG_REL, projectCfg: cfg, env }).receiptPath;
    if (r) receiptAbs = path.isAbsolute(r) ? path.resolve(r) : path.resolve(realRepoDir, r);
  } catch (err) {
    reasons.push(err instanceof Error ? err.message : String(err));
  }
  // Validate mixed-layout legacy trust-gates.local.json if present alongside v2 setup.
  const absMixedLegacyLocal = path.join(realRepoDir, LEGACY_LOCAL_CONFIG_REL);
  if (existsOrSymlink(absMixedLegacyLocal)) {
    try {
      loadOverrideConfig(absMixedLegacyLocal, LEGACY_LOCAL_CONFIG_REL, { checkAncestors: false, repoRoot: realRepoDir });
    } catch (err) {
      reasons.push(`Invalid legacy ${LEGACY_LOCAL_CONFIG_REL}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const baselineAbsPaths = collectBaselineConfigPaths(realRepoDir, V2_CONFIG_REL, null, { env });
  const receiptProtectedPaths = collectReceiptProtectedPaths(realRepoDir, V2_CONFIG_REL, null, { env, cfg });
  if (receiptAbs) {
    const targetErr = validateReceiptTargetFile(receiptAbs, 'receiptPath', { externalMode: false, realRepoDir });
    if (targetErr) reasons.push(targetErr);
    for (const b of receiptProtectedPaths) {
      if (pathsCollideCanonical(receiptAbs, b)) {
        reasons.push(`receiptPath must not collide with protected Trust Gates path: ${b}`);
        break;
      }
    }
    try {
      const inRepoReceiptErr = checkInRepoReceiptPath(realRepoDir, receiptAbs);
      if (inRepoReceiptErr) reasons.push(inRepoReceiptErr);
    } catch (err) {
      reasons.push(err instanceof Error ? err.message : String(err));
    }
  }
  const rules = inspectRulesFile({
    realRepoDir, repoPrefix, mode: 'uncommitted', cfg, extCtx: null,
    protectedAbsPaths: [...baselineAbsPaths, ...(receiptAbs ? [receiptAbs] : [])],
  });
  if (rules.status === 'invalid') reasons.push(rules.error);

  let state;
  if (reasons.length > 0) state = 'broken';
  else if (targetRef && cfg.ref !== targetRef) state = 'outdated';
  else state = 'up-to-date';

  return {
    schema: 'trust-gates/setup-inspect/v2', activeMode, state,
    intact: reasons.length === 0,
    reasons, recordedRef: cfg?.ref ?? null, targetRef: targetRef ?? null, layout: 'v2',
    externalBindingDormant, legacyArtifacts, footprintLeaks: [],
    config: { path: V2_CONFIG_REL, status: cfg ? 'valid' : 'invalid', version: cfg?.version ?? null, gatesCount: Array.isArray(cfg?.gates) ? cfg.gates.length : null },
    gitignore,
    rules: { status: rules.status, source: rules.source, path: rules.path, error: rules.error },
    external: externalSummary,
  };
}

const USAGE = `Usage: inspect-setup.mjs [options]
  --repo <dir> --target-ref <ref> --in-repo --external --workspace <dir> --external-dir <dir> --remote <name> -h|--help
`;

function main() {
  try {
    const { values } = parseArgs({
      options: {
        repo: { type: 'string', default: process.cwd() },
        'target-ref': { type: 'string' },
        'in-repo': { type: 'boolean', default: false },
        external: { type: 'boolean', default: false },
        workspace: { type: 'string' },
        'external-dir': { type: 'string' },
        remote: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    if (values.help) { process.stdout.write(USAGE); return; }
    if (values['in-repo'] && (values.external || values.workspace !== undefined || values['external-dir'] !== undefined)) {
      throw new Error('--in-repo cannot be combined with --external, --workspace, or --external-dir');
    }
    if (values.workspace !== undefined && values['external-dir'] !== undefined && values.workspace !== values['external-dir']) {
      throw new Error('--workspace and --external-dir conflict; pass only one external directory');
    }
    if (values['target-ref'] !== undefined && !isImmutableRef(values['target-ref'])) {
      throw new Error(`Invalid --target-ref "${values['target-ref']}": must be an immutable revision`);
    }
    const cliExtDir = values.workspace ?? values['external-dir'];
    if (cliExtDir !== undefined && (!cliExtDir.trim() || cliExtDir.includes('\0'))) {
      throw new Error('Invalid --workspace/--external-dir: must be a non-empty path string');
    }
    const res = inspectSetup({
      repoDir: values.repo,
      targetRef: values['target-ref'],
      inRepo: values['in-repo'],
      external: values.external,
      workspaceDir: values.workspace,
      externalDir: values['external-dir'],
      remote: values.remote ?? null,
    });
    console.log(JSON.stringify(res, null, 2));
    if (res.state === 'broken' || res.state === 'blocked') process.exitCode = 1;
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    process.exitCode = 1;
  }
}

if (isMainScript(import.meta.url)) main();
