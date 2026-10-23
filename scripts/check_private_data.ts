import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export type RuleId = 'home-path' | 'lark-id' | 'secret' | 'email';

export interface Violation {
  filePath: string;
  ruleId: RuleId;
  line: number;
  column: number;
  match: string;
}

export interface AllowlistEntry {
  rule: RuleId;
  path: string;
  sha256: string;
  reason: string;
}

export interface CheckOutput {
  log(message: string): void;
  error(message: string): void;
}

const execFileAsync = promisify(execFile);
const allowlistRelativePath = 'scripts/private_data_allowlist.txt';
const placeholderHomeNames = new Set(['example', 'user']);
const ruleIds = new Set<RuleId>(['home-path', 'lark-id', 'secret', 'email']);

const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/gu,
  /\bghp_[A-Za-z0-9]{16,}\b/gu,
  /\bAKIA[A-Z0-9]{16}\b/gu,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/gu,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/gu,
];

export class AllowlistError extends Error {
  constructor(line: number, reason: string) {
    super(`Invalid private-data allowlist entry at line ${line}: ${reason}`);
    this.name = 'AllowlistError';
  }
}

function normalizeRepositoryPath(filePath: string): string {
  return posix.normalize(filePath.split(sep).join('/')).replace(/^\.\//u, '');
}

function positionAt(text: string, index: number): { line: number; column: number } {
  const preceding = text.slice(0, index);
  const lastLineBreak = preceding.lastIndexOf('\n');
  return {
    line: preceding.split('\n').length,
    column: index - lastLineBreak,
  };
}

function isAllowlisted(
  violation: Pick<Violation, 'filePath' | 'ruleId' | 'match'>,
  allowlist: readonly AllowlistEntry[],
): boolean {
  return allowlist.some(
    (entry) =>
      entry.rule === violation.ruleId &&
      entry.path === violation.filePath &&
      entry.sha256 === fingerprintMatch(violation.match),
  );
}

export function fingerprintMatch(match: string): string {
  return createHash('sha256').update(match, 'utf8').digest('hex');
}

function addMatch(
  violations: Violation[],
  filePath: string,
  text: string,
  ruleId: RuleId,
  match: RegExpExecArray,
  allowlist: readonly AllowlistEntry[],
): void {
  const value = match[0];
  const position = positionAt(text, match.index);
  const violation: Violation = {
    filePath,
    ruleId,
    line: position.line,
    column: position.column,
    match: value,
  };

  if (!isAllowlisted(violation, allowlist)) {
    violations.push(violation);
  }
}

function scanPattern(
  violations: Violation[],
  filePath: string,
  text: string,
  ruleId: RuleId,
  pattern: RegExp,
  allowlist: readonly AllowlistEntry[],
  shouldIgnore: (match: RegExpExecArray) => boolean = () => false,
): void {
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    if (!shouldIgnore(match)) {
      addMatch(violations, filePath, text, ruleId, match, allowlist);
    }
  }
}

export function scanText(
  filePath: string,
  text: string,
  allowlist: readonly AllowlistEntry[] = [],
): Violation[] {
  const normalizedPath = normalizeRepositoryPath(filePath);
  const violations: Violation[] = [];

  scanPattern(
    violations,
    normalizedPath,
    text,
    'home-path',
    /\/(?:Users|home)\/([A-Za-z0-9._-]+)\//gu,
    allowlist,
    (match) => placeholderHomeNames.has((match[1] ?? '').toLowerCase()),
  );
  scanPattern(
    violations,
    normalizedPath,
    text,
    'lark-id',
    /\b(?:ou|oc|om|cli)_[A-Za-z0-9]{16,}\b/gu,
    allowlist,
  );
  for (const pattern of secretPatterns) {
    scanPattern(violations, normalizedPath, text, 'secret', pattern, allowlist);
  }
  scanPattern(
    violations,
    normalizedPath,
    text,
    'email',
    /\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/giu,
    allowlist,
    (match) => {
      const domain = (match[1] ?? '').toLowerCase();
      return domain === 'example.com' || domain === 'example.org';
    },
  );

  return violations.sort(
    (left, right) =>
      left.line - right.line ||
      left.column - right.column ||
      left.ruleId.localeCompare(right.ruleId),
  );
}

function validateAllowlistPath(value: string, line: number): string {
  const normalized = normalizeRepositoryPath(value);
  if (
    isAbsolute(value) ||
    value.includes('\\') ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new AllowlistError(line, 'path must be a repository-relative POSIX path');
  }
  return normalized;
}

export function parseAllowlist(text: string): AllowlistEntry[] {
  const entries: AllowlistEntry[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const lineNumber = index + 1;
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }

    let candidate: unknown;
    try {
      candidate = JSON.parse(line);
    } catch {
      throw new AllowlistError(lineNumber, 'entry must be valid JSON');
    }

    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new AllowlistError(lineNumber, 'entry must be a JSON object');
    }

    const record = candidate as Record<string, unknown>;
    if (typeof record.rule !== 'string' || !ruleIds.has(record.rule as RuleId)) {
      throw new AllowlistError(lineNumber, 'rule must name a supported scanner rule');
    }
    if (typeof record.path !== 'string' || record.path.trim().length === 0) {
      throw new AllowlistError(lineNumber, 'path is required');
    }
    if (typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(record.sha256)) {
      throw new AllowlistError(lineNumber, 'sha256 must be a lowercase SHA-256 digest');
    }
    if (typeof record.reason !== 'string' || record.reason.trim().length === 0) {
      throw new AllowlistError(lineNumber, 'reason is required');
    }

    entries.push({
      rule: record.rule as RuleId,
      path: validateAllowlistPath(record.path, lineNumber),
      sha256: record.sha256,
      reason: record.reason.trim(),
    });
  }
  return entries;
}

async function readAllowlist(repositoryRoot: string): Promise<AllowlistEntry[]> {
  const path = resolve(repositoryRoot, allowlistRelativePath);
  try {
    const stats = await lstat(path);
    if (!stats.isFile()) {
      throw new AllowlistError(0, 'allowlist path must be a regular file');
    }
    return parseAllowlist(await readFile(path, 'utf8'));
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function trackedFiles(repositoryRoot: string): Promise<string[]> {
  const { stdout } = await execFileAsync('git', ['ls-files', '-z'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout
    .split('\0')
    .filter((filePath) => filePath.length > 0)
    .map(normalizeRepositoryPath);
}

export async function checkRepository(repositoryRoot: string): Promise<Violation[]> {
  const root = resolve(repositoryRoot);
  const allowlist = await readAllowlist(root);
  const violations: Violation[] = [];

  for (const filePath of await trackedFiles(root)) {
    const absolutePath = resolve(root, filePath);
    const relativePath = relative(root, absolutePath);
    if (relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
      throw new Error('git returned a path outside the repository');
    }

    try {
      const stats = await lstat(absolutePath);
      if (!stats.isFile()) {
        continue;
      }
      const contents = await readFile(absolutePath, 'utf8');
      violations.push(...scanText(filePath, contents, allowlist));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }

  return violations;
}

export function formatViolations(violations: readonly Violation[]): string {
  return violations
    .map(
      ({ filePath, line, column, ruleId, match }) =>
        `${filePath}:${line}:${column} [${ruleId}] private data pattern detected (sha256=${fingerprintMatch(match)})`,
    )
    .join('\n');
}

export async function runCheck(
  repositoryRoot: string,
  output: CheckOutput = console,
): Promise<0 | 1 | 2> {
  try {
    const violations = await checkRepository(repositoryRoot);
    if (violations.length === 0) {
      output.log('check_private_data: no private data patterns found');
      return 0;
    }

    output.error(formatViolations(violations));
    output.error(`check_private_data: failed with ${violations.length} violation(s)`);
    return 1;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'unknown scanner error';
    output.error(`check_private_data: ${message}`);
    return 2;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCheck(process.cwd());
}
