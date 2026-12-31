#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CONTROL_CHAR_RE, LEGACY_CONFIG_REL, LEGACY_EXT_BASELINE_FILENAME, LEGACY_EXT_CONFIG_FILENAME,
  LEGACY_LOCAL_CONFIG_REL, V2_CONFIG_REL, V2_DEFAULT_RULES_REL, V2_EXT_BASELINE_FILENAME,
  V2_EXT_CONFIG_FILENAME, V2_EXT_DEFAULT_RULES_FILENAME, V2_GITIGNORE_REL, V2_LOCAL_CONFIG_REL,
  V2_RUNTIME_DIR_REL, V2_STATE_DIR, buildSanitizedGitEnv, checkTrustGatesGitignoreContent,
  detectRepoIdentity, findInterveningDotGitMarker, formatGitFailure, getVolatileDirs, gitExecRaw,
  hasGitMarkerInTree, inspectGitWorktree, inspectNotGitRepoResult, isGitPermissionFailure,
  isImmutableRef, isSafeRelMarkdownPath, isSafeSchemaUri, isVolatileExternalAllowed,
  normalizeRepoId, resolveExternalPaths, stripTrailingNewline,
} from './setup-utils.mjs';

export const DEFAULT_CONFIG_PATH = V2_CONFIG_REL;
export const LEGACY_CONFIG_PATH = LEGACY_CONFIG_REL;
export const BASELINE_CONFIG_FILENAME = V2_EXT_BASELINE_FILENAME;
export const LEGACY_BASELINE_CONFIG_FILENAME = LEGACY_EXT_BASELINE_FILENAME;
export const RECEIPT_ENV_VAR = 'TRUST_GATES_RECEIPT_PATH';
export const VALID_MODES = new Set(['uncommitted', 'branch']);
const V1_CONFIG_ALLOWED_KEYS = new Set(['version', 'receiptPath', 'gates']);
const V2_IN_REPO_ALLOWED_KEYS = new Set(['$schema', 'version', 'ref', 'receiptPath', 'rulesFile', 'gates']);
const V2_EXTERNAL_ALLOWED_KEYS = new Set(['$schema', 'version', 'ref', 'repoId', 'receiptPath', 'rulesFile', 'gates']);
const GATE_ENTRY_ALLOWED_KEYS = new Set(['id', 'command', 'budgetMs', 'allowSkipped']);
const CHANGE_GATES_ALLOWED_KEYS = new Set(['$schema', 'version', 'gates']);
const OVERRIDE_ALLOWED_KEYS = new Set(['$schema', 'version', 'receiptPath']);
const HASH16_RE = /^[0-9a-f]{16}$/;

const TEST_FILE_RE = /(?:(^|\/)(tests?|__tests__|e2e|spec|specs)\/.*|\.(test|spec)\.[^/]+$)/i;
const GATE_FILE_RE =
  /^(?:Makefile|\.github\/workflows\/.+|\.gitlab-ci\.yml|\.gitlab\/ci\/.+|(?:skills\/[^/]+\/)?scripts\/(?:trust-gates\/.+|(?:verify|check-|smoke-test|gate|run-|inspect-setup|setup-utils).*))$/i;
const ASSERT_RE = new RegExp(
  '(?:\\b(?:expect|assert(?:\\.[a-zA-Z0-9_]+)?)\\s*\\(|\\bassert(?:_eq|_ne|_matches)?!\\s*\\(' +
    '|(?:^|\\n)[ \\t]*assert\\b|\\bprocess\\.exit\\s*\\(|\\bsys\\.exit\\s*\\(|\\bexit\\s+1\\b|\\bthrow\\b)',
  'g'
);
const SKIP_SOURCE_RE = new RegExp(
  '(?:\\bt\\.(?:skip|todo)\\s*\\(|\\.(?:skip|todo|only)\\s*\\(|\\b(?:xit|xtest|xdescribe|fit|fdescribe)\\s*\\(' +
    '|\\{[^}\\r\\n]*\\b(?:skip|todo|only)\\s*:\\s*(?:true\\b|[\'"]))',
  'g'
);
const CI_DEMOTION_RE = new RegExp(
  '(?:(?:^[ \\t]*(?:-\\s+)?|[{,]\\s*)(?:' +
    'continue-on-error\\s*:\\s*(?:"|\')?true\\b' +
    '|if\\s*:\\s*(?:"|\')?false\\b' +
    '|allow_failure\\s*:\\s*(?:"|\')?true\\b' +
    '|when\\s*:\\s*(?:"|\')?(?:never|manual)\\b' +
    '|exit_codes\\s*:' +
  ')|\\|\\|\\s*true\\b)',
  'gim'
);
const CI_STEP_RE = /^[ \t]*(?:-\s*)?(?:run|uses)\s*:/gm;
const GITLAB_CI_FILE_RE = /^(?:\.gitlab-ci\.yml|\.gitlab\/ci\/.+)$/i;
const GITLAB_RESERVED_KEYS = new Set([
  'stages', 'variables', 'default', 'include', 'workflow', 'image',
  'services', 'before_script', 'after_script', 'cache', 'spec',
]);
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });

const normalizeRelPath = (p) => {
  const s = process.platform === 'win32' ? String(p ?? '').replace(/\\/g, '/') : String(p ?? '');
  return s.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
};

const isTestFilePath = p => TEST_FILE_RE.test(normalizeRelPath(p));
const isCriticalGateFile = p => GATE_FILE_RE.test(normalizeRelPath(p));
const countMatches = (text, re) => (text.match(re) ?? []).length;
const toGitRootPath = (prefix, rel) => [normalizeRelPath(prefix).replace(/\/+$/, ''), normalizeRelPath(rel)].filter(Boolean).join('/');
function toRepoRelPath(prefix, topPath) {
  const n = normalizeRelPath(topPath);
  if (!prefix) return n;
  if (n === prefix) return '';
  if (n.startsWith(`${prefix}/`)) return n.slice(prefix.length + 1);
  return n;
}

export function execGit(repoDir, args, strict = false, encoding = 'utf8', env = process.env) {
  try {
    return execFileSync('git', args, {
      cwd: repoDir, encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER,
      env: buildSanitizedGitEnv(env),
    });
  } catch (err) {
    if (err?.code === 'ENOBUFS') {
      throw new Error(`git_diff_overflow: git ${args[0] ?? 'command'} output exceeded ${GIT_MAX_BUFFER} bytes`);
    }
    if (!strict) return null;
    const msg = (typeof err?.stderr === 'string' && err.stderr.trim())
      || (Buffer.isBuffer(err?.stderr) && err.stderr.toString('utf8').trim())
      || (err instanceof Error ? err.message : String(err));
    throw new Error(`git ${args.join(' ')} failed: ${msg}`);
  }
}

const gitQuoted = (repoDir, args, env = process.env) => execGit(repoDir, ['-c', 'core.quotepath=false', ...args], true, 'utf8', env);
const gitBuf = (repoDir, args, env = process.env) => execGit(repoDir, ['-c', 'core.quotepath=false', ...args], true, 'buffer', env);
function gitNulTokens(repoDir, args, env = process.env) {
  const dashIdx = args.indexOf('--');
  const full = dashIdx >= 0 ? [...args.slice(0, dashIdx), '-z', ...args.slice(dashIdx)] : [...args, '-z'];
  const raw = gitBuf(repoDir, full, env);
  try { return UTF8_STRICT.decode(raw).split('\0'); }
  catch { throw new Error('non_utf8_git_path: non-UTF-8 filename in git status/diff cannot be evaluated safely'); }
}
export function execGitStatus(repoDir, args, encoding = 'utf8', env = process.env) {
  try {
    const stdout = execFileSync('git', args, {
      cwd: repoDir, encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER,
      env: buildSanitizedGitEnv(env),
    });
    return { status: 0, stdout };
  } catch (err) {
    if (err?.code === 'ENOBUFS') {
      throw new Error(`git_diff_overflow: git ${args[0] ?? 'command'} output exceeded ${GIT_MAX_BUFFER} bytes`);
    }
    if (typeof err?.status === 'number') {
      const stderr = (typeof err?.stderr === 'string' && err.stderr.trim())
        || (Buffer.isBuffer(err?.stderr) && err.stderr.toString('utf8').trim())
        || (err instanceof Error ? err.message : String(err));
      return { status: err.status, stdout: err.stdout ?? '', stderr };
    }
    throw new Error(`git ${args.join(' ')} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function gitCheckIgnoreNoIndex(gitTop, relFromTop) {
  const res = execGitStatus(gitTop, ['check-ignore', '--no-index', '-q', '--', relFromTop]);
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw new Error(`git_operational_error: git check-ignore failed (exit ${res.status}): ${res.stderr}`);
}

export function gitIsTrackedLiteral(gitTop, relFromTop) {
  const res = execGitStatus(gitTop, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', relFromTop]);
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw new Error(`git_operational_error: git ls-files failed (exit ${res.status}): ${res.stderr}`);
}

export function findTrackedEphemeralFiles(gitTop, repoPrefix = '') {
  const stateDirFromTop = toGitRootPath(repoPrefix, V2_STATE_DIR);
  const res = execGitStatus(gitTop, ['--literal-pathspecs', 'ls-files', '-z', '--', stateDirFromTop]);
  if (res.status !== 0) {
    throw new Error(`git_operational_error: git ls-files failed (exit ${res.status}): ${res.stderr}`);
  }
  const prefix = `${stateDirFromTop}/`;
  return res.stdout
    .split('\0')
    .filter(Boolean)
    .filter(f => {
      if (!f.startsWith(prefix)) return false;
      const sub = f.slice(prefix.length);
      return /^runtime(?:\/|$)/i.test(sub) || /(?:^|\/)[^/]*\.local\.[^/]*$/i.test(sub);
    });
}

export const showGitFile = (repoDir, prefix, ref, rel) => execGit(repoDir, ['show', `${ref}:${toGitRootPath(prefix, rel)}`]);
export const showGitFileStrict = (repoDir, prefix, ref, rel) => execGit(repoDir, ['show', `${ref}:${toGitRootPath(prefix, rel)}`], true);
export function showGitFileStrictUtf8(repoDir, prefix, ref, rel, label = rel) {
  const raw = execGit(repoDir, ['show', `${ref}:${toGitRootPath(prefix, rel)}`], true, 'buffer');
  try { return UTF8_STRICT.decode(raw); }
  catch { throw new Error(`${label} must be valid UTF-8: ${rel}`); }
}
export function inspectGitTreeEntry(repoDir, ref, rel) {
  const cleanRel = normalizeRelPath(rel).replace(/\/+$/, '');
  if (!cleanRel) return { exists: false, kind: 'missing', mode: null };
  const res = execGitStatus(repoDir, ['--literal-pathspecs', 'ls-tree', '-z', ref, '--', cleanRel]);
  if (res.status !== 0) {
    throw new Error(`git_operational_error: git ls-tree failed (exit ${res.status}): ${res.stderr}`);
  }
  if (!res.stdout) return { exists: false, kind: 'missing', mode: null };
  const entry = res.stdout.split('\0')[0];
  if (!entry) return { exists: false, kind: 'missing', mode: null };
  const mode = entry.split(' ', 1)[0];
  if (mode === '120000') return { exists: true, kind: 'symlink', mode };
  if (mode === '040000') return { exists: true, kind: 'dir', mode };
  if (mode === '160000') return { exists: true, kind: 'gitlink', mode };
  if (mode === '100644' || mode === '100755') return { exists: true, kind: 'file', mode };
  return { exists: true, kind: 'other', mode };
}
export const isGitTreeSymlink = (repoDir, ref, rel) => inspectGitTreeEntry(repoDir, ref, rel).kind === 'symlink';
export function isAccessDenied(err) {
  return Boolean(err && (err.code === 'EACCES' || err.code === 'EPERM'));
}
function resolveCommit(repoDir, ref, env = process.env) {
  if (typeof ref !== 'string' || !ref.trim()) return null;
  return execGit(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], false, 'utf8', env)?.trim() || null;
}

export function isSymlink(absPath) {
  try { return fs.lstatSync(absPath).isSymbolicLink(); } catch { return false; }
}

export function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl)); }
  catch { return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl)); }
}

export function parseCommonCli(usage, extraOptions = {}) {
  try {
    const { values } = parseArgs({
      options: {
        repo: { type: 'string', default: process.cwd() }, base: { type: 'string' },
        mode: { type: 'string', default: 'uncommitted' }, branch: { type: 'boolean', default: false },
        config: { type: 'string' }, workspace: { type: 'string' },
        external: { type: 'boolean', default: false }, 'external-dir': { type: 'string' },
        'in-repo': { type: 'boolean', default: false }, remote: { type: 'string' },
        'base-config': { type: 'string' },
        'change-gates': { type: 'string' }, 'expected-change-hash': { type: 'string' },
        'human-approved': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }, ...extraOptions,
      },
    });
    if (values.help) { process.stdout.write(usage); return null; }
    if (values['in-repo'] && (values.external || values.workspace !== undefined || values['external-dir'] !== undefined)) {
      throw new Error('--in-repo cannot be combined with --external, --workspace, or --external-dir');
    }
    if (values.workspace !== undefined && values['external-dir'] !== undefined && values.workspace !== values['external-dir']) {
      throw new Error('--workspace and --external-dir conflict; pass only one external directory');
    }
    return {
      ...values,
      workspace: values.workspace ?? values['external-dir'],
      mode: values.branch ? 'branch' : values.mode,
    };
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n${usage}`);
    process.exitCode = 1;
    return null;
  }
}

// Track quotes and flow delimiters across lines so CI triggers and jobs can be checked without a YAML dependency.
function scanYamlSyntaxLine(line, st) {
  let [esc, stripped, justClosed] = [false, '', false];
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (st.quote) {
      if (esc) esc = false;
      else if (st.quote === '"' && ch === '\\') esc = true;
      else if (st.quote === "'" && ch === "'" && line[i + 1] === "'") { stripped += ch; i += 1; }
      else if (ch === st.quote) { st.quote = null; justClosed = true; }
      stripped += ch;
      continue;
    }
    if (justClosed && !/\s/.test(ch)) {
      if (ch === '#') break;
      if (!/[:,\]\}]/.test(ch)) st.yamlError ??= 'unexpected trailing text after closing quote';
      justClosed = false;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
    const prev = stripped.trimEnd();
    const flowCtx = st.stack.length > 0 || prev === '' || /[:\-]$/.test(prev);
    if ((ch === '"' || ch === "'") && (prev === '' || /[:[\{-]$/.test(prev) || (st.stack.length && prev.endsWith(',')))) {
      st.quote = ch;
    } else if ((ch === '[' || ch === '{') && flowCtx) st.stack.push(ch);
    else if ((ch === ']' || ch === '}') && flowCtx && st.stack.pop() !== (ch === ']' ? '[' : '{')) {
      st.yamlError ??= `unexpected closing "${ch}"`;
    }
    stripped += ch;
  }
  return stripped;
}

function inspectCiWorkflowYaml(yamlText) {
  const [triggers, jobs] = [new Set(), new Set()];
  const st = { stack: [], quote: null, yamlError: null };
  let [section, sectionIndent, inFlowSeq, blockIndent, hasContent] = [null, null, false, null, false];
  const addFlow = txt => txt.replace(/^\[|\]$/g, '').split(',').forEach((tok) => {
    const k = tok.trim().replace(/^['"]|['"]$/g, '');
    if (k) triggers.add(k);
  });

  for (const line of String(yamlText ?? '').split(/\r?\n/)) {
    const emptyOrComment = !line.trim() || /^\s*#/.test(line);
    if (st.quote === null && emptyOrComment) continue;
    hasContent = true;
    if (st.quote === null && /^\t/.test(line)) st.yamlError ??= 'leading tab indentation is invalid in YAML';
    const indent = line.match(/^(\s*)/)[1].length;
    if (blockIndent !== null) { if (indent > blockIndent) continue; blockIndent = null; }
    const stripped = scanYamlSyntaxLine(line, st);
    if (st.quote === null && st.stack.length === 0 && /:\s*[|>][+-]?\d*\s*$/.test(stripped)) blockIndent = indent;
    if (emptyOrComment) continue;

    if (indent === 0 && !/^-/.test(line) && !inFlowSeq) {
      sectionIndent = null;
      const onMatch = stripped.match(/^(?:"on"|'on'|on)\s*:\s*(.*)$/);
      section = onMatch ? 'on' : (/^jobs\s*:/.test(line) ? 'jobs' : null);
      const inline = onMatch?.[1]?.trim();
      if (inline) { addFlow(inline); inFlowSeq = inline.startsWith('[') && !inline.endsWith(']'); }
      continue;
    }
    if (section === 'on' && (inFlowSeq || stripped.trim().startsWith('['))) {
      const flowTrim = stripped.trim();
      const closeIdx = flowTrim.indexOf(']');
      addFlow(closeIdx >= 0 ? flowTrim.slice(0, closeIdx + 1) : flowTrim);
      inFlowSeq = closeIdx < 0;
    } else if (section) {
      sectionIndent ??= indent;
      if (indent === sectionIndent) {
        const m = (section === 'on' ? stripped : line).match(
          section === 'on'
            ? /^\s*(?:-\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))\s*(?::|\s*$)/
            : /^\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_.-]+))\s*:/
        );
        if (m) (section === 'on' ? triggers : jobs).add(m[1] ?? m[2] ?? m[3]);
      }
    }
  }
  if (!hasContent) st.yamlError ??= 'empty YAML';
  else if (st.quote !== null) st.yamlError ??= `unclosed quote (${st.quote})`;
  else if (st.stack.length > 0) st.yamlError ??= `unclosed "${st.stack.at(-1)}"`;
  return { triggers, jobs, steps: countMatches(yamlText, CI_STEP_RE), yamlError: st.yamlError };
}

function inspectGitLabCiYaml(yamlText) {
  const jobs = new Set();
  const jobSteps = new Map();
  const st = { stack: [], quote: null, yamlError: null };
  let [curJob, scriptIndent, blockIndent, hasContent] = [null, null, null, false];
  const bump = (n = 1) => {
    if (curJob && !curJob.startsWith('.')) jobSteps.set(curJob, (jobSteps.get(curJob) ?? 0) + n);
  };

  for (const line of String(yamlText ?? '').split(/\r?\n/)) {
    const emptyOrComment = !line.trim() || /^\s*#/.test(line);
    if (st.quote === null && emptyOrComment) continue;
    hasContent = true;
    if (st.quote === null && /^\t/.test(line)) st.yamlError ??= 'leading tab indentation is invalid in YAML';
    const indent = line.match(/^(\s*)/)[1].length;
    if (blockIndent !== null) { if (indent > blockIndent) continue; blockIndent = null; }
    const stripped = scanYamlSyntaxLine(line, st);
    if (st.quote === null && st.stack.length === 0 && /:\s*[|>][+-]?\d*\s*$/.test(stripped)) blockIndent = indent;
    if (emptyOrComment) continue;

    if (indent === 0 && !/^-/.test(line)) {
      scriptIndent = null;
      const keyMatch = stripped.match(/^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^:\r\n]+(?::[^:\s\r\n]+)*)):(?:\s|$)/);
      const key = keyMatch ? (keyMatch[1] ?? keyMatch[2] ?? keyMatch[3]).trim() : null;
      curJob = key && !GITLAB_RESERVED_KEYS.has(key) ? key : null;
      if (curJob) {
        jobs.add(curJob);
        if (!curJob.startsWith('.') && !jobSteps.has(curJob)) jobSteps.set(curJob, 0);
      }
      continue;
    }
    if (!curJob) continue;
    if (scriptIndent !== null && indent <= scriptIndent && !/^\s*-/.test(stripped)) scriptIndent = null;
    const scriptMatch = stripped.match(/^[ \t]*script\s*:\s*(.*)$/);
    if (scriptMatch) {
      scriptIndent = indent;
      const val = scriptMatch[1].trim();
      if (val && !/^(?:\[\s*\]|null|~|""|'')$/i.test(val)) {
        if (val.startsWith('[') && val.endsWith(']')) {
          const items = val.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean);
          bump(items.length);
        } else {
          bump(1);
        }
      }
      continue;
    }
    if (scriptIndent !== null && /^\s*-\s+\S/.test(stripped)) bump(1);
  }
  if (!hasContent) st.yamlError ??= 'empty YAML';
  else if (st.quote !== null) st.yamlError ??= `unclosed quote (${st.quote})`;
  else if (st.stack.length > 0) st.yamlError ??= `unclosed "${st.stack.at(-1)}"`;
  return { jobs, jobSteps, yamlError: st.yamlError };
}

export function validateRepoAndBase(repoDir = process.cwd(), baseRef = undefined, { mode = 'uncommitted', env = process.env } = {}) {
  const resolvedDir = path.resolve(repoDir);
  const fail = (error, extra = {}) => ({ ok: false, resolvedDir, error, ...extra });
  if (!VALID_MODES.has(mode)) return fail(`Invalid mode "${mode}" (expected uncommitted or branch)`);
  try {
    if (!fs.statSync(resolvedDir).isDirectory()) return fail(`Repository path is not a directory: ${resolvedDir}`);
  } catch (err) {
    if (isAccessDenied(err)) return fail(`Permission denied accessing repository directory: ${resolvedDir}`, { sandboxBlocked: true });
    return fail(`Repository directory does not exist: ${resolvedDir}`);
  }

  // Resolve macOS aliases such as /tmp before comparing paths with Git’s physical worktree root.
  let realRepoDir;
  try {
    realRepoDir = fs.realpathSync(resolvedDir);
  } catch (err) {
    return fail(`Cannot resolve repository directory "${resolvedDir}": ${err instanceof Error ? err.message : String(err)}`, {
      sandboxBlocked: isAccessDenied(err),
    });
  }
  const wt = inspectGitWorktree(realRepoDir, env);
  if (!wt.ok) {
    if (wt.notWorkTree) return fail(`Not a Git work-tree: ${resolvedDir}`, { realRepoDir, sandboxBlocked: false });
    return fail(wt.error, { realRepoDir, sandboxBlocked: Boolean(wt.sandboxBlocked) });
  }
  const gitTop = wt.gitTop;
  const repoPrefix = normalizeRelPath(path.relative(gitTop, realRepoDir));

  let [ref, baseCommit, headCommit] = [baseRef ?? null, null, null];
  if (mode === 'branch') {
    if (baseRef === undefined) return fail('Branch mode requires explicit --base <commit>', { realRepoDir });
    [baseCommit, headCommit] = [resolveCommit(realRepoDir, baseRef, env), resolveCommit(realRepoDir, 'HEAD', env)];
    if (!baseCommit) return fail(`Invalid base ref: ${baseRef}`, { realRepoDir });
    if (!headCommit) return fail('Branch mode requires a valid HEAD commit', { realRepoDir });
    const subSt = execGit(realRepoDir, ['submodule', '--quiet', 'foreach', '--recursive', 'git status --porcelain -uall .'], true, 'utf8', env);
    if (gitQuoted(realRepoDir, ['status', '--porcelain', '-z', '-uall', '--', '.'], env).length > 0 || subSt.trim().length > 0) {
      return fail('dirty_worktree_in_branch_mode: clean or commit local edits before branch diff', { realRepoDir });
    }
  } else if (baseRef !== undefined) {
    baseCommit = resolveCommit(realRepoDir, baseRef, env);
    if (!baseCommit) return fail(`Invalid base ref: ${baseRef}`, { realRepoDir });
    headCommit = resolveCommit(realRepoDir, 'HEAD', env);
  } else {
    headCommit = resolveCommit(realRepoDir, 'HEAD', env);
    if (headCommit) [ref, baseCommit] = ['HEAD', headCommit];
    else {
      // Only a successful, empty history query permits an unresolved HEAD to serve as an unborn baseline.
      const rev = execGit(realRepoDir, ['rev-list', '-n', '1', '--all'], false, 'utf8', env);
      if (rev === null || rev.trim() !== '') return fail('Invalid HEAD', { realRepoDir });
    }
  }
  return { ok: true, resolvedDir, realRepoDir, repoPrefix, mode, baseRef: ref, baseCommit, headCommit, baseExists: baseCommit !== null };
}

const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isOptBool = v => v === undefined || typeof v === 'boolean';
const isOptPosInt = v => v === undefined || (Number.isInteger(v) && v >= 1);
const reqCfg = (cond, msg) => { if (!cond) throw new Error(msg); };

export function validateReceiptPathValue(val, label) {
  if (val === undefined || val === null) return;
  if (typeof val !== 'string') throw new Error(`${label} must be a non-empty file path string or null`);
  if (
    !val || /^\s|\s$/.test(val) || CONTROL_CHAR_RE.test(val)
    || val === '~' || /^~[\\/]+$/.test(val)
    || /(?:^|[\\/])\.{1,2}$/.test(val) || /[\\/]$/.test(val)
  ) {
    throw new Error(`${label} must be a non-empty file path string or null`);
  }
}

export function deriveLocalConfigPath(configPath = DEFAULT_CONFIG_PATH) {
  const raw = String(configPath ?? '').trim() || DEFAULT_CONFIG_PATH;
  return /\.json$/i.test(raw) ? raw.replace(/\.json$/i, '.local.json') : `${raw}.local`;
}

export function getDefaultGlobalConfigPath(env = process.env) {
  const rawXdg = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const xdg = rawXdg && path.isAbsolute(rawXdg) && !rawXdg.includes('\0')
    ? rawXdg
    : path.join(os.homedir(), '.config');
  return path.join(xdg, 'trust-gates', 'config.json');
}

export function expandHomePath(p) {
  if (typeof p !== 'string') return p;
  const trimmed = p.trim();
  if (trimmed === '~' || /^~[\\/]+$/.test(trimmed)) {
    throw new Error(`Invalid home path "${p}": bare "~" and "~/" are not allowed`);
  }
  if (trimmed.startsWith('~/') || (process.platform === 'win32' && trimmed.startsWith('~\\'))) {
    const expanded = path.join(os.homedir(), trimmed.slice(2));
    if (path.resolve(expanded) === path.resolve(os.homedir())) {
      throw new Error(`Invalid home path "${p}": bare "~" and "~/" are not allowed`);
    }
    return expanded;
  }
  return p;
}

export function normalizeCliPath(raw, label, { allowTrailingSlash = false } = {}) {
  reqCfg(typeof raw === 'string', `${label} must be a non-empty path string`);
  const trimmed = raw.trim();
  reqCfg(Boolean(trimmed) && !trimmed.includes('\0'), `${label} must be a non-empty path string`);
  reqCfg(trimmed !== '~' && !/^~[\\/]+$/.test(trimmed), `${label} must not be bare "~" or "~/"`);
  if (!allowTrailingSlash) {
    reqCfg(!/[\\/]$/.test(trimmed) && !/(?:^|[\\/])\.{1,2}$/.test(trimmed),
      `${label} must be a file path, not a directory`);
  }
  const expanded = expandHomePath(trimmed);
  if (trimmed.startsWith('~') && path.resolve(expanded) === path.resolve(os.homedir())) {
    throw new Error(`${label} must not resolve to bare home directory ("~/" or "~/./")`);
  }
  return expanded;
}

const caseFoldPath = p => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p);
const isRelativeEscape = rel => rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);

export function isSameOrSubpath(parent, child) {
  const rel = path.relative(caseFoldPath(parent), caseFoldPath(child));
  return rel === '' || !isRelativeEscape(rel);
}

export function findSymlinkInPath(absPath, { rethrowAccessDenied = false } = {}) {
  const resolved = path.resolve(absPath);
  let norm = resolved;
  if (process.platform === 'darwin') {
    // Resolve only macOS system aliases so later symlink components remain visible to path guards.
    const lower = norm.toLowerCase();
    for (const r of ['/tmp', '/var', '/etc']) {
      if (lower === r || lower.startsWith(`${r}${path.sep}`)) {
        try { norm = fs.realpathSync(r) + norm.slice(r.length); } catch {}
        break;
      }
    }
  }
  const probeSym = (p) => {
    try { return fs.lstatSync(p).isSymbolicLink(); }
    catch (err) {
      if (rethrowAccessDenied && isAccessDenied(err)) throw err;
      return false;
    }
  };
  if (probeSym(resolved) || probeSym(norm)) return resolved;
  for (let cur = path.dirname(norm); cur && cur !== path.dirname(cur); cur = path.dirname(cur)) {
    if (probeSym(cur)) return cur;
  }
  return null;
}

export function findInRepoSymlink(realRepoDir, absPath) {
  const root = path.resolve(realRepoDir);
  const resolved = path.resolve(absPath);
  if (!isSameOrSubpath(root, resolved)) return findSymlinkInPath(resolved);
  for (let cur = resolved; ; cur = path.dirname(cur)) {
    if (isSymlink(cur)) return cur;
    if (caseFoldPath(cur) === caseFoldPath(root)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
  }
  return null;
}

export function checkFileTypeIfExists(absPath, label, kind, { rethrowAccessDenied = false } = {}) {
  let st;
  try { st = fs.lstatSync(absPath); } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    if (rethrowAccessDenied && isAccessDenied(err)) throw err;
    return `Cannot inspect ${label}: ${absPath} (${err.message})`;
  }
  if (st.isSymbolicLink()) return `${label} must not be a symbolic link: ${absPath}`;
  if (kind === 'file' && !st.isFile()) return `${label} must be a regular file: ${absPath}`;
  if (kind === 'dir' && !st.isDirectory()) return `${label} must be a directory: ${absPath}`;
  return null;
}

function readRegularFileBytes(absPath, label, { checkAncestors = true, repoRoot = null, rethrowAccessDenied = false } = {}) {
  if (repoRoot) {
    const symHit = findInRepoSymlink(repoRoot, absPath);
    reqCfg(!symHit, `${label} must not be or traverse a symbolic link: ${symHit}`);
  } else if (checkAncestors) {
    const symHit = findSymlinkInPath(absPath, { rethrowAccessDenied });
    reqCfg(!symHit, `${label} must not be or traverse a symbolic link: ${symHit}`);
  } else {
    reqCfg(!isSymlink(absPath), `${label} must not be a symbolic link`);
  }
  const typeErr = checkFileTypeIfExists(absPath, label, 'file', { rethrowAccessDenied });
  reqCfg(!typeErr, typeErr);
  let fd;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  try { fd = fs.openSync(absPath, flags); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ELOOP') throw new Error(`${label} must not be a symbolic link: ${absPath}`);
    throw err;
  }
  try {
    reqCfg(fs.fstatSync(fd).isFile(), `${label} must be a regular file: ${absPath}`);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

export function readRegularFileUtf8(absPath, label, { checkAncestors = true, repoRoot = null, rethrowAccessDenied = false } = {}) {
  const raw = readRegularFileBytes(absPath, label, { checkAncestors, repoRoot, rethrowAccessDenied });
  if (raw === null) return null;
  try { return UTF8_STRICT.decode(raw); }
  catch { throw new Error(`${label} must be valid UTF-8: ${absPath}`); }
}

export function validateReceiptTargetFile(
  absReceipt, label = 'receiptPath',
  { externalMode = false, realRepoDir = null, rethrowAccessDenied = false } = {}
) {
  const symHit = externalMode || !realRepoDir
    ? findSymlinkInPath(absReceipt, { rethrowAccessDenied })
    : findInRepoSymlink(realRepoDir, absReceipt);
  if (symHit) return `${label} must not be or traverse a symbolic link: ${symHit}`;
  const typeErr = checkFileTypeIfExists(absReceipt, label, 'file', { rethrowAccessDenied });
  if (typeErr) return typeErr;
  try {
    const st = fs.lstatSync(absReceipt);
    if (typeof st.nlink === 'number' && st.nlink > 1) {
      return `Refusing to overwrite hard-linked receipt path (nlink=${st.nlink}): ${absReceipt}`;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      if (rethrowAccessDenied && isAccessDenied(err)) throw err;
      return `Cannot inspect ${label}: ${absReceipt} (${err instanceof Error ? err.message : String(err)})`;
    }
  }
  return null;
}

export function collectGitMetadataRoots(realRepoDir, env = process.env) {
  const roots = new Set();
  const add = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    roots.add(abs);
    try { roots.add(fs.realpathSync(abs)); } catch {}
  };
  const gitDirRaw = stripTrailingNewline(execGit(realRepoDir, ['rev-parse', '--absolute-git-dir'], false, 'utf8', env));
  if (gitDirRaw) add(gitDirRaw);
  const commonDirRaw = stripTrailingNewline(execGit(realRepoDir, ['rev-parse', '--git-common-dir'], false, 'utf8', env));
  if (commonDirRaw) {
    add(path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(realRepoDir, commonDirRaw));
  }
  return [...roots];
}

export function collectRepoForbiddenRoots(realRepoDir, env = process.env) {
  const roots = new Set();
  const add = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    roots.add(abs);
    try { roots.add(fs.realpathSync(abs)); } catch {}
  };
  add(realRepoDir);
  const gitTop = stripTrailingNewline(execGit(realRepoDir, ['rev-parse', '--show-toplevel'], false, 'utf8', env)) || null;
  if (gitTop) add(gitTop);
  for (const m of collectGitMetadataRoots(realRepoDir, env)) add(m);

  // Walk enclosing submodule superprojects (with cycle guard).
  let cur = gitTop || realRepoDir;
  const seen = new Set();
  for (;;) {
    const key = caseFoldPath(cur);
    if (seen.has(key)) break;
    seen.add(key);
    const superTop = stripTrailingNewline(execGit(cur, ['rev-parse', '--show-superproject-working-tree'], false, 'utf8', env));
    if (!superTop) break;
    add(superTop);
    for (const m of collectGitMetadataRoots(superTop, env)) add(m);
    cur = superTop;
  }
  return { gitTop: gitTop ? resolveCanonicalPath(gitTop) : resolveCanonicalPath(realRepoDir), roots: [...roots] };
}

function throwOrReturnPermission(msg, rethrowAccessDenied) {
  if (rethrowAccessDenied) {
    const err = new Error(msg);
    err.code = 'EACCES';
    throw err;
  }
  return msg;
}

export function checkExternalPathContainment(
  absPath, label, realRepoDir, { disallowAncestorOfRepo = false, forbiddenRoots = null, rethrowAccessDenied = false, env = process.env } = {}
) {
  const { gitTop, roots } = forbiddenRoots ?? collectRepoForbiddenRoots(realRepoDir, env);
  const resolved = path.resolve(absPath);
  const canonical = resolveCanonicalPath(resolved);

  for (const root of roots) {
    if (isSameOrSubpath(root, canonical) || isSameOrSubpath(root, resolved)) {
      return `${label} must be outside target repository and Git metadata: ${resolved} (inside ${root})`;
    }
  }
  if (disallowAncestorOfRepo && (isSameOrSubpath(canonical, gitTop) || isSameOrSubpath(resolved, gitTop))) {
    return `${label} must not enclose target repository: ${resolved} (encloses ${gitTop})`;
  }

  let probe = canonical;
  let probeStat = null;
  for (;;) {
    try {
      probeStat = fs.statSync(probe);
      break;
    } catch (err) {
      if (isAccessDenied(err)) {
        return throwOrReturnPermission(
          `Permission denied checking enclosing repository for ${label} "${resolved}": ${err.message}`,
          rethrowAccessDenied
        );
      }
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        return `Cannot verify enclosing repository safety for ${label} "${resolved}": ${err instanceof Error ? err.message : String(err)}`;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  if (probeStat) {
    const probeDir = probeStat.isDirectory() ? probe : path.dirname(probe);
    const probeTopRes = gitExecRaw(probeDir, ['rev-parse', '--show-toplevel'], env);
    const rawProbeTop = stripTrailingNewline(probeTopRes.stdout);
    if (probeTopRes.ok && rawProbeTop) {
      const probeTop = resolveCanonicalPath(rawProbeTop);
      if (isSameOrSubpath(probeTop, gitTop)) {
        return `${label} must not be inside an enclosing parent repository of target: ${resolved} (enclosing repo ${probeTop})`;
      }
      const probeIntervening = findInterveningDotGitMarker(probeDir, probeTop);
      if (probeIntervening.blocked) {
        return throwOrReturnPermission(
          `Permission denied checking enclosing repository for ${label} "${resolved}": ${probeIntervening.error}`,
          rethrowAccessDenied
        );
      }
      if (probeIntervening.found || probeIntervening.error) {
        return `Cannot verify enclosing repository safety for ${label} "${resolved}": corrupt or unreadable Git metadata at "${probeIntervening.markerPath || probeDir}" (skipped during Git discovery in favor of parent repository "${probeTop}")`;
      }
      const probeGitDirRes = gitExecRaw(probeDir, ['rev-parse', '--absolute-git-dir'], env);
      const rawProbeGitDir = stripTrailingNewline(probeGitDirRes.stdout);
      if (!probeGitDirRes.ok || !rawProbeGitDir) {
        const isPerm = isGitPermissionFailure(probeGitDirRes, probeDir);
        const detail = !probeGitDirRes.ok
          ? formatGitFailure('git rev-parse --absolute-git-dir', probeGitDirRes)
          : 'git rev-parse --absolute-git-dir returned empty output';
        const msg = `Cannot verify enclosing repository safety for ${label} "${resolved}": ${detail}`;
        return isPerm ? throwOrReturnPermission(msg, rethrowAccessDenied) : msg;
      }
      const probeGitDir = resolveCanonicalPath(rawProbeGitDir);
      const probeParent = path.dirname(probeGitDir);
      if (
        isSameOrSubpath(probeGitDir, gitTop)
        || (caseFoldPath(path.basename(probeGitDir)) === '.git' && isSameOrSubpath(probeParent, gitTop))
      ) {
        return `${label} must not be inside an enclosing parent repository Git directory: ${resolved} (${probeGitDir})`;
      }
    } else {
      const probeGitDirRes = gitExecRaw(probeDir, ['rev-parse', '--absolute-git-dir'], env);
      const rawProbeGitDir = stripTrailingNewline(probeGitDirRes.stdout);
      if (probeGitDirRes.ok && rawProbeGitDir) {
        const probeGitDir = resolveCanonicalPath(rawProbeGitDir);
        const probeParent = path.dirname(probeGitDir);
        if (
          isSameOrSubpath(probeGitDir, gitTop)
          || (caseFoldPath(path.basename(probeGitDir)) === '.git' && isSameOrSubpath(probeParent, gitTop))
        ) {
          return `${label} must not be inside an enclosing parent repository Git directory: ${resolved} (${probeGitDir})`;
        }
      }
      const probeNotGit = inspectNotGitRepoResult(probeDir, probeTopRes);
      if (probeNotGit.blocked) {
        return throwOrReturnPermission(
          `Permission denied checking enclosing repository for ${label} "${resolved}": ${probeNotGit.error}`,
          rethrowAccessDenied
        );
      }
      if (!probeNotGit.confirmedNonGit) {
        if (probeTopRes.errorCode === 'ENOENT') {
          const marker = hasGitMarkerInTree(probeDir);
          if (marker.blocked) {
            return throwOrReturnPermission(
              `Permission denied checking enclosing repository for ${label} "${resolved}": ${marker.error}`,
              rethrowAccessDenied
            );
          }
          if (marker.found || marker.error) {
            return `Cannot verify enclosing repository safety for ${label} "${resolved}": Git unavailable`;
          }
        } else if (probeNotGit.markerPath || probeNotGit.error) {
          return `Cannot verify enclosing repository safety for ${label} "${resolved}": corrupt or unreadable Git metadata at "${probeNotGit.markerPath || probeDir}" (${probeNotGit.error || formatGitFailure('git rev-parse --show-toplevel', probeTopRes)})`;
        } else {
          const isPerm = isGitPermissionFailure(probeTopRes, probeDir);
          const msg = `Cannot verify enclosing repository safety for ${label} "${resolved}": ${formatGitFailure('git rev-parse --show-toplevel', probeTopRes)}`;
          return isPerm ? throwOrReturnPermission(msg, rethrowAccessDenied) : msg;
        }
      }
    }
  }
  return null;
}

function assertSafeExternalFilePath(
  absPath, label, realRepoDir, forbiddenRoots, { mustExist = false, rethrowAccessDenied = false, env = process.env } = {}
) {
  const symHit = findSymlinkInPath(absPath, { rethrowAccessDenied });
  reqCfg(!symHit, `${label} must not be or traverse a symbolic link: ${symHit}`);
  const typeErr = checkFileTypeIfExists(absPath, label, 'file', { rethrowAccessDenied });
  reqCfg(!typeErr, typeErr);
  if (mustExist) reqCfg(fs.existsSync(absPath), `${label} does not exist: ${absPath}`);
  const contErr = checkExternalPathContainment(absPath, label, realRepoDir, { forbiddenRoots, rethrowAccessDenied, env });
  reqCfg(!contErr, contErr);
}

function existsInRepoSnapshot(realRepoDir, repoPrefix, mode, rel) {
  if (mode === 'branch') {
    return inspectGitTreeEntry(realRepoDir, 'HEAD', rel).exists;
  }
  const abs = path.join(realRepoDir, rel);
  return isSymlink(abs) || fs.existsSync(abs);
}

function existsLstatStrict(absPath) {
  try {
    fs.lstatSync(absPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    throw err;
  }
}

export function resolveActiveInRepoConfig(realRepoDir, repoPrefix, mode, explicitConfigPath = undefined) {
  const hasV2 = existsInRepoSnapshot(realRepoDir, repoPrefix, mode, V2_CONFIG_REL);
  const hasLegacy = existsInRepoSnapshot(realRepoDir, repoPrefix, mode, LEGACY_CONFIG_REL);
  if (hasV2 && hasLegacy) {
    throw new Error(
      `dual_config_conflict: both ${V2_CONFIG_REL} and legacy ${LEGACY_CONFIG_REL} exist; remove legacy ${LEGACY_CONFIG_REL}`
    );
  }
  if (explicitConfigPath !== undefined) {
    const loc = resolveConfigLocation(realRepoDir, explicitConfigPath);
    const repoRel = loc.repoRelConfig;
    const layout = repoRel === V2_CONFIG_REL ? 'v2' : (repoRel === LEGACY_CONFIG_REL ? 'legacy' : 'custom');
    return { configPath: explicitConfigPath, layout, hasV2, hasLegacy };
  }
  if (hasV2) return { configPath: V2_CONFIG_REL, layout: 'v2', hasV2: true, hasLegacy: false };
  if (hasLegacy) return { configPath: LEGACY_CONFIG_REL, layout: 'legacy', hasV2: false, hasLegacy: true };
  return { configPath: V2_CONFIG_REL, layout: 'none', hasV2: false, hasLegacy: false };
}

export function hasExternalWorkspaceBinding(extPaths) {
  let dirSt;
  try {
    dirSt = fs.lstatSync(extPaths.externalDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    throw err;
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return true;
  const candidates = [
    extPaths.configPath,
    extPaths.legacyConfigPath,
    extPaths.baselinePath,
    extPaths.legacyBaselinePath,
    deriveLocalConfigPath(extPaths.configPath),
    deriveLocalConfigPath(extPaths.legacyConfigPath),
  ];
  for (const p of candidates) {
    if (existsLstatStrict(p)) return true;
  }
  return false;
}

export function resolveExternalContext({
  realRepoDir, workspaceDir = undefined, external = false, externalDir = undefined,
  configPath = undefined, baseConfigPath = undefined, env = process.env, preferredRemote = null,
  rethrowAccessDenied = false,
} = {}) {
  const rawWs = workspaceDir ?? externalDir;
  const hasExplicitWs = rawWs !== undefined;
  const hasExternalFlag = Boolean(external);
  const hasBaseConfig = baseConfigPath !== undefined;
  const useExternal = hasExplicitWs || hasExternalFlag;
  if (!useExternal && !hasBaseConfig) {
    return {
      externalMode: false, absWorkspace: null, ephemeralRoot: null, runtimeDir: null,
      absConfig: null, absBaseConfig: null,
      baselinePath: null, extraBaselinePaths: [], hadBaseline: false, layout: 'none',
      displayConfig: configPath ?? DEFAULT_CONFIG_PATH, identity: null, expectedRepoId: null,
    };
  }
  const forbiddenRoots = collectRepoForbiddenRoots(realRepoDir, env);
  let identity = null;
  let expectedRepoId = null;
  let absWorkspace = null;
  let ephemeralRoot = null;
  let runtimeDir = null;
  if (useExternal) {
    identity = detectRepoIdentity(realRepoDir, null, { preferredRemote, env });
    let extPaths;
    if (!hasExplicitWs && !preferredRemote && identity.remoteAmbiguous) {
      const matched = [];
      for (const candRepoId of identity.candidateRepoIds) {
        const candPaths = resolveExternalPaths({
          repoId: candRepoId,
          worktreePath: identity.worktreePath,
          isLinkedWorktree: identity.isLinkedWorktree,
          env,
        });
        if (hasExternalWorkspaceBinding(candPaths)) {
          matched.push({ repoId: candRepoId, extPaths: candPaths });
        }
      }
      if (matched.length === 1) {
        identity = { ...identity, repoId: matched[0].repoId };
        extPaths = matched[0].extPaths;
      } else if (matched.length > 1) {
        throw new Error(
          `ambiguous_remote: multiple existing external workspace bindings found (${matched.map(m => m.repoId).join(', ')}); pass --remote <name> or --workspace <dir>`
        );
      } else {
        throw new Error(
          `ambiguous_remote: multiple distinct Git remotes detected (${identity.candidateRepoIds.join(', ')}) with no existing external workspace binding; pass --remote <name> or --workspace <dir>`
        );
      }
    } else {
      extPaths = resolveExternalPaths({
        repoId: identity.repoId,
        worktreePath: identity.worktreePath,
        isLinkedWorktree: identity.isLinkedWorktree,
        externalDir: hasExplicitWs ? normalizeCliPath(rawWs, '--workspace', { allowTrailingSlash: true }) : undefined,
        env,
      });
    }
    expectedRepoId = (hasExplicitWs && !preferredRemote && identity.remoteAmbiguous)
      ? identity.candidateRepoIds
      : identity.repoId;
    absWorkspace = extPaths.externalDir;
    ephemeralRoot = extPaths.ephemeralRoot;
    runtimeDir = extPaths.runtimeDir;
    const symHit = findSymlinkInPath(absWorkspace, { rethrowAccessDenied });
    reqCfg(!symHit, `--workspace must not be or traverse a symbolic link: ${symHit}`);
    const dirErr = checkFileTypeIfExists(absWorkspace, '--workspace', 'dir', { rethrowAccessDenied });
    reqCfg(!dirErr, dirErr);
    const contErr = checkExternalPathContainment(absWorkspace, '--workspace', realRepoDir, {
      disallowAncestorOfRepo: true, forbiddenRoots, rethrowAccessDenied, env,
    });
    reqCfg(!contErr, contErr);
    if (!isVolatileExternalAllowed(env)) {
      for (const v of getVolatileDirs(env)) {
        if (isSameOrSubpath(v, absWorkspace)) {
          throw new Error(`--workspace must not reside in a volatile temp directory: ${absWorkspace}`);
        }
      }
    }
  }

  let absConfig = null;
  let displayConfig = configPath ?? DEFAULT_CONFIG_PATH;
  let layout = 'none';
  if (useExternal) {
    const v2Abs = path.join(absWorkspace, V2_EXT_CONFIG_FILENAME);
    const legAbs = path.join(absWorkspace, LEGACY_EXT_CONFIG_FILENAME);
    const hasV2 = existsLstatStrict(v2Abs);
    const hasLeg = existsLstatStrict(legAbs);
    reqCfg(!(hasV2 && hasLeg),
      `dual_config_conflict: both ${V2_EXT_CONFIG_FILENAME} and legacy ${LEGACY_EXT_CONFIG_FILENAME} exist in ${absWorkspace}; remove legacy ${LEGACY_EXT_CONFIG_FILENAME}`);
    if (configPath === undefined) {
      if (hasV2) { absConfig = v2Abs; layout = 'v2'; }
      else if (hasLeg) { absConfig = legAbs; layout = 'legacy'; }
      else { absConfig = v2Abs; layout = 'none'; }
    } else {
      const expandedCfg = normalizeCliPath(configPath, '--config');
      absConfig = path.isAbsolute(expandedCfg) ? path.resolve(expandedCfg) : path.resolve(absWorkspace, expandedCfg);
      if (pathsCollideCanonical(absConfig, v2Abs)) layout = 'v2';
      else if (pathsCollideCanonical(absConfig, legAbs)) layout = 'legacy';
      else layout = 'custom';
    }
    displayConfig = absConfig;
    assertSafeExternalFilePath(absConfig, '--config', realRepoDir, forbiddenRoots, { rethrowAccessDenied, env });
  } else if (configPath !== undefined) {
    const expandedCfg = normalizeCliPath(configPath, '--config');
    displayConfig = expandedCfg;
  }

  let absBaseConfig = null;
  if (hasBaseConfig) {
    const expandedBase = normalizeCliPath(baseConfigPath, '--base-config');
    absBaseConfig = useExternal && !path.isAbsolute(expandedBase)
      ? path.resolve(absWorkspace, expandedBase)
      : path.resolve(expandedBase);
    assertSafeExternalFilePath(absBaseConfig, '--base-config', realRepoDir, forbiddenRoots, { mustExist: true, rethrowAccessDenied, env });
  }

  let baselinePath = null;
  let hadBaseline = false;
  const extraBaselinePaths = [];
  if (useExternal) {
    const primaryName = layout === 'legacy' ? LEGACY_EXT_BASELINE_FILENAME : V2_EXT_BASELINE_FILENAME;
    const secondaryName = layout === 'legacy' ? V2_EXT_BASELINE_FILENAME : LEGACY_EXT_BASELINE_FILENAME;
    const primaryCand = path.join(absWorkspace, primaryName);
    const secondaryCand = path.join(absWorkspace, secondaryName);
    assertSafeExternalFilePath(primaryCand, primaryName, realRepoDir, forbiddenRoots, { rethrowAccessDenied, env });
    hadBaseline = existsLstatStrict(primaryCand);
    if (!hasBaseConfig || hadBaseline) baselinePath = primaryCand;
    // Enforce the alternate baseline filename too if present, preventing baseline bypass by renaming config files.
    if (existsLstatStrict(secondaryCand)) {
      assertSafeExternalFilePath(secondaryCand, secondaryName, realRepoDir, forbiddenRoots, { rethrowAccessDenied, env });
      extraBaselinePaths.push(secondaryCand);
    }
  }
  return {
    externalMode: useExternal, absWorkspace, ephemeralRoot, runtimeDir, absConfig, absBaseConfig,
    baselinePath, extraBaselinePaths, hadBaseline, layout, displayConfig, forbiddenRoots, identity, expectedRepoId,
  };
}

export function loadOverrideConfig(absPath, displayPath, { checkAncestors = false, repoRoot = null, rethrowAccessDenied = false } = {}) {
  const raw = readRegularFileUtf8(absPath, displayPath, { checkAncestors, repoRoot, rethrowAccessDenied });
  if (raw === null) return null;
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (err) { throw new Error(`${displayPath}: ${err instanceof Error ? err.message : String(err)}`); }
  reqCfg(isObj(parsed), `${displayPath} must be a JSON object`);
  const disallowed = Object.keys(parsed).filter(k => !OVERRIDE_ALLOWED_KEYS.has(k));
  reqCfg(disallowed.length === 0,
    `${displayPath} contains disallowed override key(s): ${disallowed.join(', ')} (only $schema, version, and receiptPath are permitted)`);
  if (parsed.$schema !== undefined) reqCfg(isSafeSchemaUri(parsed.$schema), `${displayPath}: $schema must be a non-empty URI string`);
  reqCfg(parsed.version === undefined || parsed.version === 1 || parsed.version === 2, `${displayPath}: version must be 1 or 2`);
  validateReceiptPathValue(parsed.receiptPath, `${displayPath}: receiptPath`);
  return parsed;
}

export function resolveReceiptSetting({
  repoDir = process.cwd(), configPath = undefined, projectCfg = null,
  cliReceiptPath = undefined, globalConfigPath = undefined, env = process.env,
  workspaceDir = undefined, extCtx = null, rethrowAccessDenied = false,
} = {}) {
  const gPath = globalConfigPath !== undefined ? path.resolve(globalConfigPath) : getDefaultGlobalConfigPath(env);
  const globalCfg = loadOverrideConfig(gPath, gPath, { checkAncestors: false, rethrowAccessDenied });

  let localLoc;
  let absWorkspace = null;
  let ephemeralRoot = null;
  let forbiddenRoots = null;
  let realRepoDir = path.resolve(repoDir);
  try { realRepoDir = fs.realpathSync(repoDir); } catch {}

  const useExternal = workspaceDir !== undefined || Boolean(extCtx?.externalMode);
  if (useExternal) {
    const ext = extCtx?.externalMode ? extCtx : resolveExternalContext({ realRepoDir, workspaceDir, configPath, env, rethrowAccessDenied });
    absWorkspace = ext.absWorkspace;
    ephemeralRoot = ext.ephemeralRoot ?? ext.absWorkspace;
    forbiddenRoots = ext.forbiddenRoots;
    const localAbs = deriveLocalConfigPath(ext.absConfig);
    assertSafeExternalFilePath(localAbs, localAbs, realRepoDir, forbiddenRoots, { rethrowAccessDenied, env });
    localLoc = { absConfig: localAbs, displayPath: localAbs };
  } else {
    localLoc = resolveConfigLocation(repoDir, deriveLocalConfigPath(configPath ?? DEFAULT_CONFIG_PATH));
  }
  const localCfg = loadOverrideConfig(localLoc.absConfig, localLoc.displayPath, {
    checkAncestors: useExternal,
    repoRoot: useExternal ? null : realRepoDir,
    rethrowAccessDenied,
  });

  // RFC 7396 cascade: omitted key inherits, explicit null clears, empty/invalid fails closed.
  let [effective, source] = [null, 'default'];
  if (globalCfg && Object.hasOwn(globalCfg, 'receiptPath')) [effective, source] = [globalCfg.receiptPath, 'global'];
  if (projectCfg && Object.hasOwn(projectCfg, 'receiptPath')) [effective, source] = [projectCfg.receiptPath, 'project'];
  if (localCfg && Object.hasOwn(localCfg, 'receiptPath')) [effective, source] = [localCfg.receiptPath, 'local'];
  if (env && Object.hasOwn(env, RECEIPT_ENV_VAR) && env[RECEIPT_ENV_VAR] !== undefined) {
    const envVal = env[RECEIPT_ENV_VAR];
    reqCfg(typeof envVal === 'string' && envVal.trim() !== '', `${RECEIPT_ENV_VAR} must be a non-empty file path string`);
    validateReceiptPathValue(envVal, RECEIPT_ENV_VAR);
    [effective, source] = [envVal, 'env'];
  }
  if (cliReceiptPath !== undefined) {
    validateReceiptPathValue(cliReceiptPath, '--receipt');
    [effective, source] = [cliReceiptPath, 'cli'];
  }
  let resolvedReceipt = null;
  if (typeof effective === 'string') {
    const expanded = expandHomePath(effective);
    if (absWorkspace) {
      const normRel = path.posix.normalize(expanded.replace(/\\/g, '/'));
      const isRuntimeRel = !path.isAbsolute(expanded) && (normRel === 'runtime' || normRel.startsWith('runtime/'));
      const relBase = isRuntimeRel && ephemeralRoot ? ephemeralRoot : absWorkspace;
      resolvedReceipt = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(relBase, normRel);
      const targetErr = validateReceiptTargetFile(resolvedReceipt, 'receiptPath', { externalMode: true, rethrowAccessDenied });
      reqCfg(!targetErr, targetErr);
      const contErr = checkExternalPathContainment(resolvedReceipt, 'receiptPath', realRepoDir, { forbiddenRoots, rethrowAccessDenied, env });
      reqCfg(!contErr, contErr);
    } else {
      resolvedReceipt = expanded;
    }
  }
  return { receiptPath: resolvedReceipt, source };
}

export function resolveCanonicalPath(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  try { return path.join(fs.realpathSync(cur), ...tail); }
  catch { return abs; }
}

function checkInRepoDisposableFilePath(repoDir, absPath, { insideGitMsg, insideGitDirMsg, trackedMsg, unignoredMsg }) {
  let realRepoDir = path.resolve(repoDir);
  try {
    if (!fs.statSync(realRepoDir).isDirectory()) return null;
    realRepoDir = fs.realpathSync(realRepoDir);
  } catch { return null; }
  const canonical = resolveCanonicalPath(absPath);
  for (const gitMeta of collectGitMetadataRoots(realRepoDir)) {
    if (isSameOrSubpath(gitMeta, canonical) || isSameOrSubpath(gitMeta, absPath)) {
      return insideGitMsg(gitMeta);
    }
  }
  const topRes = execGitStatus(realRepoDir, ['rev-parse', '--show-toplevel']);
  const rawTop = stripTrailingNewline(topRes.stdout);
  if (topRes.status !== 0 || !rawTop) {
    return `Refusing to accept path: git rev-parse --show-toplevel failed (exit ${topRes.status}): ${topRes.stderr ?? ''}`.trim();
  }
  let gitTop = rawTop;
  try { gitTop = fs.realpathSync(gitTop); } catch {}
  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const rel = path.relative(caseFold ? gitTop.toLowerCase() : gitTop, caseFold ? canonical.toLowerCase() : canonical);
  if (isRelativeEscape(rel)) return null;
  const origRel = path.relative(gitTop, canonical);
  const posixRel = normalizeRelPath(caseFold && isRelativeEscape(origRel) ? rel : origRel);
  const relLower = posixRel.toLowerCase();
  if (!posixRel || relLower === '.git' || relLower.startsWith('.git/')) {
    return insideGitDirMsg();
  }
  if (gitIsTrackedLiteral(gitTop, posixRel)) {
    return trackedMsg(posixRel);
  }
  if (!gitCheckIgnoreNoIndex(gitTop, posixRel)) {
    return unignoredMsg(posixRel);
  }
  return null;
}

export function checkInRepoReceiptPath(repoDir, absReceipt) {
  return checkInRepoDisposableFilePath(repoDir, absReceipt, {
    insideGitMsg: gitMeta => `Refusing to write receipt inside Git metadata (${gitMeta}): ${absReceipt}`,
    insideGitDirMsg: () => `Refusing to write receipt inside .git directory: ${absReceipt}`,
    trackedMsg: posixRel => `Refusing to write receipt to Git-tracked path: ${posixRel}`,
    unignoredMsg: posixRel => `Refusing to write receipt to unignored in-repo path: ${posixRel}. Add it to .gitignore (or .git/info/exclude) or choose a path outside the repository.`,
  });
}

function validateGateEntries(
  gates, { prefix = '', requireNonEmpty = false, strictEntryKeys = false, allowLegacyNul = false } = {}
) {
  reqCfg(Array.isArray(gates) && (!requireNonEmpty || gates.length > 0),
    requireNonEmpty ? `${prefix}gates must be a non-empty array` : `${prefix}gates must be an array`);
  const seenIds = new Set();
  for (const g of gates) {
    reqCfg(
      isObj(g)
      && typeof g.id === 'string' && g.id.trim() && (allowLegacyNul || !g.id.includes('\0'))
      && typeof g.command === 'string' && g.command.trim() && (allowLegacyNul || !g.command.includes('\0')),
      prefix ? `${prefix}each gate requires non-empty NUL-free string id and command` : 'Each gate requires non-empty NUL-free string id and command'
    );
    if (strictEntryKeys) {
      const badKeys = Object.keys(g).filter(k => !GATE_ENTRY_ALLOWED_KEYS.has(k));
      reqCfg(badKeys.length === 0,
        `${prefix}gate "${g.id}" contains unsupported key(s): ${badKeys.join(', ')}`);
    }
    reqCfg(!seenIds.has(g.id),
      prefix ? `${prefix}duplicate gate id "${g.id}"` : `Duplicate gate id "${g.id}"`);
    seenIds.add(g.id);
    reqCfg(isOptPosInt(g.budgetMs),
      prefix ? `${prefix}gate "${g.id}" budgetMs must be a positive integer` : `Gate "${g.id}" budgetMs must be a positive integer`);
    reqCfg(isOptBool(g.allowSkipped),
      prefix ? `${prefix}gate "${g.id}" allowSkipped must be a boolean` : `Gate "${g.id}" allowSkipped must be a boolean`);
  }
}

export function assertValidConfig(
  cfg, { rejectUnsupportedKeys = true, externalMode = false, expectedRepoId = null, expectedVersion = null } = {}
) {
  reqCfg(isObj(cfg), 'Config must be a JSON object');
  reqCfg(cfg.version === 1 || cfg.version === 2, 'Config version must be 1 or 2');
  if (expectedVersion !== null) {
    reqCfg(cfg.version === expectedVersion, `Config version must be ${expectedVersion} (got ${cfg.version})`);
  }
  if (rejectUnsupportedKeys) {
    validateReceiptPathValue(cfg.receiptPath, 'receiptPath');
  }

  if (cfg.version === 1) {
    if (cfg.gates !== undefined) validateGateEntries(cfg.gates, { allowLegacyNul: !rejectUnsupportedKeys });
    if (rejectUnsupportedKeys) {
      const disallowed = Object.keys(cfg).filter(k => !V1_CONFIG_ALLOWED_KEYS.has(k));
      if (disallowed.length > 0) {
        const err = new Error(
          `Config contains unsupported key(s): ${disallowed.join(', ')} (only version, receiptPath, and gates are permitted for v1)`
        );
        err.unsupportedKeysOnly = true;
        err.parsedConfig = cfg;
        throw err;
      }
    }
    return cfg;
  }

  // Version 2 (.trust-gates/config.json or external <external-dir>/config.json)
  if (cfg.$schema !== undefined) reqCfg(isSafeSchemaUri(cfg.$schema), 'Config $schema must be a non-empty URI string');
  if (rejectUnsupportedKeys) {
    reqCfg(isImmutableRef(cfg.ref),
      'Config ref must be an immutable revision (release tag or commit SHA; never main/master/HEAD/latest)');
    if (externalMode) {
      reqCfg(typeof cfg.repoId === 'string' && normalizeRepoId(cfg.repoId) === cfg.repoId,
        'External v2 config requires a canonical repoId');
      if (expectedRepoId) {
        const allowedRepoIds = Array.isArray(expectedRepoId) ? expectedRepoId : [expectedRepoId];
        if (!allowedRepoIds.includes(cfg.repoId)) {
          throw new Error(`repoId_mismatch: config repoId "${cfg.repoId}" does not match repository "${allowedRepoIds.join('" or "')}"`);
        }
      }
    }
    if (cfg.rulesFile !== undefined) {
      reqCfg(isSafeRelMarkdownPath(cfg.rulesFile),
        'Config rulesFile must be a safe relative Markdown path ending in .md or .markdown');
    }
  }
  validateGateEntries(cfg.gates, { strictEntryKeys: rejectUnsupportedKeys, allowLegacyNul: !rejectUnsupportedKeys });
  if (rejectUnsupportedKeys) {
    const allowed = externalMode ? V2_EXTERNAL_ALLOWED_KEYS : V2_IN_REPO_ALLOWED_KEYS;
    const disallowed = Object.keys(cfg).filter(k => !allowed.has(k));
    if (disallowed.length > 0) {
      const err = new Error(
        `Config contains unsupported key(s): ${disallowed.join(', ')} (allowed: ${[...allowed].join(', ')})`
      );
      err.unsupportedKeysOnly = true;
      err.parsedConfig = cfg;
      throw err;
    }
  }
  return cfg;
}

export function resolveConfigLocation(repoDir, configPath = DEFAULT_CONFIG_PATH) {
  const raw = configPath === undefined ? DEFAULT_CONFIG_PATH : normalizeCliPath(configPath, '--config');
  let realRepoDir = path.resolve(repoDir);
  try { realRepoDir = fs.realpathSync(repoDir); } catch {}
  const absConfig = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(realRepoDir, raw);
  let canonical = absConfig;
  try { canonical = path.join(fs.realpathSync(path.dirname(absConfig)), path.basename(absConfig)); } catch {}
  const rel = path.relative(realRepoDir, canonical);
  const repoRelConfig = rel !== '' && !isRelativeEscape(rel) ? normalizeRelPath(rel) : null;
  return { absConfig, repoRelConfig, displayPath: repoRelConfig ?? raw };
}

function validateExpectedChangeHash(val) {
  if (val === undefined) return null;
  reqCfg(typeof val === 'string' && HASH16_RE.test(val),
    '--expected-change-hash must be exactly 16 lowercase hexadecimal characters');
  return val;
}

function assertValidChangeGatesConfig(cfg, displayPath) {
  reqCfg(isObj(cfg), `${displayPath}: config must be a JSON object`);
  const disallowed = Object.keys(cfg).filter(k => !CHANGE_GATES_ALLOWED_KEYS.has(k));
  reqCfg(disallowed.length === 0,
    `${displayPath}: contains unsupported key(s): ${disallowed.join(', ')} (only $schema, version, and gates are permitted)`);
  if (cfg.$schema !== undefined) reqCfg(isSafeSchemaUri(cfg.$schema), `${displayPath}: $schema must be a non-empty URI string`);
  reqCfg(cfg.version === 1, `${displayPath}: version must be 1`);
  validateGateEntries(cfg.gates, { prefix: `${displayPath}: `, requireNonEmpty: true, strictEntryKeys: true });
  return cfg;
}

function checkInRepoChangeGatesPath(realRepoDir, absPath) {
  return checkInRepoDisposableFilePath(realRepoDir, absPath, {
    insideGitMsg: gitMeta => `--change-gates must not be inside Git metadata (${gitMeta}): ${absPath}`,
    insideGitDirMsg: () => `--change-gates must not be inside .git directory: ${absPath}`,
    trackedMsg: posixRel => `--change-gates must not be a Git-tracked path: ${posixRel}`,
    unignoredMsg: posixRel => `--change-gates must be ignored via .gitignore (or .git/info/exclude), or placed outside the repository: ${posixRel}`,
  });
}

export function collectBaselineConfigPaths(
  realRepoDir, configPath = DEFAULT_CONFIG_PATH, extCtx = null,
  { globalConfigPath = undefined, env = process.env } = {}
) {
  const paths = [];
  const gPath = globalConfigPath !== undefined ? path.resolve(globalConfigPath) : getDefaultGlobalConfigPath(env);
  if (gPath) paths.push(gPath);
  if (extCtx?.externalMode) {
    if (extCtx.absConfig) {
      paths.push(extCtx.absConfig);
      paths.push(deriveLocalConfigPath(extCtx.absConfig));
    }
    if (extCtx.absBaseConfig) paths.push(extCtx.absBaseConfig);
    if (extCtx.baselinePath) paths.push(extCtx.baselinePath);
    for (const extra of extCtx.extraBaselinePaths ?? []) paths.push(extra);
    if (extCtx.absWorkspace) {
      paths.push(path.join(extCtx.absWorkspace, V2_EXT_CONFIG_FILENAME));
      paths.push(path.join(extCtx.absWorkspace, deriveLocalConfigPath(V2_EXT_CONFIG_FILENAME)));
      paths.push(path.join(extCtx.absWorkspace, LEGACY_EXT_CONFIG_FILENAME));
      paths.push(path.join(extCtx.absWorkspace, deriveLocalConfigPath(LEGACY_EXT_CONFIG_FILENAME)));
      paths.push(path.join(extCtx.absWorkspace, V2_EXT_BASELINE_FILENAME));
      paths.push(path.join(extCtx.absWorkspace, LEGACY_EXT_BASELINE_FILENAME));
    }
  } else {
    const cfgRel = configPath ?? DEFAULT_CONFIG_PATH;
    paths.push(resolveConfigLocation(realRepoDir, cfgRel).absConfig);
    paths.push(resolveConfigLocation(realRepoDir, deriveLocalConfigPath(cfgRel)).absConfig);
    paths.push(path.join(realRepoDir, V2_CONFIG_REL));
    paths.push(path.join(realRepoDir, V2_LOCAL_CONFIG_REL));
    paths.push(path.join(realRepoDir, LEGACY_CONFIG_REL));
    paths.push(path.join(realRepoDir, LEGACY_LOCAL_CONFIG_REL));
    paths.push(path.join(realRepoDir, V2_GITIGNORE_REL));
    if (extCtx?.absBaseConfig) paths.push(extCtx.absBaseConfig);
  }
  return [...new Set(paths.filter(Boolean))];
}

export function collectReceiptProtectedPaths(
  realRepoDir, configPath = DEFAULT_CONFIG_PATH, extCtx = null,
  { globalConfigPath = undefined, env = process.env, cfg = null } = {}
) {
  const paths = collectBaselineConfigPaths(realRepoDir, configPath, extCtx, { globalConfigPath, env });
  const rootDir = extCtx?.externalMode ? extCtx.absWorkspace : realRepoDir;
  if (rootDir) {
    paths.push(path.resolve(rootDir, extCtx?.externalMode ? V2_EXT_DEFAULT_RULES_FILENAME : V2_DEFAULT_RULES_REL));
    const addRulesFromObj = (obj) => {
      if (typeof obj?.rulesFile !== 'string' || !obj.rulesFile.trim()) return;
      paths.push(path.resolve(rootDir, obj.rulesFile.trim()));
    };
    addRulesFromObj(cfg);
    // Also protect rulesFile declared by the canonical config even when running with an explicit alternate --config.
    const canonCfgAbs = extCtx?.externalMode
      ? path.join(extCtx.absWorkspace, V2_EXT_CONFIG_FILENAME)
      : path.join(realRepoDir, V2_CONFIG_REL);
    try {
      const canonRaw = readRegularFileUtf8(canonCfgAbs, canonCfgAbs, {
        checkAncestors: Boolean(extCtx?.externalMode),
        repoRoot: extCtx?.externalMode ? null : realRepoDir,
      });
      if (canonRaw !== null) {
        const canonObj = JSON.parse(canonRaw);
        if (typeof canonObj?.rulesFile === 'string' && canonObj.rulesFile !== cfg?.rulesFile) {
          addRulesFromObj(canonObj);
        }
      }
    } catch {}
  }
  return [...new Set(paths.filter(Boolean))];
}

// Deterministically discover and validate the root project-local rules.md / rulesFile (no Markdown parsing).
export function inspectRulesFile({
  realRepoDir, repoPrefix = '', mode = 'uncommitted', cfg = null, extCtx = null,
  protectedAbsPaths = [], rethrowAccessDenied = false, env = process.env,
} = {}) {
  const externalMode = Boolean(extCtx?.externalMode);
  const declared = typeof cfg?.rulesFile === 'string' ? cfg.rulesFile : null;
  const source = declared ? 'config' : 'auto';
  const relEntry = declared ?? (externalMode ? V2_EXT_DEFAULT_RULES_FILENAME : V2_DEFAULT_RULES_REL);

  const rootDir = externalMode ? extCtx.absWorkspace : realRepoDir;
  const absEntry = path.resolve(rootDir, relEntry);
  const forbiddenRoots = externalMode ? extCtx.forbiddenRoots : null;

  if (!declared) {
    let exists = false;
    if (externalMode) {
      try { fs.lstatSync(absEntry); exists = true; }
      catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          exists = false;
        } else if (rethrowAccessDenied && isAccessDenied(err)) {
          throw err;
        } else {
          return {
            status: 'invalid', source, path: relEntry, absPath: absEntry,
            error: `Cannot inspect ${relEntry}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    } else {
      exists = existsInRepoSnapshot(realRepoDir, repoPrefix, mode, relEntry)
        || (mode === 'branch' && existsInRepoSnapshot(realRepoDir, repoPrefix, 'uncommitted', relEntry));
    }
    if (!exists) {
      return { status: 'none', source: 'none', path: null, absPath: null, error: null };
    }
  }

  let gitTop = null;
  if (!externalMode) {
    const rawTop = stripTrailingNewline(execGit(realRepoDir, ['rev-parse', '--show-toplevel']));
    gitTop = rawTop ? fs.realpathSync(rawTop) : realRepoDir;
  }
  const gitMetaRoots = externalMode ? [] : collectGitMetadataRoots(realRepoDir);

  try {
    const label = declared ? `rulesFile (${declared})` : relEntry;
    if (declared && !isSafeRelMarkdownPath(declared)) {
      throw new Error(`Invalid rulesFile "${declared}": must be a safe relative Markdown path`);
    }
    for (const p of protectedAbsPaths) {
      if (pathsCollideCanonical(absEntry, p)) {
        throw new Error(`rules_collision: ${label} (${absEntry}) must not collide with ${p}`);
      }
    }
    if (externalMode) {
      if (!isSameOrSubpath(extCtx.absWorkspace, absEntry)) {
        throw new Error(`${label} escapes external workspace: ${absEntry}`);
      }
      const rtDir = path.join(extCtx.absWorkspace, 'runtime');
      const wtDir = path.join(extCtx.absWorkspace, 'worktrees');
      if (isSameOrSubpath(rtDir, absEntry) || isSameOrSubpath(wtDir, absEntry)) {
        throw new Error(`${label} must not reside inside ephemeral runtime/ or worktrees/: ${absEntry}`);
      }
      assertSafeExternalFilePath(absEntry, label, realRepoDir, forbiddenRoots, { mustExist: true, rethrowAccessDenied, env });
      const raw = readRegularFileUtf8(absEntry, label, { checkAncestors: true, rethrowAccessDenied });
      reqCfg(raw !== null, `${label} does not exist: ${absEntry}`);
      const displayRel = normalizeRelPath(path.relative(extCtx.absWorkspace, absEntry));
      return { status: 'ok', source, path: displayRel, absPath: absEntry, error: null };
    }

    if (!isSameOrSubpath(realRepoDir, absEntry)) {
      throw new Error(`${label} escapes repository root: ${absEntry}`);
    }
    const symHit = findInRepoSymlink(realRepoDir, absEntry);
    reqCfg(!symHit, `${label} must not be or traverse a symbolic link: ${symHit}`);
    const canonical = resolveCanonicalPath(absEntry);
    for (const gm of gitMetaRoots) {
      reqCfg(!isSameOrSubpath(gm, canonical) && !isSameOrSubpath(gm, absEntry),
        `${label} must not reside inside Git metadata (${gm}): ${absEntry}`);
    }
    const rawRelFromRepo = path.relative(realRepoDir, absEntry);
    const relFromRepo = normalizeRelPath(rawRelFromRepo);
    const relFromTop = normalizeRelPath(path.relative(gitTop, canonical));
    reqCfg(relFromRepo && !isRelativeEscape(rawRelFromRepo) && relFromRepo !== '.git' && !relFromRepo.startsWith('.git/'),
      `${label} resolves outside repository worktree: ${absEntry}`);

    if (mode === 'branch') {
      const entry = inspectGitTreeEntry(realRepoDir, 'HEAD', relFromRepo);
      reqCfg(entry.exists, `${label} is missing or untracked in HEAD: ${relFromRepo}`);
      reqCfg(entry.kind !== 'symlink', `${label} must not be a symbolic link in HEAD: ${relFromRepo}`);
      reqCfg(entry.kind === 'file', `${label} must be a regular file in HEAD: ${relFromRepo}`);
      const raw = showGitFileStrictUtf8(realRepoDir, repoPrefix, 'HEAD', relFromRepo, label);
      reqCfg(typeof raw === 'string', `${label} cannot be read from HEAD: ${relFromRepo}`);
    } else {
      const typeErr = checkFileTypeIfExists(absEntry, label, 'file', { rethrowAccessDenied });
      reqCfg(!typeErr, typeErr);
      reqCfg(fs.existsSync(absEntry), `${label} does not exist: ${relFromRepo}`);
      reqCfg(gitIsTrackedLiteral(gitTop, relFromTop),
        `${label} exists on disk but is untracked; stage/commit it or remove it: ${relFromRepo}`);
      const raw = readRegularFileUtf8(absEntry, label, { repoRoot: realRepoDir, rethrowAccessDenied });
      reqCfg(raw !== null, `${label} cannot be read: ${relFromRepo}`);
    }
    reqCfg(!gitCheckIgnoreNoIndex(gitTop, relFromTop),
      `${label} is matched by .gitignore (must be tracked and unignored): ${relFromRepo}`);
    return { status: 'ok', source, path: relFromRepo, absPath: absEntry, error: null };
  } catch (err) {
    if (rethrowAccessDenied && isAccessDenied(err)) throw err;
    return {
      status: 'invalid', source, path: relEntry, absPath: absEntry,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function pathsCollideCanonical(a, b) {
  return Boolean(a && b) && caseFoldPath(resolveCanonicalPath(a)) === caseFoldPath(resolveCanonicalPath(b));
}

export function resolveChangeGatesAbsPath(realRepoDir, changeGatesPath, extCtx = null) {
  const expanded = normalizeCliPath(changeGatesPath, '--change-gates');
  if (extCtx?.externalMode && !path.isAbsolute(expanded)) {
    const normRel = path.posix.normalize(expanded.replace(/\\/g, '/'));
    const isRuntimeRel = normRel === 'runtime' || normRel.startsWith('runtime/');
    const relBase = isRuntimeRel && extCtx.ephemeralRoot ? extCtx.ephemeralRoot : extCtx.absWorkspace;
    return path.resolve(relBase, normRel);
  }
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realRepoDir, expanded);
}

export function loadChangeGatesStrict({
  realRepoDir, changeGatesPath = undefined, expectedChangeHash = undefined,
  extCtx = null, baselineAbsPaths = [], receiptAbsPath = null, env = process.env,
} = {}) {
  if (changeGatesPath === undefined) {
    reqCfg(expectedChangeHash === undefined, '--expected-change-hash requires --change-gates');
    return null;
  }
  const expectedHash = validateExpectedChangeHash(expectedChangeHash);
  const absPath = resolveChangeGatesAbsPath(realRepoDir, changeGatesPath, extCtx);

  if (extCtx?.externalMode) {
    assertSafeExternalFilePath(absPath, '--change-gates', realRepoDir, extCtx.forbiddenRoots, { mustExist: true, env });
  } else {
    const symHit = findSymlinkInPath(absPath);
    reqCfg(!symHit, `--change-gates must not be or traverse a symbolic link: ${symHit}`);
    const typeErr = checkFileTypeIfExists(absPath, '--change-gates', 'file');
    reqCfg(!typeErr, typeErr);
    reqCfg(fs.existsSync(absPath), `--change-gates does not exist: ${absPath}`);
    const inRepoErr = checkInRepoChangeGatesPath(realRepoDir, absPath);
    reqCfg(!inRepoErr, inRepoErr);
  }

  for (const b of baselineAbsPaths) {
    if (pathsCollideCanonical(absPath, b)) {
      throw new Error(`--change-gates must not collide with protected Trust Gates path: ${absPath}`);
    }
  }
  const receiptCollisionMsg = (receiptAbsPath && pathsCollideCanonical(absPath, receiptAbsPath))
    ? `--change-gates must not collide with receiptPath: ${absPath}`
    : null;

  let rawBuf;
  let hash = null;
  let parsed = null;
  let validationErr = null;
  try {
    rawBuf = readRegularFileBytes(absPath, '--change-gates', { checkAncestors: true });
    reqCfg(rawBuf !== null, `--change-gates does not exist: ${absPath}`);
    hash = crypto.createHash('sha256').update(rawBuf).digest('hex').slice(0, 16);
    let text;
    try { text = UTF8_STRICT.decode(rawBuf); }
    catch { throw new Error(`--change-gates must be valid UTF-8: ${absPath}`); }
    try { parsed = JSON.parse(text); }
    catch (err) { throw new Error(`--change-gates (${absPath}): ${err instanceof Error ? err.message : String(err)}`); }
    assertValidChangeGatesConfig(parsed, absPath);
    if (expectedHash !== null && hash !== expectedHash) {
      const err = new Error(
        `change_gates_hash_mismatch: expected ${expectedHash}, got ${hash} — refresh --expected-change-hash only after human review of updated change gates`
      );
      err.code = 'CHANGE_GATES_HASH_MISMATCH';
      err.actualHash = hash;
      err.expectedHash = expectedHash;
      throw err;
    }
  } catch (err) {
    validationErr = err;
  }
  if (receiptCollisionMsg) {
    const msg = validationErr
      ? `${validationErr instanceof Error ? validationErr.message : String(validationErr)}; ${receiptCollisionMsg}`
      : receiptCollisionMsg;
    const err = new Error(msg);
    err.code = 'CHANGE_GATES_RECEIPT_COLLISION';
    if (validationErr?.actualHash) err.actualHash = validationErr.actualHash;
    if (validationErr?.expectedHash) err.expectedHash = validationErr.expectedHash;
    throw err;
  }
  if (validationErr) throw validationErr;
  return { absPath, hash, expectedHash, cfg: parsed };
}

export function loadConfigFileStrict(
  absPath, displayPath,
  { required = false, checkAncestors = true, repoRoot = null, externalMode = false, expectedRepoId = null, expectedVersion = null, rethrowAccessDenied = false } = {}
) {
  const raw = readRegularFileUtf8(absPath, displayPath, { checkAncestors, repoRoot, rethrowAccessDenied });
  if (raw === null) {
    reqCfg(!required, `${displayPath} does not exist`);
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (err) { throw new Error(`${displayPath}: ${err instanceof Error ? err.message : String(err)}`); }
  return assertValidConfig(parsed, { externalMode, expectedRepoId, expectedVersion });
}

export function loadRepoConfig(
  repoDir, configPath = DEFAULT_CONFIG_PATH, gitRef = null, repoPrefix = '',
  { externalMode = false, expectedRepoId = null, expectedVersion = null } = {}
) {
  const { absConfig, repoRelConfig, displayPath } = resolveConfigLocation(repoDir, configPath);
  // A config symlink could redirect gate commands outside the reviewed snapshot.
  if (gitRef && repoRelConfig) {
    const entry = inspectGitTreeEntry(repoDir, gitRef, repoRelConfig);
    if (!entry.exists) return null;
    reqCfg(entry.kind !== 'symlink', `${displayPath} must not be a symbolic link`);
    reqCfg(entry.kind === 'file', `${displayPath} must be a regular file`);
    const raw = showGitFileStrictUtf8(repoDir, repoPrefix, gitRef, repoRelConfig, displayPath);
    return assertValidConfig(JSON.parse(raw), { externalMode, expectedRepoId, expectedVersion });
  }
  let realRepoDir = path.resolve(repoDir);
  try { realRepoDir = fs.realpathSync(repoDir); } catch {}
  const symHit = findInRepoSymlink(realRepoDir, absConfig);
  reqCfg(!symHit, `${displayPath} must not be or traverse a symbolic link: ${symHit}`);
  const canonical = resolveCanonicalPath(absConfig);
  for (const gitMeta of collectGitMetadataRoots(realRepoDir)) {
    reqCfg(!isSameOrSubpath(gitMeta, canonical) && !isSameOrSubpath(gitMeta, absConfig),
      `${displayPath} must not be inside Git metadata (${gitMeta})`);
  }
  return loadConfigFileStrict(absConfig, displayPath, {
    checkAncestors: false, repoRoot: realRepoDir, externalMode, expectedRepoId, expectedVersion,
  });
}

function getSnapshotDiffArgs(mode, baseCommit) {
  if (mode === 'branch') return [[`${baseCommit}..HEAD`]];
  if (baseCommit) return [['--cached', baseCommit], [baseCommit]];
  return [['--cached'], []];
}

function collectUniqueNameStatus(repoDir, diffArgsList) {
  const merged = new Map();
  for (const args of diffArgsList) {
    const tokens = gitNulTokens(repoDir, ['diff', '--relative', '--name-status', '-M', ...args]);
    for (let i = 0; i < tokens.length; i += 1) {
      const st = tokens[i];
      if (!st) continue;
      const isRen = st.startsWith('R') || st.startsWith('C');
      const [oldPath, newPath] = isRen ? [tokens[i + 1], tokens[i + 2]] : [tokens[i + 1], tokens[i + 1]];
      i += isRen ? 2 : 1;
      if (!oldPath || !newPath) continue;
      const [o, n] = [normalizeRelPath(oldPath), normalizeRelPath(newPath)];
      merged.set(`${st[0]}\0${o}\0${n}`, { status: st[0], oldPath: o, newPath: n });
    }
  }
  return [...merged.values()];
}

function readTargetFile(repoDir, prefix, mode, rel) {
  if (mode === 'branch') {
    const entry = inspectGitTreeEntry(repoDir, 'HEAD', rel);
    if (!entry.exists) return { symlink: false, nonRegular: false, exists: false, content: null };
    if (entry.kind === 'symlink') return { symlink: true, nonRegular: false, exists: true, content: null };
    if (entry.kind !== 'file') return { symlink: false, nonRegular: true, exists: true, content: null };
    const content = showGitFileStrict(repoDir, prefix, 'HEAD', rel);
    return { symlink: false, nonRegular: false, exists: true, content };
  }
  const abs = path.join(repoDir, rel);
  // Reject both leaf and in-repo ancestor symlinks so links cannot substitute external files.
  if (findInRepoSymlink(repoDir, abs)) return { symlink: true, nonRegular: false, exists: true, content: null };
  let st;
  try { st = fs.lstatSync(abs); }
  catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { symlink: false, nonRegular: false, exists: false, content: null };
    throw err;
  }
  if (st.isSymbolicLink()) return { symlink: true, nonRegular: false, exists: true, content: null };
  if (!st.isFile()) return { symlink: false, nonRegular: true, exists: true, content: null };
  return { symlink: false, nonRegular: false, exists: true, content: fs.readFileSync(abs, 'utf8') };
}

function readTargetRawBytes(repoDir, prefix, mode, rel) {
  if (mode === 'branch') {
    const entry = inspectGitTreeEntry(repoDir, 'HEAD', rel);
    if (entry.kind !== 'file') return null;
    return execGit(repoDir, ['show', `HEAD:${toGitRootPath(prefix, rel)}`], true, 'buffer');
  }
  const abs = path.join(repoDir, rel);
  if (findInRepoSymlink(repoDir, abs)) return null;
  let st;
  try { st = fs.lstatSync(abs); }
  catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  return fs.readFileSync(abs);
}

function readTargetFileUtf8(repoDir, prefix, mode, rel, label = rel) {
  if (mode === 'branch') {
    const entry = inspectGitTreeEntry(repoDir, 'HEAD', rel);
    if (!entry.exists) return { symlink: false, nonRegular: false, exists: false, content: null, utf8Error: null };
    if (entry.kind === 'symlink') return { symlink: true, nonRegular: false, exists: true, content: null, utf8Error: null };
    if (entry.kind !== 'file') return { symlink: false, nonRegular: true, exists: true, content: null, utf8Error: null };
    try {
      const content = showGitFileStrictUtf8(repoDir, prefix, 'HEAD', rel, label);
      return { symlink: false, nonRegular: false, exists: true, content, utf8Error: null };
    } catch (err) {
      return { symlink: false, nonRegular: false, exists: true, content: null, utf8Error: err instanceof Error ? err.message : String(err) };
    }
  }
  const abs = path.join(repoDir, rel);
  if (findInRepoSymlink(repoDir, abs)) return { symlink: true, nonRegular: false, exists: true, content: null, utf8Error: null };
  let st;
  try { st = fs.lstatSync(abs); }
  catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { symlink: false, nonRegular: false, exists: false, content: null, utf8Error: null };
    throw err;
  }
  if (st.isSymbolicLink()) return { symlink: true, nonRegular: false, exists: true, content: null, utf8Error: null };
  if (!st.isFile()) return { symlink: false, nonRegular: true, exists: true, content: null, utf8Error: null };
  try {
    const content = UTF8_STRICT.decode(fs.readFileSync(abs));
    return { symlink: false, nonRegular: false, exists: true, content, utf8Error: null };
  } catch {
    return { symlink: false, nonRegular: false, exists: true, content: null, utf8Error: `${label} must be valid UTF-8: ${abs}` };
  }
}

function inspectTargetRegularPath(absPath, realRepoDir = null) {
  const symHit = realRepoDir ? findInRepoSymlink(realRepoDir, absPath) : findSymlinkInPath(absPath);
  if (symHit) return { symlink: true, nonRegular: false, exists: true };
  let st;
  try { st = fs.lstatSync(absPath); }
  catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { symlink: false, nonRegular: false, exists: false };
    throw err;
  }
  if (st.isSymbolicLink()) return { symlink: true, nonRegular: false, exists: true };
  if (!st.isFile()) return { symlink: false, nonRegular: true, exists: true };
  return { symlink: false, nonRegular: false, exists: true };
}

function checkRatchetFile(repoDir, prefix, baseCommit, mode, oldPath, newPath, isTest, isGate, violations) {
  const target = readTargetFile(repoDir, prefix, mode, newPath);
  if (target.symlink) return violations.push(`Protected test/gate file replaced with symlink: ${newPath}`);
  if (target.nonRegular) return violations.push(`Protected test/gate file replaced with non-regular file: ${newPath}`);
  const oldContent = showGitFileStrict(repoDir, prefix, baseCommit, oldPath);
  if (!target.exists || target.content === null) return;

  const label = oldPath === newPath ? newPath : `${oldPath} -> ${newPath}`;
  const delta = re => [countMatches(oldContent, re), countMatches(target.content, re)];
  const [oldA, newA] = delta(ASSERT_RE);
  if (newA < oldA) violations.push(`Reduced assertion/failure-guard count in ${label} (${oldA} -> ${newA}).`);
  if (isTest || isGate) {
    const [oldS, newS] = delta(SKIP_SOURCE_RE);
    if (newS > oldS) violations.push(`Added skipped/todo test(s) in ${label} (${oldS} -> ${newS}).`);
  }
  if (isGate) {
    const [oldD, newD] = delta(CI_DEMOTION_RE);
    if (newD > oldD) violations.push(`Demoted/softened blocking gate or CI check in ${label} (${oldD} -> ${newD}).`);
    if (/^\.github\/workflows\//i.test(normalizeRelPath(oldPath))) {
      const [oldCi, newCi] = [inspectCiWorkflowYaml(oldContent), inspectCiWorkflowYaml(target.content)];
      if (newCi.yamlError) violations.push(`Invalid YAML in CI workflow ${label}: ${newCi.yamlError}.`);
      for (const t of ['push', 'pull_request', 'pull_request_target']) {
        if (oldCi.triggers.has(t) && !newCi.triggers.has(t)) violations.push(`Removed blocking "${t}" trigger in CI workflow ${label}.`);
      }
      if (newCi.steps < oldCi.steps) violations.push(`Removed blocking CI job/step in ${label} (${oldCi.steps} -> ${newCi.steps}).`);
      for (const j of oldCi.jobs) if (!newCi.jobs.has(j)) violations.push(`Removed blocking CI job "${j}" in ${label}.`);
    } else if (GITLAB_CI_FILE_RE.test(normalizeRelPath(oldPath))) {
      const [oldGl, newGl] = [inspectGitLabCiYaml(oldContent), inspectGitLabCiYaml(target.content)];
      if (newGl.yamlError) violations.push(`Invalid YAML in GitLab CI workflow ${label}: ${newGl.yamlError}.`);
      for (const j of oldGl.jobs) {
        if (!newGl.jobs.has(j)) {
          violations.push(`Removed blocking GitLab CI job "${j}" in ${label}.`);
          continue;
        }
        const prevSteps = oldGl.jobSteps.get(j) ?? 0;
        const nextSteps = newGl.jobSteps.get(j) ?? 0;
        if (nextSteps < prevSteps) {
          violations.push(`Removed blocking GitLab CI script step in job "${j}" of ${label} (${prevSteps} -> ${nextSteps}).`);
        }
      }
    }
  }
}

const isLimitRelaxed = (prev, next) => prev !== undefined && (next === undefined || next > prev);

function diffConfigRatchet(baseCfg, currCfg, displayPath, violations) {
  const push = msg => violations.push(`${displayPath}: ${msg}`);
  const currGates = new Map((currCfg.gates ?? []).map(g => [g.id, g]));
  for (const prev of baseCfg.gates ?? []) {
    const next = currGates.get(prev.id);
    if (!next) { push(`removed gate "${prev.id}".`); continue; }
    if (next.command !== prev.command) {
      push(`modified command for gate "${prev.id}" (${JSON.stringify(prev.command)} -> ${JSON.stringify(next.command)}).`);
    }
    if (isLimitRelaxed(prev.budgetMs, next.budgetMs)) {
      push(`relaxed budgetMs for gate "${prev.id}" (${prev.budgetMs} -> ${next.budgetMs ?? 'unset'}).`);
    }
    if (!prev.allowSkipped && next.allowSkipped === true) {
      push(`enabled allowSkipped for gate "${prev.id}".`);
    }
  }
}

function evaluateRatchetInternal(
  validation, configPath, humanApproved, cachedCfg = null, extCtx = null, { explicitConfigPath = undefined } = {}
) {
  if (!validation.ok) {
    return { detected: false, human_approval_required: false, human_approved: false, violations: [] };
  }
  const { realRepoDir, repoPrefix, mode, baseCommit, baseRef } = validation;
  const externalMode = Boolean(extCtx?.externalMode);
  const expectedRepoId = extCtx?.expectedRepoId ?? extCtx?.identity?.repoId ?? null;
  const activeCfgPath = configPath ?? DEFAULT_CONFIG_PATH;
  const loc = externalMode
    ? { absConfig: extCtx.absConfig, repoRelConfig: null, displayPath: extCtx.displayConfig }
    : resolveConfigLocation(realRepoDir, activeCfgPath);
  const { absConfig, repoRelConfig, displayPath } = loc;
  const violations = [];

  const extBaselines = [];
  const loadExtBaseline = (bPath, isCanonicalWorkspaceBaseline = true) => {
    const baseName = path.basename(bPath);
    const expectedVersion = isCanonicalWorkspaceBaseline
      ? (baseName === V2_EXT_BASELINE_FILENAME ? 2 : (baseName === LEGACY_EXT_BASELINE_FILENAME ? 1 : null))
      : null;
    const cfg = loadConfigFileStrict(bPath, bPath, {
      required: true,
      externalMode,
      expectedVersion,
      expectedRepoId: isCanonicalWorkspaceBaseline && expectedVersion === 2 ? expectedRepoId : null,
    });
    extBaselines.push({ cfg, label: `baseline ${bPath}` });
  };
  if (extCtx?.absBaseConfig) {
    loadExtBaseline(extCtx.absBaseConfig, false);
  }
  if (extCtx?.baselinePath && extCtx.hadBaseline) {
    loadExtBaseline(extCtx.baselinePath, true);
  }
  for (const extraBase of extCtx?.extraBaselinePaths ?? []) {
    loadExtBaseline(extraBase, true);
  }

  const compareAgainstBaseline = (baseCfg, baseLabel, baseMeta = null) => {
    const target = repoRelConfig
      ? readTargetFile(realRepoDir, repoPrefix, mode, repoRelConfig)
      : inspectTargetRegularPath(absConfig, externalMode ? null : realRepoDir);
    if (target.symlink) violations.push(`Replaced ${displayPath} with a symbolic link.`);
    else if (target.nonRegular) violations.push(`Replaced ${displayPath} with a non-regular file.`);
    else if (!target.exists) violations.push(`Deleted ${displayPath} that existed in ${baseLabel}.`);
    else {
      let currCfg = cachedCfg?.cfg ?? cachedCfg?.cfgForRatchet ?? null;
      const isUntouchedSamePath = () => {
        if (externalMode || !baseMeta?.rawBuf || !repoRelConfig || repoRelConfig !== baseMeta.rel) return false;
        const curRawBytes = readTargetRawBytes(realRepoDir, repoPrefix, mode, repoRelConfig);
        return Boolean(curRawBytes && curRawBytes.equals(baseMeta.rawBuf));
      };
      if (!currCfg && cachedCfg?.cfgError) {
        // An untouched byte-identical config that fails strict validation is a config_error (exit 1), not a gate_weakening vs <base>.
        if (!isUntouchedSamePath()) {
          violations.push(`Corrupted ${displayPath}: ${cachedCfg.cfgError}`);
        }
      } else if (!cachedCfg) {
        try {
          currCfg = externalMode
            ? loadConfigFileStrict(absConfig, displayPath, { externalMode: true, expectedRepoId })
            : loadRepoConfig(realRepoDir, activeCfgPath, mode === 'branch' ? 'HEAD' : null, repoPrefix);
        } catch (err) {
          if (err?.unsupportedKeysOnly) currCfg = err.parsedConfig;
          else if (!isUntouchedSamePath()) violations.push(`Corrupted ${displayPath}: ${err.message}`);
        }
      }
      if (baseMeta?.malformedError) {
        if (!isUntouchedSamePath()) {
          violations.push(`Cannot verify monotonic ratchet against malformed historical config ${baseLabel}: ${baseMeta.malformedError}`);
        }
      } else if (currCfg) {
        diffConfigRatchet(baseCfg, currCfg, displayPath, violations);
      }
    }
  };

  const gitBaselines = [];
  if (baseCommit) {
    // Always enforce every canonical committed baseline in baseCommit (including cross-path migrations and explicit --config).
    const baseCandidates = [...new Set([(!externalMode ? repoRelConfig : null), V2_CONFIG_REL, LEGACY_CONFIG_REL].filter(Boolean))];
    for (const candRel of baseCandidates) {
      const entry = inspectGitTreeEntry(realRepoDir, baseCommit, candRel);
      if (entry.kind === 'missing') continue;
      if (entry.kind !== 'file') {
        gitBaselines.push({
          cfg: null,
          malformedError: `historical ${candRel} in ${baseRef} is a non-regular Git entry (${entry.kind})`,
          rawBuf: null,
          rel: candRel,
          label: `${baseRef} (${candRel})`,
        });
        continue;
      }
      // Strict read: after ls-tree confirms a committed blob, git show failure must fail closed rather than dropping the baseline.
      // Use permissive UTF-8 + BOM stripping for historical baselines so legacy v1 baselines accepted by origin/main are never dropped.
      const baseRawBuf = execGit(realRepoDir, ['show', `${baseCommit}:${toGitRootPath(repoPrefix, candRel)}`], true, 'buffer');
      try {
        const baseText = baseRawBuf.toString('utf8').replace(/^\uFEFF/, '');
        const parsed = assertValidConfig(JSON.parse(baseText), { rejectUnsupportedKeys: false });
        gitBaselines.push({ cfg: parsed, malformedError: null, rawBuf: baseRawBuf, rel: candRel, label: `${baseRef} (${candRel})` });
      } catch (err) {
        gitBaselines.push({
          cfg: null,
          malformedError: err instanceof Error ? err.message : String(err),
          rawBuf: baseRawBuf,
          rel: candRel,
          label: `${baseRef} (${candRel})`,
        });
      }
    }
  }

  for (const b of extBaselines) compareAgainstBaseline(b.cfg, b.label);
  if (!externalMode) {
    for (const b of gitBaselines) compareAgainstBaseline(b.cfg, b.label, b);
  }

  // If explicit --config or external mode is used while the repo itself has a committed canonical config,
  // also verify the repo's canonical tracked config was not weakened in the working tree/HEAD.
  if (baseCommit && (explicitConfigPath !== undefined || externalMode)) {
    for (const b of gitBaselines) {
      if (!externalMode && repoRelConfig && (b.rel === repoRelConfig || (b.rel === LEGACY_CONFIG_REL && repoRelConfig === V2_CONFIG_REL))) {
        continue;
      }
      const curRel = existsInRepoSnapshot(realRepoDir, repoPrefix, mode, V2_CONFIG_REL)
        ? V2_CONFIG_REL
        : (existsInRepoSnapshot(realRepoDir, repoPrefix, mode, LEGACY_CONFIG_REL) ? LEGACY_CONFIG_REL : b.rel);
      const curTarget = readTargetFile(realRepoDir, repoPrefix, mode, curRel);
      if (curTarget.symlink) violations.push(`Replaced ${curRel} with a symbolic link.`);
      else if (curTarget.nonRegular) violations.push(`Replaced ${curRel} with a non-regular file.`);
      else if (!curTarget.exists) violations.push(`Deleted ${curRel} that existed in ${b.label}.`);
      else {
        const curRawBytes = curRel === b.rel ? readTargetRawBytes(realRepoDir, repoPrefix, mode, curRel) : null;
        if (curRawBytes && b.rawBuf && curRawBytes.equals(b.rawBuf)) {
          // Unchanged byte-identical historical file (e.g. legacy v1 whitespace receiptPath) is not a weakening.
          continue;
        }
        if (b.malformedError) {
          violations.push(`Cannot verify monotonic ratchet against malformed historical config ${b.label}: ${b.malformedError}`);
          continue;
        }
        const canonExpectedVersion = curRel === V2_CONFIG_REL ? 2 : (curRel === LEGACY_CONFIG_REL ? 1 : null);
        try {
          const curCanonical = loadRepoConfig(realRepoDir, curRel, mode === 'branch' ? 'HEAD' : null, repoPrefix, {
            expectedVersion: canonExpectedVersion,
          });
          if (curCanonical) diffConfigRatchet(b.cfg, curCanonical, curRel, violations);
        } catch (err) {
          if (err?.unsupportedKeysOnly) diffConfigRatchet(b.cfg, err.parsedConfig, curRel, violations);
          else violations.push(`Corrupted ${curRel}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // Protect tracked .trust-gates/.gitignore against deletion, symlinking, non-regular replacement, or weakened ignore rules.
  if (baseCommit) {
    const baseGiEntry = inspectGitTreeEntry(realRepoDir, baseCommit, V2_GITIGNORE_REL);
    const baseGiBuf = baseGiEntry.kind === 'file'
      ? execGit(realRepoDir, ['show', `${baseCommit}:${toGitRootPath(repoPrefix, V2_GITIGNORE_REL)}`], true, 'buffer')
      : null;
    if (baseGiBuf !== null) {
      const curGi = readTargetFileUtf8(realRepoDir, repoPrefix, mode, V2_GITIGNORE_REL, V2_GITIGNORE_REL);
      if (curGi.symlink) violations.push(`Protected gate ignore file replaced with symlink: ${V2_GITIGNORE_REL}`);
      else if (curGi.nonRegular) violations.push(`Protected gate ignore file replaced with non-regular file: ${V2_GITIGNORE_REL}`);
      else if (!curGi.exists) violations.push(`Deleted protected gate ignore file: ${V2_GITIGNORE_REL}`);
      else {
        const curGiRaw = readTargetRawBytes(realRepoDir, repoPrefix, mode, V2_GITIGNORE_REL);
        const unchangedGi = Boolean(curGiRaw && curGiRaw.equals(baseGiBuf));
        if (!unchangedGi) {
          if (curGi.utf8Error) violations.push(`Corrupted ${V2_GITIGNORE_REL}: ${curGi.utf8Error}`);
          else {
            const giCheck = checkTrustGatesGitignoreContent(curGi.content);
            if (!giCheck.ok) {
              violations.push(`Weakened ${V2_GITIGNORE_REL}: missing/negated required entries (${[...giCheck.missing, ...giCheck.negations].join(', ')})`);
            } else {
              const rawTop = stripTrailingNewline(execGit(realRepoDir, ['rev-parse', '--show-toplevel']));
              const gitTop = rawTop ? fs.realpathSync(rawTop) : realRepoDir;
              const localRel = toGitRootPath(repoPrefix, V2_LOCAL_CONFIG_REL);
              const rtRel = toGitRootPath(repoPrefix, `${V2_RUNTIME_DIR_REL}/receipt.json`);
              if (!gitCheckIgnoreNoIndex(gitTop, localRel) || !gitCheckIgnoreNoIndex(gitTop, rtRel)) {
                violations.push(`Weakened ${V2_GITIGNORE_REL}: Git no longer ignores *.local.* or runtime/ entries`);
              }
            }
          }
        }
      }
    }
  }

  const statusList = baseCommit ? collectUniqueNameStatus(realRepoDir, getSnapshotDiffArgs(mode, baseCommit)) : [];
  for (const { status, oldPath, newPath } of statusList) {
    const [oldTest, newTest] = [isTestFilePath(oldPath), isTestFilePath(newPath)];
    const [oldGate, newGate] = [isCriticalGateFile(oldPath), isCriticalGateFile(newPath)];
    if (status === 'D') {
      if (oldTest) violations.push(`Deleted test file: ${oldPath}`);
      else if (oldGate) violations.push(`Deleted critical gate script: ${oldPath}`);
    } else if (status === 'R' && ((oldTest && !newTest) || (oldGate && !newGate))) {
      violations.push(oldTest && !newTest
        ? `Renamed test file out of test patterns: ${oldPath} -> ${newPath}`
        : `Renamed critical gate file out of gate paths: ${oldPath} -> ${newPath}`);
    } else if ('MRT'.includes(status) && (oldTest || newTest || oldGate || newGate)) {
      if (status === 'T') violations.push(`Protected test/gate file replaced with symlink: ${newPath}`);
      else checkRatchetFile(realRepoDir, repoPrefix, baseCommit, mode, oldPath, newPath, oldTest || newTest, oldGate || newGate, violations);
    }
  }
  const detected = violations.length > 0;
  return { detected, human_approval_required: detected, human_approved: detected ? Boolean(humanApproved) : false, violations };
}

export function evaluateMonotonicRatchet(
  repoDir, baseRef = undefined, configPath = undefined,
  {
    mode = 'uncommitted', humanApproved = false, workspaceDir = undefined, external = false,
    externalDir = undefined, baseConfigPath = undefined, env = process.env, preferredRemote = null,
  } = {}
) {
  const validation = validateRepoAndBase(repoDir, baseRef, { mode, env });
  if (!validation.ok) {
    const err = new Error(validation.error);
    if (validation.sandboxBlocked) {
      err.sandboxBlocked = true;
      err.code = 'EACCES';
    }
    throw err;
  }
  const extCtx = resolveExternalContext({
    realRepoDir: validation.realRepoDir, workspaceDir, external, externalDir, configPath, baseConfigPath, env, preferredRemote,
  });
  const inRepoCfg = extCtx.externalMode
    ? null
    : resolveActiveInRepoConfig(validation.realRepoDir, validation.repoPrefix, mode, configPath);
  return evaluateRatchetInternal(validation, inRepoCfg?.configPath ?? configPath, humanApproved, null, extCtx, {
    explicitConfigPath: configPath,
  });
}

function listUntrackedBuffers(repoDir) {
  const raw = gitBuf(repoDir, ['ls-files', '--others', '--exclude-standard', '-z']);
  const out = [];
  for (let i = 0; i < raw.length;) {
    const end = raw.indexOf(0, i);
    const tok = end < 0 ? raw.subarray(i) : raw.subarray(i, end);
    if (tok.length > 0) out.push(tok);
    if (end < 0) break;
    i = end + 1;
  }
  return out.sort(Buffer.compare);
}

function computeHashInternal(validation) {
  const { realRepoDir, mode, baseCommit, headCommit } = validation;
  const hash = crypto.createHash('sha256');
  if (mode === 'branch') {
    const diff = gitBuf(realRepoDir, ['diff', '--relative', `${baseCommit}..HEAD`]);
    return hash.update(`BRANCH\0${baseCommit}\0${headCommit}\0`).update(diff).digest('hex').slice(0, 16);
  }
  const ref = baseCommit ? [baseCommit] : [];
  const porcelain = gitBuf(realRepoDir, ['status', '--porcelain', '-z', '-uall', '--', '.']);
  const staged = gitBuf(realRepoDir, ['diff', '--relative', '--cached', ...ref]);
  const worktree = gitBuf(realRepoDir, ['diff', '--relative', ...ref]);
  hash.update(`${baseCommit ?? 'UNBORN_HEAD'}\0`).update(porcelain).update('\0').update(staged).update('\0').update(worktree);

  const buf = Buffer.allocUnsafe(65536);
  const rootPrefix = Buffer.from(`${realRepoDir}${path.sep}`, 'utf8');
  for (const relBuf of listUntrackedBuffers(realRepoDir)) {
    const abs = Buffer.concat([rootPrefix, relBuf]);
    const st = fs.lstatSync(abs);
    // NUL terminates each path. L/X/F tags bind link targets and execute access to the digest.
    hash.update('\0UNTRACKED\0').update(relBuf).update('\0');
    if (st.isSymbolicLink()) hash.update('L\0').update(fs.readlinkSync(abs, { encoding: 'buffer' }));
    else if (st.isFile()) {
      let exec = false;
      try { fs.accessSync(abs, fs.constants.X_OK); exec = true; } catch {}
      hash.update(exec ? 'X\0' : 'F\0');
      const fd = fs.openSync(abs, 'r');
      try {
        for (let n = 0; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
          hash.update(n === buf.length ? buf : buf.subarray(0, n));
        }
      } finally { fs.closeSync(fd); }
    } else {
      throw new Error(`unhashable_untracked_entry: ${relBuf.toString('utf8')} is not a regular file or symlink`);
    }
  }
  const subRaw = execGit(realRepoDir, [
    'submodule', '--quiet', 'foreach', '--recursive',
    'printf "SUB %s\\n" "$displaypath" && git status --porcelain -uall . && git diff --cached && git diff',
  ], true, 'buffer');
  return hash.update('\0SUBMODULES\0').update(subRaw).digest('hex').slice(0, 16);
}

// The receipt identifies the verified snapshot by the first 16 hex digits of its SHA-256 digest.
export function computeWorkingTreeHash(repoDir, baseRef = undefined, { mode = 'uncommitted', env = process.env } = {}) {
  const validation = validateRepoAndBase(repoDir, baseRef, { mode, env });
  if (!validation.ok) throw new Error(validation.error);
  return computeHashInternal(validation);
}

const makeReport = (repoDir, mode, overrides = {}) => ({
  schema: 'trust-gates/diff-check/v2', repo_dir: repoDir, mode, base_ref: null, working_tree_hash: null,
  changed_files: [],
  gate_change: { detected: false, files: [], human_approval_required: false, human_approved: false },
  gate_weakening: { detected: false, human_approval_required: false, human_approved: false, violations: [] },
  ...overrides,
});

export function evaluateRepoGate({
  repoDir = process.cwd(), baseRef = undefined, configPath = undefined,
  mode = 'uncommitted', humanApproved = false,
  globalConfigPath = undefined, env = process.env,
  workspaceDir = undefined, external = false, externalDir = undefined, preferredRemote = null,
  baseConfigPath = undefined,
  changeGatesPath = undefined, expectedChangeHash = undefined,
  cliReceiptPath = undefined,
} = {}) {
  const validation = validateRepoAndBase(repoDir, baseRef, { mode, env });
  if (!validation.ok) return makeReport(validation.resolvedDir, mode, { error: validation.error });

  const { resolvedDir, realRepoDir, repoPrefix, baseCommit, baseExists } = validation;
  let extCtx = null;
  try {
    extCtx = resolveExternalContext({
      realRepoDir, workspaceDir, external, externalDir, configPath, baseConfigPath, env, preferredRemote,
    });
    if (mode === 'uncommitted') {
      const bad = [];
      const tokens = gitNulTokens(realRepoDir, ['status', '--porcelain', '-uall', '--', '.']);
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok || tok.length < 3) continue;
        const [x, y] = [tok[0], tok[1]];
        if ('RC'.includes(x) || 'RC'.includes(y)) i += 1;
        if (x !== ' ' && y !== ' ' && !'?!'.includes(x) && !'?!'.includes(y)) {
          bad.push(`${x}${y} ${toRepoRelPath(repoPrefix, tok.slice(3))}`);
        }
      }
      if (bad.length > 0) {
        const hint = 'align staged and working-tree state before verification';
        return makeReport(resolvedDir, mode, {
          ...(extCtx.externalMode ? { workspace_dir: extCtx.absWorkspace } : {}),
          error: `staged_worktree_mismatch: ${hint} (${bad.join(', ')})`,
        });
      }
    }

    if (extCtx.externalMode) {
      const targetHasV2 = existsInRepoSnapshot(realRepoDir, repoPrefix, mode, V2_CONFIG_REL);
      const targetHasLeg = existsInRepoSnapshot(realRepoDir, repoPrefix, mode, LEGACY_CONFIG_REL);
      if (targetHasV2 && targetHasLeg) {
        throw new Error(
          `dual_config_conflict: both ${V2_CONFIG_REL} and legacy ${LEGACY_CONFIG_REL} exist in target repository; remove legacy ${LEGACY_CONFIG_REL}`
        );
      }
    }
    const inRepoRes = extCtx.externalMode
      ? null
      : resolveActiveInRepoConfig(realRepoDir, repoPrefix, mode, configPath);
    const activeConfigPath = extCtx.externalMode ? configPath : inRepoRes.configPath;
    const expectedRepoId = extCtx.expectedRepoId ?? extCtx.identity?.repoId ?? null;

    let [cfg, cfgError, cfgForRatchet] = [null, undefined, null];
    const displayConfig = extCtx.externalMode ? extCtx.displayConfig : resolveConfigLocation(realRepoDir, activeConfigPath).displayPath;
    const activeLayout = extCtx.externalMode ? extCtx.layout : inRepoRes.layout;
    const expectedVersion = activeLayout === 'v2' ? 2 : (activeLayout === 'legacy' ? 1 : null);
    try {
      cfg = extCtx.externalMode
        ? loadConfigFileStrict(extCtx.absConfig, displayConfig, { externalMode: true, expectedRepoId, expectedVersion })
        : loadRepoConfig(realRepoDir, activeConfigPath, mode === 'branch' ? 'HEAD' : null, repoPrefix, { expectedVersion });
    } catch (err) {
      cfgError = err instanceof Error ? err.message : String(err);
      if (err?.unsupportedKeysOnly) cfgForRatchet = err.parsedConfig;
    }
    if (!extCtx.externalMode && cfg !== null && inRepoRes.hasV2) {
      const rawTop = stripTrailingNewline(execGit(realRepoDir, ['rev-parse', '--show-toplevel']));
      const gitTop = rawTop ? fs.realpathSync(rawTop) : realRepoDir;
      if (gitCheckIgnoreNoIndex(gitTop, toGitRootPath(repoPrefix, V2_CONFIG_REL))) {
        const igMsg = `${V2_CONFIG_REL} is matched by .gitignore (must be tracked and unignored)`;
        cfgError = cfgError ? `${cfgError}; ${igMsg}` : igMsg;
      }
      if (gitCheckIgnoreNoIndex(gitTop, toGitRootPath(repoPrefix, V2_GITIGNORE_REL))) {
        const giIgMsg = `${V2_GITIGNORE_REL} is matched by .gitignore (must be tracked and unignored)`;
        cfgError = cfgError ? `${cfgError}; ${giIgMsg}` : giIgMsg;
      }
      // Always enforce .trust-gates/.gitignore presence, valid UTF-8, and effective ignore rules for v2 configs (including initial bootstrap).
      const giTarget = readTargetFileUtf8(realRepoDir, repoPrefix, mode, V2_GITIGNORE_REL, V2_GITIGNORE_REL);
      let giErr = null;
      if (giTarget.symlink) giErr = `${V2_GITIGNORE_REL} must not be or traverse a symbolic link`;
      else if (giTarget.nonRegular) giErr = `${V2_GITIGNORE_REL} must be a regular file`;
      else if (!giTarget.exists) giErr = `${V2_GITIGNORE_REL} is missing`;
      else if (giTarget.utf8Error) giErr = giTarget.utf8Error;
      else {
        const giCheck = checkTrustGatesGitignoreContent(giTarget.content);
        if (!giCheck.ok) {
          giErr = `${V2_GITIGNORE_REL} is missing/negating required entries (${[...giCheck.missing, ...giCheck.negations].join(', ')})`;
        } else {
          const localRel = toGitRootPath(repoPrefix, V2_LOCAL_CONFIG_REL);
          const rtRel = toGitRootPath(repoPrefix, `${V2_RUNTIME_DIR_REL}/receipt.json`);
          if (!gitCheckIgnoreNoIndex(gitTop, localRel) || !gitCheckIgnoreNoIndex(gitTop, rtRel)) {
            giErr = `${V2_GITIGNORE_REL} does not effectively ignore *.local.* and runtime/ in Git`;
          }
        }
      }
      if (giErr) cfgError = cfgError ? `${cfgError}; ${giErr}` : giErr;
      const trackedEph = findTrackedEphemeralFiles(gitTop, repoPrefix);
      if (trackedEph.length > 0) {
        const ephMsg = `Ephemeral/local ${V2_STATE_DIR} file(s) must not be Git-tracked: ${trackedEph.join(', ')}`;
        cfgError = cfgError ? `${cfgError}; ${ephMsg}` : ephMsg;
      }
    }
    let resolvedReceipt = null;
    let receiptResolveErr = null;
    try {
      resolvedReceipt = resolveReceiptSetting({
        repoDir: realRepoDir, configPath: activeConfigPath, projectCfg: cfg, cliReceiptPath,
        globalConfigPath, env, workspaceDir: workspaceDir ?? externalDir, extCtx,
      }).receiptPath;
    } catch (err) {
      receiptResolveErr = err instanceof Error ? err.message : String(err);
    }
    const receiptAbsPath = resolvedReceipt
      ? (path.isAbsolute(resolvedReceipt) ? path.resolve(resolvedReceipt) : path.resolve(realRepoDir, resolvedReceipt))
      : null;

    const diffArgsList = getSnapshotDiffArgs(mode, baseCommit);
    const nameStatus = collectUniqueNameStatus(realRepoDir, diffArgsList);
    const untrackedBufs = mode === 'branch' ? [] : listUntrackedBuffers(realRepoDir);
    const untracked = untrackedBufs.map(b => normalizeRelPath(b.toString('utf8')));
    const allChanged = [...new Set([
      ...nameStatus.flatMap(e => (e.status === 'R' ? [e.oldPath, e.newPath] : [e.newPath])), ...untracked,
    ])].filter(Boolean);

    const repoRelConfig = extCtx.externalMode ? null : resolveConfigLocation(realRepoDir, activeConfigPath).repoRelConfig;
    const gateChanges = allChanged.filter(f =>
      isCriticalGateFile(f)
      || (repoRelConfig !== null && f === repoRelConfig)
      || f === V2_CONFIG_REL || f === LEGACY_CONFIG_REL || f === V2_GITIGNORE_REL
    );
    const gateWeakening = evaluateRatchetInternal(
      validation, activeConfigPath, humanApproved, { cfg, cfgError, cfgForRatchet }, extCtx,
      { explicitConfigPath: configPath }
    );
    if (receiptResolveErr) {
      if (!gateWeakening.detected || humanApproved) {
        return makeReport(resolvedDir, mode, {
          ...(extCtx.externalMode ? { workspace_dir: extCtx.absWorkspace } : {}),
          error: receiptResolveErr,
        });
      }
      cfgError = cfgError ? `${cfgError}; ${receiptResolveErr}` : receiptResolveErr;
    }
    const gateChange = {
      detected: gateChanges.length > 0,
      files: gateChanges,
      human_approval_required: gateChanges.length > 0,
      human_approved: gateChanges.length > 0 ? Boolean(humanApproved) : false,
    };
    const baselineAbsPaths = collectBaselineConfigPaths(realRepoDir, activeConfigPath, extCtx, { globalConfigPath, env });
    const receiptProtectedPaths = collectReceiptProtectedPaths(realRepoDir, activeConfigPath, extCtx, {
      globalConfigPath, env, cfg: cfg ?? cfgForRatchet,
    });
    let changeGatesAbs = null;
    if (changeGatesPath !== undefined) {
      try { changeGatesAbs = resolveChangeGatesAbsPath(realRepoDir, changeGatesPath, extCtx); } catch {}
    }
    const protectedForRules = [...baselineAbsPaths, ...(receiptAbsPath ? [receiptAbsPath] : []), ...(changeGatesAbs ? [changeGatesAbs] : [])];
    const rulesInfo = inspectRulesFile({
      realRepoDir, repoPrefix, mode, cfg: cfg ?? cfgForRatchet, extCtx, protectedAbsPaths: protectedForRules, env,
    });
    if (receiptAbsPath) {
      const targetErr = validateReceiptTargetFile(receiptAbsPath, 'receiptPath', {
        externalMode: extCtx.externalMode, realRepoDir,
      });
      if (targetErr) cfgError = cfgError ? `${cfgError}; ${targetErr}` : targetErr;
      if (!extCtx.externalMode) {
        try {
          const inRepoRecErr = checkInRepoReceiptPath(realRepoDir, receiptAbsPath);
          if (inRepoRecErr) cfgError = cfgError ? `${cfgError}; ${inRepoRecErr}` : inRepoRecErr;
        } catch (err) {
          const recMsg = err instanceof Error ? err.message : String(err);
          cfgError = cfgError ? `${cfgError}; ${recMsg}` : recMsg;
        }
      }
      if (!rulesInfo.error || !/rules_collision:/i.test(rulesInfo.error)) {
        for (const p of receiptProtectedPaths) {
          if (pathsCollideCanonical(receiptAbsPath, p)) {
            const colMsg = `receiptPath must not collide with protected Trust Gates path: ${p}`;
            cfgError = cfgError ? `${cfgError}; ${colMsg}` : colMsg;
            break;
          }
        }
      }
    }
    const rulesExtras = {};
    if (rulesInfo.status === 'ok') {
      rulesExtras.rules_file = rulesInfo.path;
    } else if (rulesInfo.status === 'invalid') {
      rulesExtras.rules_file = rulesInfo.path;
      rulesExtras.rules_error = rulesInfo.error;
    }

    const changeExtras = {};
    if (changeGatesPath !== undefined || expectedChangeHash !== undefined) {
      try {
        const cg = loadChangeGatesStrict({
          realRepoDir, changeGatesPath, expectedChangeHash, extCtx,
          baselineAbsPaths: receiptProtectedPaths, receiptAbsPath, env,
        });
        if (cg) {
          changeExtras.change_gates_hash = cg.hash;
          changeExtras.change_gates_count = cg.cfg.gates.length;
          if (cg.expectedHash !== null) changeExtras.expected_change_hash = cg.expectedHash;
        }
      } catch (err) {
        changeExtras.change_gates_error = err instanceof Error ? err.message : String(err);
        if (err?.actualHash) changeExtras.change_gates_hash = err.actualHash;
        if (err?.expectedHash) changeExtras.expected_change_hash = err.expectedHash;
      }
    }
    return makeReport(resolvedDir, mode, {
      ...(extCtx.externalMode ? { workspace_dir: extCtx.absWorkspace } : {}),
      base_ref: baseExists ? validation.baseRef : null, working_tree_hash: computeHashInternal(validation),
      changed_files: allChanged,
      ...(cfgError ? { config_error: cfgError } : {}),
      ...rulesExtras,
      ...changeExtras,
      gate_change: gateChange,
      gate_weakening: gateWeakening,
    });
  } catch (err) {
    return makeReport(resolvedDir, mode, {
      ...(extCtx?.externalMode ? { workspace_dir: extCtx.absWorkspace } : {}),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const USAGE = `Usage: gate-check.mjs [options]
  --repo <dir> --base <ref> --mode <uncommitted|branch> --branch --config <path>
  --in-repo --external --workspace <dir> --external-dir <dir> --remote <name>
  --base-config <path> --change-gates <path> --expected-change-hash <16-hex>
  --human-approved --no-fail -h|--help
`;

function main() {
  const v = parseCommonCli(USAGE, { 'no-fail': { type: 'boolean', default: false } });
  if (!v) return;
  const report = evaluateRepoGate({
    repoDir: v.repo, baseRef: v.base, configPath: v.config,
    workspaceDir: v.workspace, external: v.external, preferredRemote: v.remote ?? null,
    baseConfigPath: v['base-config'],
    changeGatesPath: v['change-gates'], expectedChangeHash: v['expected-change-hash'],
    mode: v.mode, humanApproved: v['human-approved'],
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.error) process.exitCode = 1;
  else if (report.gate_weakening.detected && !v['human-approved'] && !v['no-fail']) process.exitCode = 2;
  else if (report.config_error || report.change_gates_error || report.rules_error) process.exitCode = 1;
}

if (isMainScript(import.meta.url)) main();
