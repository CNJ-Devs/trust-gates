import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CASE_FOLD = process.platform === 'darwin' || process.platform === 'win32';
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const SAFE_GIT_CONFIG = Object.freeze(['-c', 'core.quotepath=false', '-c', 'color.ui=false']);

export const V2_STATE_DIR = '.trust-gates';
export const V2_CONFIG_REL = '.trust-gates/config.json';
export const V2_LOCAL_CONFIG_REL = '.trust-gates/config.local.json';
export const V2_GITIGNORE_REL = '.trust-gates/.gitignore';
export const V2_DEFAULT_RULES_REL = '.trust-gates/rules.md';
export const V2_RUNTIME_DIR_REL = '.trust-gates/runtime';
export const V2_EXT_CONFIG_FILENAME = 'config.json';
export const V2_EXT_BASELINE_FILENAME = 'baseline.json';
export const V2_EXT_DEFAULT_RULES_FILENAME = 'rules.md';

export const LEGACY_CONFIG_REL = 'trust-gates.json';
export const LEGACY_LOCAL_CONFIG_REL = 'trust-gates.local.json';
export const LEGACY_EXT_CONFIG_FILENAME = 'trust-gates.json';
export const LEGACY_EXT_BASELINE_FILENAME = 'trust-gates.baseline.json';

export const REQUIRED_GITIGNORE_ENTRIES = Object.freeze(['*.local.*', 'runtime/']);

export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const MARKDOWN_EXT_RE = /[^/]\.(?:md|markdown)$/i;
const IMMUTABLE_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const IMMUTABLE_TAG_RE = /^(?:refs\/tags\/)?v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function normalizePosixPath(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

export function stripTrailingNewline(val) {
  return String(val ?? '').replace(/\r?\n$/, '');
}

function isAccessDeniedError(err) {
  return Boolean(err && (err.code === 'EACCES' || err.code === 'EPERM'));
}

function isSameOrInsidePath(childPath, parentPath) {
  const child = CASE_FOLD ? childPath.toLowerCase() : childPath;
  const parent = CASE_FOLD ? parentPath.toLowerCase() : parentPath;
  const rel = path.relative(parent, child);
  const isEscape = rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);
  return rel === '' || !isEscape;
}

const ESSENTIAL_EXEC_ENV_KEYS = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'HOME', 'USERPROFILE', 'GIT_EXEC_PATH']);

export function buildSanitizedGitEnv(baseEnv = process.env) {
  const srcEnv = (baseEnv && typeof baseEnv === 'object') ? baseEnv : process.env;
  const env = {};
  for (const [k, v] of Object.entries(srcEnv)) {
    if (v !== undefined) env[k] = v;
  }
  if (srcEnv !== process.env) {
    const presentUpper = new Set(Object.keys(env).map(k => k.toUpperCase()));
    for (const [k, v] of Object.entries(process.env)) {
      const upper = k.toUpperCase();
      if (ESSENTIAL_EXEC_ENV_KEYS.has(upper) && !presentUpper.has(upper) && v !== undefined) {
        env[k] = v;
        presentUpper.add(upper);
      }
    }
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      (upper.startsWith('GIT_') && upper !== 'GIT_EXEC_PATH')
      || upper === 'LANGUAGE'
      || upper === 'LANG'
      || upper.startsWith('LC_')
    ) {
      delete env[key];
    }
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  env.LANG = 'C';
  return env;
}

export function gitExecRaw(cwd, args, env = process.env) {
  const res = spawnSync('git', [...SAFE_GIT_CONFIG, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildSanitizedGitEnv(env),
  });
  if (res.error) {
    return {
      ok: false,
      status: null,
      signal: res.signal ?? null,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: res.error.message,
      errorCode: res.error.code || 'SPAWN_ERROR',
    };
  }
  if (res.signal) {
    return {
      ok: false,
      status: null,
      signal: res.signal,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: typeof res.stderr === 'string' && res.stderr ? res.stderr : `terminated by signal ${res.signal}`,
      errorCode: 'SIGNAL',
    };
  }
  return {
    ok: res.status === 0,
    status: res.status,
    signal: null,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    errorCode: null,
  };
}

export function formatGitFailure(cmdDesc, res) {
  if (!res) return `${cmdDesc} failed`;
  const detail = String(res.stderr || '').trim();
  if (res.errorCode) return `${cmdDesc} failed (${res.errorCode}): ${detail || 'unknown error'}`;
  if (res.signal) return `${cmdDesc} terminated by signal ${res.signal}`;
  return `${cmdDesc} failed (exit ${res.status})${detail ? `: ${detail}` : ''}`;
}

export function isNotGitParentSearchStderr(stderr) {
  return /not a git repository \(or any (?:of the parent directories|parent up to mount point)/i.test(
    String(stderr || '')
  );
}

export function isGitPermissionFailure(res, targetDir = null) {
  if (!res) return false;
  if (res.errorCode === 'EACCES' || res.errorCode === 'EPERM') return true;
  const stderr = String(res.stderr || '');
  if (/permission denied|operation not permitted/i.test(stderr)) return true;
  const probeGitdirTarget = (rawTarget, baseDir) => {
    const candidate = path.isAbsolute(rawTarget) ? rawTarget : (baseDir ? path.resolve(baseDir, rawTarget) : rawTarget);
    for (const p of [candidate, path.join(candidate, 'HEAD')]) {
      try {
        fs.accessSync(p, fs.constants.R_OK);
      } catch (err) {
        if (isAccessDeniedError(err)) return true;
      }
    }
    return false;
  };
  // Linked worktree gitfiles pointing to a sandbox-blocked gitdir report either:
  //   fatal: not a git repository: <target>                               (older Git / macOS)
  //   fatal: gitfile does not point to a valid repository: <gitfile>      (Git 2.48+ / Linux)
  // Probe <target> (and <target>/HEAD) to distinguish EACCES/EPERM from deleted/moved ENOENT.
  const directMatch = stderr.match(/not a git repository: ([^\r\n]+)/i);
  if (directMatch && directMatch[1]) {
    if (probeGitdirTarget(directMatch[1], targetDir)) return true;
  }
  const gitfileMatch = stderr.match(/gitfile does not point to a valid repository: ([^\r\n]+)/i);
  if (gitfileMatch && gitfileMatch[1]) {
    const rawGitfile = gitfileMatch[1];
    const gitfilePath = path.isAbsolute(rawGitfile)
      ? rawGitfile
      : (targetDir ? path.resolve(targetDir, rawGitfile) : rawGitfile);
    try {
      const content = fs.readFileSync(gitfilePath, 'utf8');
      const gdMatch = content.match(/^gitdir:\s*([^\r\n]+)/m);
      if (gdMatch && gdMatch[1]) {
        if (probeGitdirTarget(gdMatch[1], path.dirname(gitfilePath))) return true;
      }
    } catch (err) {
      if (isAccessDeniedError(err)) return true;
    }
  }
  return false;
}

function probeReadableGitEntry(entryPath, st) {
  try {
    if (st.isDirectory()) {
      fs.accessSync(entryPath, fs.constants.R_OK | fs.constants.X_OK);
      for (const child of ['HEAD', 'config']) {
        try {
          fs.accessSync(path.join(entryPath, child), fs.constants.R_OK);
        } catch (err) {
          if (isAccessDeniedError(err)) return { blocked: true, error: err.message };
        }
      }
    } else if (st.isFile()) {
      fs.accessSync(entryPath, fs.constants.R_OK);
    } else if (st.isSymbolicLink()) {
      try {
        const targetSt = fs.statSync(entryPath);
        if (targetSt.isDirectory()) {
          fs.accessSync(entryPath, fs.constants.R_OK | fs.constants.X_OK);
          for (const child of ['HEAD', 'config']) {
            try {
              fs.accessSync(path.join(entryPath, child), fs.constants.R_OK);
            } catch (err) {
              if (isAccessDeniedError(err)) return { blocked: true, error: err.message };
            }
          }
        } else if (targetSt.isFile()) {
          fs.accessSync(entryPath, fs.constants.R_OK);
        }
      } catch (err) {
        if (isAccessDeniedError(err)) return { blocked: true, error: err.message };
      }
    }
  } catch (err) {
    if (isAccessDeniedError(err)) return { blocked: true, error: err.message };
  }
  return { blocked: false, error: null };
}

function probeDirGitMarker(cur) {
  const dotGitPath = path.join(cur, '.git');
  try {
    const dotGitSt = fs.lstatSync(dotGitPath);
    const perm = probeReadableGitEntry(dotGitPath, dotGitSt);
    if (perm.blocked) {
      return { found: false, blocked: true, markerPath: null, error: perm.error };
    }
    return { found: true, blocked: false, markerPath: dotGitPath, error: null };
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { found: false, blocked: true, markerPath: null, error: err.message };
    }
    if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      return { found: true, blocked: false, markerPath: dotGitPath, error: err.message };
    }
  }
  const headPath = path.join(cur, 'HEAD');
  try {
    const headSt = fs.lstatSync(headPath);
    if (headSt.isFile() || headSt.isSymbolicLink()) {
      const objPath = path.join(cur, 'objects');
      const refPath = path.join(cur, 'refs');
      const objSt = fs.statSync(objPath);
      const refSt = fs.statSync(refPath);
      if (objSt.isDirectory() && refSt.isDirectory()) {
        try {
          fs.accessSync(headPath, fs.constants.R_OK);
          fs.accessSync(objPath, fs.constants.R_OK | fs.constants.X_OK);
          fs.accessSync(refPath, fs.constants.R_OK | fs.constants.X_OK);
        } catch (err) {
          if (isAccessDeniedError(err)) {
            return { found: false, blocked: true, markerPath: null, error: err.message };
          }
        }
        return { found: true, blocked: false, markerPath: cur, error: null };
      }
    }
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { found: false, blocked: true, markerPath: null, error: err.message };
    }
    if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      return { found: true, blocked: false, markerPath: cur, error: err.message };
    }
  }
  return { found: false, blocked: false, markerPath: null, error: null };
}

export function hasGitMarkerInTree(startDir) {
  let cur;
  try {
    cur = fs.realpathSync(path.resolve(startDir));
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { found: false, blocked: true, markerPath: null, error: err.message };
    }
    return {
      found: true,
      blocked: false,
      markerPath: path.resolve(startDir),
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let startDev = null;
  try {
    startDev = fs.statSync(cur, { bigint: true }).dev;
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { found: false, blocked: true, markerPath: null, error: err.message };
    }
    return {
      found: true,
      blocked: false,
      markerPath: cur,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  for (;;) {
    const hit = probeDirGitMarker(cur);
    if (hit.blocked || hit.found || hit.error) return hit;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    try {
      if (fs.statSync(parent, { bigint: true }).dev !== startDev) break;
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { found: false, blocked: true, markerPath: null, error: err.message };
      }
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return { found: true, blocked: false, markerPath: parent, error: err.message };
      }
      break;
    }
    cur = parent;
  }
  return { found: false, blocked: false, markerPath: null, error: null };
}

export function inspectNotGitRepoResult(dir, res) {
  if (
    !res
    || res.errorCode
    || res.signal
    || res.status !== 128
    || !isNotGitParentSearchStderr(res.stderr)
  ) {
    return { confirmedNonGit: false, blocked: false, markerPath: null, error: null };
  }
  const marker = hasGitMarkerInTree(dir);
  if (marker.blocked) {
    return { confirmedNonGit: false, blocked: true, markerPath: null, error: marker.error };
  }
  if (marker.found || marker.error) {
    return {
      confirmedNonGit: false,
      blocked: false,
      markerPath: marker.markerPath,
      error: marker.error,
    };
  }
  return { confirmedNonGit: true, blocked: false, markerPath: null, error: null };
}

export function findInterveningDotGitMarker(startDir, stopBeforeDir) {
  let cur;
  let stopDir;
  try {
    cur = fs.realpathSync.native(path.resolve(startDir));
    stopDir = fs.realpathSync.native(path.resolve(stopBeforeDir));
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { found: false, blocked: true, markerPath: null, error: err.message };
    }
    return {
      found: true,
      blocked: false,
      markerPath: path.resolve(startDir),
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const stopKey = CASE_FOLD ? stopDir.toLowerCase() : stopDir;
  while (isSameOrInsidePath(cur, stopDir)) {
    const curKey = CASE_FOLD ? cur.toLowerCase() : cur;
    if (curKey === stopKey) break;
    const hit = probeDirGitMarker(cur);
    if (hit.blocked || hit.found || hit.error) return hit;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { found: false, blocked: false, markerPath: null, error: null };
}

export function inspectGitWorktree(realRepoDir, env = process.env) {
  const insideRes = gitExecRaw(realRepoDir, ['rev-parse', '--is-inside-work-tree'], env);
  if (!insideRes.ok) {
    const notGit = inspectNotGitRepoResult(realRepoDir, insideRes);
    if (notGit.blocked) {
      return {
        ok: false,
        gitTop: null,
        confirmedNonGit: false,
        notWorkTree: false,
        sandboxBlocked: true,
        error: `Permission denied inspecting Git repository markers: ${notGit.error}`,
      };
    }
    if (notGit.confirmedNonGit) {
      return {
        ok: false,
        gitTop: null,
        confirmedNonGit: true,
        notWorkTree: true,
        sandboxBlocked: false,
        error: `Not a Git work-tree: ${realRepoDir}`,
      };
    }
    if (notGit.markerPath || notGit.error) {
      return {
        ok: false,
        gitTop: null,
        confirmedNonGit: false,
        notWorkTree: false,
        sandboxBlocked: false,
        error: `Corrupt or unreadable Git metadata at "${notGit.markerPath || realRepoDir}" (${notGit.error || formatGitFailure('git rev-parse', insideRes)})`,
      };
    }
    if (insideRes.errorCode === 'ENOENT') {
      const marker = hasGitMarkerInTree(realRepoDir);
      if (marker.blocked) {
        return {
          ok: false,
          gitTop: null,
          confirmedNonGit: false,
          notWorkTree: false,
          sandboxBlocked: true,
          error: `Permission denied inspecting Git repository markers: ${marker.error}`,
        };
      }
      return {
        ok: false,
        gitTop: null,
        confirmedNonGit: false,
        notWorkTree: false,
        sandboxBlocked: false,
        error: formatGitFailure('git rev-parse --is-inside-work-tree', insideRes),
      };
    }
    const isPerm = isGitPermissionFailure(insideRes, realRepoDir);
    return {
      ok: false,
      gitTop: null,
      confirmedNonGit: false,
      notWorkTree: false,
      sandboxBlocked: isPerm,
      error: isPerm
        ? `Permission denied accessing Git metadata: ${formatGitFailure('git rev-parse --is-inside-work-tree', insideRes)}`
        : `Corrupt or unreadable Git metadata at "${realRepoDir}" (${formatGitFailure('git rev-parse --is-inside-work-tree', insideRes)})`,
    };
  }
  if (stripTrailingNewline(insideRes.stdout) !== 'true') {
    return {
      ok: false,
      gitTop: null,
      confirmedNonGit: false,
      notWorkTree: true,
      sandboxBlocked: false,
      error: `Not a Git work-tree: ${realRepoDir}`,
    };
  }

  const topRes = gitExecRaw(realRepoDir, ['rev-parse', '--show-toplevel'], env);
  const rawTop = stripTrailingNewline(topRes.stdout);
  if (!topRes.ok || !rawTop) {
    const isPerm = isGitPermissionFailure(topRes, realRepoDir);
    return {
      ok: false,
      gitTop: null,
      confirmedNonGit: false,
      notWorkTree: false,
      sandboxBlocked: isPerm,
      error: !topRes.ok
        ? formatGitFailure('git rev-parse --show-toplevel', topRes)
        : 'git rev-parse --show-toplevel returned empty output',
    };
  }
  let gitTop;
  try {
    gitTop = fs.realpathSync(rawTop);
  } catch (err) {
    const isPerm = isAccessDeniedError(err);
    return {
      ok: false,
      gitTop: null,
      confirmedNonGit: false,
      notWorkTree: false,
      sandboxBlocked: isPerm,
      error: `Cannot resolve Git top-level "${rawTop}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const intervening = findInterveningDotGitMarker(realRepoDir, gitTop);
  if (intervening.blocked) {
    return {
      ok: false,
      gitTop: null,
      confirmedNonGit: false,
      notWorkTree: false,
      sandboxBlocked: true,
      error: `Permission denied inspecting Git repository markers: ${intervening.error}`,
    };
  }
  if (intervening.found || intervening.error) {
    return {
      ok: false,
      gitTop: null,
      confirmedNonGit: false,
      notWorkTree: false,
      sandboxBlocked: false,
      error: `Corrupt or unreadable Git metadata at "${intervening.markerPath || realRepoDir}" (skipped during Git discovery in favor of parent repository "${gitTop}")`,
    };
  }
  return { ok: true, gitTop, confirmedNonGit: false, notWorkTree: false, sandboxBlocked: false, error: null };
}

export function isVolatileExternalAllowed(env = process.env) {
  const v = env?.TRUST_GATES_ALLOW_VOLATILE_EXTERNAL;
  return v === '1' || v === 'true';
}

export function isImmutableRef(val) {
  if (typeof val !== 'string') return false;
  if (!val || /\s/.test(val) || CONTROL_CHAR_RE.test(val)) return false;
  if (IMMUTABLE_SHA_RE.test(val)) return true;
  if (IMMUTABLE_TAG_RE.test(val) && !val.endsWith('.lock')) {
    return true;
  }
  return false;
}

export function isSafeSchemaUri(val) {
  return typeof val === 'string' && val.length > 0 && !/\s/.test(val) && !CONTROL_CHAR_RE.test(val);
}

export function isSafeRelPath(val) {
  if (typeof val !== 'string' || !val) return false;
  if (CONTROL_CHAR_RE.test(val) || val.includes('\\')) return false;
  if (/^[/\s]|[/\s]$/.test(val)) return false;
  if (/^[A-Za-z]:/.test(val) || val.includes('//')) return false;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(val)) return false;
  if (/(?:^|\/)\.[Gg][Ii][Tt]\.*(?:\/|$)/.test(val)) return false;
  return true;
}

export function isSafeRelMarkdownPath(val) {
  return isSafeRelPath(val) && MARKDOWN_EXT_RE.test(val);
}

function makeSlug(text, maxLen = 40, fallback = 'repo') {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || fallback;
}

// Canonical repoId normalization so external state-root keys stay consistent across companion skills.
export function normalizeRepoId(rawUrl) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('local:')) {
    const localBody = trimmed.slice('local:'.length);
    if (!localBody || localBody.includes('\\') || /[\s/]$/.test(localBody)) return null;
    const normalized = normalizePosixPath(localBody);
    if (normalized === '/' || !/^(?:\/|[A-Za-z]:\/)/.test(normalized)) return null;
    if (/(?:^|\/)\.\.?(?:\/|$)|\/\//.test(normalized)) return null;
    return `local:${normalized}`;
  }

  if (/\s/.test(trimmed)) return null;

  let hostPart = null;
  let repoPath = null;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const rawAfterScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const rawBeforeQuery = rawAfterScheme.split(/[?#]/, 1)[0];
    if (rawBeforeQuery.includes('\\') || /%5c/i.test(rawBeforeQuery)) return null;
    const slashIdx = rawBeforeQuery.indexOf('/');
    const rawPathOnly = slashIdx >= 0 ? rawBeforeQuery.slice(slashIdx) : '';
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPathOnly)) return null;
    let parsed;
    try { parsed = new URL(trimmed); } catch { return null; }
    if (parsed.protocol === 'file:') {
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') return null;
      try {
        let fsPath = decodeURIComponent(parsed.pathname);
        if (!fsPath || /(?:^|\/)\.\.?(?:\/|$)/.test(fsPath)) return null;
        if (/^\/[A-Za-z]:\//.test(fsPath)) fsPath = fsPath.slice(1);
        fsPath = fsPath.replace(/\/+$/, '') || '/';
        return normalizeRepoId(`local:${fsPath}`);
      } catch { return null; }
    }
    if (!parsed.hostname) return null;
    const hostLower = parsed.hostname.toLowerCase();
    const defaultPort =
      (parsed.protocol === 'https:' && parsed.port === '443') ||
      (parsed.protocol === 'http:' && parsed.port === '80') ||
      (parsed.protocol === 'ssh:' && parsed.port === '22') ||
      (parsed.protocol === 'git:' && parsed.port === '9418');
    hostPart = parsed.port && !defaultPort ? `${hostLower}:${parsed.port}` : hostLower;
    repoPath = parsed.pathname;
  } else {
    if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;
    const hostPortMatch = trimmed.match(/^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?:[0-9]+)\/([^\\]+)$/);
    if (hostPortMatch) {
      hostPart = hostPortMatch[1].toLowerCase();
      repoPath = hostPortMatch[2];
    } else {
      const scpMatch = trimmed.match(/^(?:[^@/:]+@)?([A-Za-z0-9][A-Za-z0-9._-]*):([^\\]+)$/);
      if (scpMatch) {
        hostPart = scpMatch[1].toLowerCase();
        repoPath = scpMatch[2];
      } else if (!trimmed.includes(':') && trimmed.includes('/')) {
        const cleaned = trimmed.replace(/\/+$/g, '').replace(/\.git$/i, '');
        if (/\.git$/i.test(cleaned)) return null;
        const parts = cleaned.split('/').map(s => s.toLowerCase());
        if (parts.length < 3 || parts.some(s => !s || s === '.' || s === '..' || !/^[a-z0-9._+-]+$/.test(s))) {
          return null;
        }
        if (parts[0] === 'local' || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(parts[0])) return null;
        return parts.join('/');
      } else {
        return null;
      }
    }
  }

  const cleanedPath = String(repoPath ?? '').replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (/\.git$/i.test(cleanedPath)) return null;
  const segments = cleanedPath.split('/').map(s => s.toLowerCase());
  if (
    !hostPart ||
    hostPart === 'local' ||
    hostPart.startsWith('local:') ||
    /^[a-z]:/.test(hostPart) ||
    !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[0-9]+)?$/.test(hostPart) ||
    segments.length < 2 ||
    segments.some(s => !s || s === '.' || s === '..' || !/^[a-z0-9._+-]+$/.test(s))
  ) {
    return null;
  }
  return `${hostPart}/${segments.join('/')}`;
}

export function deriveRepoKey(repoId) {
  if (typeof repoId !== 'string' || !repoId.trim()) {
    throw new Error('repoId must be a non-empty string');
  }
  const digest = crypto.createHash('sha256').update(repoId, 'utf8').digest('hex').slice(0, 12);
  const slugSource = repoId.startsWith('local:') ? path.basename(repoId.slice('local:'.length)) : repoId;
  return `${makeSlug(slugSource, 40, 'repo')}-${digest}`;
}

export function deriveWorktreeKey(worktreePath) {
  const normWt = normalizePosixPath(String(worktreePath ?? ''));
  const digest = crypto.createHash('sha256').update(normWt, 'utf8').digest('hex').slice(0, 12);
  return `${makeSlug(path.basename(normWt), 40, 'worktree')}-${digest}`;
}

function expandUserHome(rawPath, homeDir = os.homedir()) {
  if (typeof rawPath !== 'string') {
    throw new Error('Invalid path: must be a non-empty path string');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error('Invalid path: must be a non-empty path string');
  }
  if (trimmed === '~' || /^~[\\/]+$/.test(trimmed)) {
    throw new Error(`Invalid home path "${rawPath}": bare "~" and "~/" are not allowed`);
  }
  if (trimmed.startsWith('~/') || (process.platform === 'win32' && trimmed.startsWith('~\\'))) {
    const expanded = path.join(homeDir, trimmed.slice(2));
    if (path.resolve(expanded) === path.resolve(homeDir)) {
      throw new Error(`Invalid home path "${rawPath}": bare "~" and "~/" are not allowed`);
    }
    return expanded;
  }
  return trimmed;
}

export function resolveExternalRoot({ env = process.env, homeDir = os.homedir() } = {}) {
  if (typeof env?.TRUST_GATES_HOME === 'string' && env.TRUST_GATES_HOME.trim()) {
    return {
      source: 'env_trust_gates_home',
      externalRoot: path.resolve(expandUserHome(env.TRUST_GATES_HOME, homeDir)),
    };
  }
  if (typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) {
    const rawXdg = env.XDG_CONFIG_HOME.trim();
    if (path.isAbsolute(rawXdg) && !rawXdg.includes('\0')) {
      return {
        source: 'env_xdg',
        externalRoot: path.join(path.resolve(rawXdg), 'trust-gates'),
      };
    }
  }
  return {
    source: 'default_xdg',
    externalRoot: path.join(path.resolve(homeDir), '.config', 'trust-gates'),
  };
}

export function resolveExternalPaths({
  repoId, worktreePath = null, isLinkedWorktree = false, externalDir = undefined,
  env = process.env, homeDir = os.homedir(),
} = {}) {
  const repoKey = deriveRepoKey(repoId);
  const linked = Boolean(isLinkedWorktree);
  const worktreeKey = linked ? deriveWorktreeKey(worktreePath ?? repoId) : null;

  let source;
  let externalRoot = null;
  let resolvedExternalDir;
  if (externalDir !== undefined) {
    source = 'cli';
    resolvedExternalDir = path.resolve(expandUserHome(externalDir, homeDir));
  } else {
    const resolved = resolveExternalRoot({ env, homeDir });
    source = resolved.source;
    externalRoot = resolved.externalRoot;
    resolvedExternalDir = path.join(externalRoot, 'projects', repoKey);
  }

  const worktreesDir = path.join(resolvedExternalDir, 'worktrees');
  const worktreeDir = linked ? path.join(worktreesDir, worktreeKey) : null;
  const ephemeralRoot = linked ? worktreeDir : resolvedExternalDir;
  return {
    source,
    externalRoot,
    repoKey,
    isLinkedWorktree: linked,
    worktreeKey,
    externalDir: resolvedExternalDir,
    worktreesDir,
    worktreeDir,
    ephemeralRoot,
    runtimeDir: path.join(ephemeralRoot, 'runtime'),
    configPath: path.join(resolvedExternalDir, V2_EXT_CONFIG_FILENAME),
    legacyConfigPath: path.join(resolvedExternalDir, LEGACY_EXT_CONFIG_FILENAME),
    baselinePath: path.join(resolvedExternalDir, V2_EXT_BASELINE_FILENAME),
    legacyBaselinePath: path.join(resolvedExternalDir, LEGACY_EXT_BASELINE_FILENAME),
    defaultRulesPath: path.join(resolvedExternalDir, V2_EXT_DEFAULT_RULES_FILENAME),
  };
}

export function detectRepoIdentity(realRepoDir, execGitFn = null, { preferredRemote = null, env = process.env } = {}) {
  const runGit = execGitFn ?? ((dir, args) => {
    const res = gitExecRaw(dir, args, env);
    return res.ok ? res.stdout : null;
  });
  const requireGitPath = (args, label) => {
    if (execGitFn) {
      const val = stripTrailingNewline(execGitFn(realRepoDir, args));
      if (!val) throw new Error(`Corrupt or unreadable Git metadata at "${realRepoDir}" (${label} returned empty output)`);
      return val;
    }
    const res = gitExecRaw(realRepoDir, args, env);
    const val = stripTrailingNewline(res.stdout);
    if (!res.ok || !val) {
      const isPerm = isGitPermissionFailure(res, realRepoDir);
      const detail = !res.ok ? formatGitFailure(label, res) : `${label} returned empty output`;
      const err = new Error(isPerm ? `Permission denied accessing Git metadata: ${detail}` : `Corrupt or unreadable Git metadata at "${realRepoDir}" (${detail})`);
      if (isPerm) {
        err.sandboxBlocked = true;
        err.code = 'EACCES';
      }
      throw err;
    }
    return val;
  };
  const wt = inspectGitWorktree(realRepoDir, env);
  if (!wt.ok) {
    const err = new Error(wt.error);
    if (wt.sandboxBlocked) {
      err.sandboxBlocked = true;
      err.code = 'EACCES';
    } else {
      err.sandboxBlocked = false;
    }
    throw err;
  }
  const gitTop = wt.gitTop;
  const gitDirRaw = requireGitPath(['rev-parse', '--absolute-git-dir'], 'git rev-parse --absolute-git-dir');
  const gitDir = path.resolve(gitDirRaw);
  const commonDirRaw = requireGitPath(['rev-parse', '--git-common-dir'], 'git rev-parse --git-common-dir');
  const gitCommonDir = path.resolve(path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(realRepoDir, commonDirRaw));

  let isLinkedWorktree = false;
  if (gitDir && gitCommonDir) {
    try { isLinkedWorktree = fs.realpathSync(gitDir) !== fs.realpathSync(gitCommonDir); }
    catch { isLinkedWorktree = gitDir !== gitCommonDir; }
  }

  // Resolve primary worktree root for local:<path> stability across linked worktrees.
  let primaryAnchor = gitTop;
  if (isLinkedWorktree && gitCommonDir) {
    const wtList = runGit(realRepoDir, ['worktree', 'list', '--porcelain']);
    if (wtList) {
      const m = wtList.match(/^worktree ([^\r\n]+)$/m);
      if (m && m[1]) {
        try { primaryAnchor = fs.realpathSync(m[1]); }
        catch { primaryAnchor = path.resolve(m[1]); }
      }
    }
  }

  const remotesRaw = runGit(realRepoDir, ['remote']);
  const remoteNames = remotesRaw ? remotesRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
  const remotes = [];
  for (const name of remoteNames) {
    const url = runGit(realRepoDir, ['remote', 'get-url', name])?.trim();
    const norm = url ? normalizeRepoId(url) : null;
    if (norm) remotes.push({ name, url, repoId: norm });
  }

  const distinctIds = [...new Set(remotes.map(r => r.repoId))];
  let repoId = null;
  let remoteAmbiguous = false;
  if (preferredRemote) {
    const chosen = remotes.find(r => r.name === preferredRemote);
    if (!chosen) throw new Error(`Unknown or unnormalizable remote "${preferredRemote}"`);
    repoId = chosen.repoId;
  } else if (distinctIds.length === 1) {
    repoId = distinctIds[0];
  } else if (distinctIds.length > 1) {
    const origin = remotes.find(r => r.name === 'origin');
    repoId = origin ? origin.repoId : distinctIds[0];
    remoteAmbiguous = true;
  } else {
    repoId = normalizeRepoId(`local:${normalizePosixPath(primaryAnchor)}`);
  }

  return {
    gitTop,
    gitDir,
    gitCommonDir,
    isLinkedWorktree,
    worktreePath: gitTop,
    primaryAnchor,
    repoId,
    candidateRepoIds: distinctIds.length > 0 ? distinctIds : [repoId],
    remoteAmbiguous,
  };
}

export function getVolatileDirs(env = process.env) {
  const dirs = new Set();
  for (const cand of [os.tmpdir(), env?.TMPDIR, env?.TEMP, env?.TMP, '/tmp', '/var/tmp']) {
    if (typeof cand !== 'string' || !cand.trim()) continue;
    const abs = path.resolve(cand.trim());
    dirs.add(abs);
    try { dirs.add(fs.realpathSync(abs)); } catch {}
  }
  return [...dirs];
}

function isWeakeningGitignoreNegation(line) {
  if (!line.startsWith('!')) return false;
  const rawBody = line.slice(1);
  // Unescape Git .gitignore backslash escapes and case-fold so \! / \.local\. / .LOCAL. / RUNTIME cannot bypass detection.
  const body = rawBody.replace(/\\(.)/g, '$1').replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
  if (!body) return false;
  // Any wildcard (*, ?, [), runtime/, or .local. negation inside .trust-gates/.gitignore can unignore ephemeral files.
  if (/[*?[]/.test(rawBody) || /[*?[]/.test(body)) return true;
  if (body === 'runtime' || body.startsWith('runtime/') || /(?:^|\/)runtime(?:\/|$)/.test(body)) return true;
  if (body.includes('.local.')) return true;
  return false;
}

export function checkTrustGatesGitignoreContent(rawText) {
  const rawLines = String(rawText ?? '').split(/\r?\n/).map(l => l.replace(/\r$/, ''));
  const nonCommentRaw = rawLines.filter(l => l.trim() && !l.trimStart().startsWith('#'));
  // Leading whitespace changes Git ignore matching semantics, so required entries must start at column 0.
  const missing = REQUIRED_GITIGNORE_ENTRIES.filter(req => !nonCommentRaw.includes(req));
  const negations = nonCommentRaw.map(l => l.trim()).filter(isWeakeningGitignoreNegation);
  return { ok: missing.length === 0 && negations.length === 0, missing, negations };
}
