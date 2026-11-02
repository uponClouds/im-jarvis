import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { secretPatterns } from '@im-jarvis/kernel';
import type { ChangeFile, ProposedChange } from '@im-jarvis/kernel';

export interface ManifestEntry {
  sha256: string;
  executable: boolean;
}

/** path (posix, relative) → entry, for every regular file outside `.git`. */
export type Manifest = Map<string, ManifestEntry>;

const maxManifestFiles = 50_000;
export const changeLimits = { maxFiles: 100, maxFileBytes: 1024 * 1024, maxTotalBytes: 5 * 1024 * 1024 };

async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

/**
 * Records the snapshot before the worker touches it. Runs on the trusted side
 * over a fresh clone; symlinks are not followed.
 */
export async function buildManifest(root: string): Promise<Manifest> {
  const manifest: Manifest = new Map();
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (path === '.git') continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        if (manifest.size >= maxManifestFiles) throw new Error('repository too large to track changes');
        const info = await lstat(join(root, path));
        manifest.set(path, { sha256: await sha256(join(root, path)), executable: (info.mode & 0o111) !== 0 });
      }
    }
  };
  await walk('');
  return manifest;
}

/** A safe repository-relative path: no absolute paths, no `..`, nothing inside `.git`. */
export function safeRelativePath(path: string): string | null {
  if (path.length === 0 || path.length > 300 || path.startsWith('/') || path.includes('\\') || /[\0\r\n]/u.test(path)) return null;
  const normalized = posix.normalize(path);
  if (normalized !== path.replace(/^\.\//u, '') || normalized.startsWith('..') || normalized === '.' || normalized === '.git' || normalized.startsWith('.git/')) return null;
  return normalized;
}

/** lstat every component so a directory swapped for a symlink cannot redirect the read. */
async function regularFile(root: string, path: string): Promise<'file' | 'missing' | 'unsafe'> {
  const parts = path.split('/');
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index] ?? '');
    let info;
    try {
      info = await lstat(current);
    } catch {
      return 'missing';
    }
    if (info.isSymbolicLink()) return 'unsafe';
    const last = index === parts.length - 1;
    if (!last && !info.isDirectory()) return 'missing';
    // A hard link could point at a file the worker should never have reached.
    if (last && (!info.isFile() || info.nlink > 1)) return 'unsafe';
  }
  return 'file';
}

const ciPattern = /^(?:\.github\/workflows\/|\.github\/actions\/|\.gitlab-ci\.yml$|\.circleci\/|\.buildkite\/|Jenkinsfile$|azure-pipelines\.yml$)/u;
const lockfiles = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'npm-shrinkwrap.json', 'Cargo.lock', 'go.sum', 'poetry.lock', 'Pipfile.lock', 'Gemfile.lock', 'composer.lock']);
const manifests = new Set(['package.json', 'requirements.txt', 'go.mod', 'Cargo.toml', 'pyproject.toml', 'Pipfile', 'Gemfile', 'composer.json', '.npmrc', '.yarnrc.yml', 'pnpm-workspace.yaml']);

export function reviewFlagsFor(path: string): string[] {
  const name = posix.basename(path);
  const flags: string[] = [];
  if (ciPattern.test(path)) flags.push('ci_config');
  if (lockfiles.has(name)) flags.push('lockfile');
  if (manifests.has(name)) flags.push('dependency_manifest');
  return flags;
}

export type CollectResult = { ok: true; change: ProposedChange } | { ok: false; reason: string };

/**
 * Reads the worker's edits on the trusted side without running git there (the
 * worker could have planted hooks or config in `.git`). Every candidate is
 * compared with the pre-run manifest; symlinks and hard links are skipped;
 * sizes are capped; contents are scanned for secrets.
 */
export async function collectChange(input: {
  root: string;
  manifest: Manifest;
  reported: readonly string[];
  repo: string;
  baseBranch: string;
  baseSha: string;
  branch: string;
  title: string;
  body: string;
}): Promise<CollectResult> {
  const flags = new Set<string>();
  const candidates = new Set<string>();
  for (const path of input.reported) {
    const safe = safeRelativePath(path);
    if (safe === null) flags.add('skipped_files');
    else candidates.add(safe);
  }
  // Tracked files the worker changed without saying so are included and flagged.
  for (const [path, entry] of input.manifest) {
    if (candidates.has(path)) continue;
    const state = await regularFile(input.root, path);
    if (state === 'missing' || state === 'unsafe' || (await sha256(join(input.root, path))) !== entry.sha256) {
      candidates.add(path);
      flags.add('unreported_files');
    }
  }
  const files: ChangeFile[] = [];
  let total = 0;
  for (const path of [...candidates].sort()) {
    const before = input.manifest.get(path);
    const state = await regularFile(input.root, path);
    if (state === 'unsafe') {
      flags.add('skipped_files');
      continue;
    }
    if (state === 'missing') {
      if (before !== undefined) files.push({ path, mode: before.executable ? '100755' : '100644', content: null });
      continue;
    }
    const full = join(input.root, path);
    const info = await lstat(full);
    if (info.size > changeLimits.maxFileBytes) return { ok: false, reason: `文件过大：${path}` };
    const content = await readFile(full);
    const executable = (info.mode & 0o111) !== 0;
    if (before !== undefined && before.sha256 === createHash('sha256').update(content).digest('hex') && before.executable === executable) continue;
    total += content.length;
    if (total > changeLimits.maxTotalBytes) return { ok: false, reason: '改动总量超过上限' };
    const text = content.toString('utf8');
    if (secretPatterns.some((pattern) => pattern.test(text))) flags.add('secret');
    for (const flag of reviewFlagsFor(path)) flags.add(flag);
    files.push({ path, mode: executable ? '100755' : '100644', content: content.toString('base64') });
  }
  if (files.length === 0) return { ok: false, reason: '没有实际改动' };
  if (files.length > changeLimits.maxFiles) return { ok: false, reason: `改动文件超过 ${changeLimits.maxFiles} 个` };
  return {
    ok: true,
    change: {
      repo: input.repo,
      baseBranch: input.baseBranch,
      baseSha: input.baseSha,
      branch: input.branch,
      title: [...input.title].slice(0, 120).join('') || '由 Jarvis 委派生成的修改',
      body: [...input.body].slice(0, 4_000).join(''),
      files,
      flags: [...flags].sort(),
    },
  };
}
