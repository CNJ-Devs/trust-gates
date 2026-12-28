import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

// Canonical repoId normalization matching OFIDD so external state-root keys stay consistent across companion skills.
export function normalizeRepoId(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;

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
    if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) return null;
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

export function detectRepoIdentity(realRepoDir, execGitFn, { preferredRemote = null } = {}) {
  const gitTopRaw = execGitFn(realRepoDir, ['rev-parse', '--show-toplevel']);
  const gitTop = gitTopRaw ? fs.realpathSync(gitTopRaw.trim()) : realRepoDir;
  const gitDirRaw = execGitFn(realRepoDir, ['rev-parse', '--absolute-git-dir']);
  const gitDir = gitDirRaw ? path.resolve(gitDirRaw.trim()) : null;
  const commonDirRaw = execGitFn(realRepoDir, ['rev-parse', '--git-common-dir']);
  const gitCommonDir = commonDirRaw
    ? path.resolve(path.isAbsolute(commonDirRaw.trim()) ? commonDirRaw.trim() : path.resolve(realRepoDir, commonDirRaw.trim()))
    : gitDir;

  let isLinkedWorktree = false;
  if (gitDir && gitCommonDir) {
    try { isLinkedWorktree = fs.realpathSync(gitDir) !== fs.realpathSync(gitCommonDir); }
    catch { isLinkedWorktree = gitDir !== gitCommonDir; }
  }

  // Resolve primary worktree root for local:<path> stability across linked worktrees.
  let primaryAnchor = gitTop;
  if (isLinkedWorktree && gitCommonDir) {
    const wtList = execGitFn(realRepoDir, ['worktree', 'list', '--porcelain']);
    if (wtList) {
      const m = wtList.match(/^worktree\s+(.+)$/m);
      if (m && m[1]) {
        try { primaryAnchor = fs.realpathSync(m[1].trim()); }
        catch { primaryAnchor = path.resolve(m[1].trim()); }
      }
    }
  }

  const remotesRaw = execGitFn(realRepoDir, ['remote']);
  const remoteNames = remotesRaw ? remotesRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
  const remotes = [];
  for (const name of remoteNames) {
    const url = execGitFn(realRepoDir, ['remote', 'get-url', name])?.trim();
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
