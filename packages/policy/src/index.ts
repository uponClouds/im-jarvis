import { posix } from 'node:path';

export type Level = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type Decision = 'allow' | 'record_intent' | 'require_approval' | 'deny';
export type Mode = 'shadow' | 'ask' | 'auto';

export interface EvalInput {
  service: string;
  tool: string;
  args: Record<string, unknown>;
  targets: {
    env?: 'production' | 'nonprod' | 'unknown';
    [key: string]: unknown;
  };
  mode: Mode;
  phase: 'plan' | 'execute';
  llmHint?: Level;
  taskContext?: { priorLevels: Level[] };
}

export interface PolicyRule {
  id: string;
  service: string;
  tool?: string;
  when?: Record<string, unknown>;
  level: Level;
}

export interface Policy {
  rules?: readonly PolicyRule[];
  defaults?: {
    unclassified_tool?: 'L2' | 'L3' | 'L4';
    expose_unclassified_to_agent?: false;
    escalate_repeated_l1_writes?: boolean;
  };
  envs?: {
    gcp?: {
      nonprod?: { project_id_regex?: string };
      default_if_unknown?: 'production';
    };
  };
}

export interface HostPolicy {
  read_allow: readonly string[];
  read_deny_patterns: readonly string[];
}

type ConditionResult = 'match' | 'no_match' | 'unknown';

const orderedLevels: readonly Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];
const levelIndex = new Map(orderedLevels.map((level, index) => [level, index]));
const validModes = new Set<Mode>(['shadow', 'ask', 'auto']);
const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/u,
  /\bghp_[A-Za-z0-9]{16,}\b/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/u,
];

function isLevel(value: unknown): value is Level {
  return typeof value === 'string' && levelIndex.has(value as Level);
}

function levelNumber(level: Level): number {
  return levelIndex.get(level) ?? 4;
}

function raiseLevel(level: Level): Level {
  return orderedLevels[Math.min(levelNumber(level) + 1, orderedLevels.length - 1)] ?? 'L4';
}

export function mergeLevels(...levels: Array<Level | undefined>): Level {
  let result: Level = 'L0';
  for (const level of levels) {
    if (level !== undefined && levelNumber(level) > levelNumber(result)) {
      result = level;
    }
  }
  return result;
}

function escapeRegexCharacter(character: string): string {
  return /[\\^$.*+?()[\]{}|]/u.test(character) ? `\\${character}` : character;
}

function wildcardMatch(value: string, pattern: string): boolean {
  let expression = '^';
  for (const character of pattern) {
    expression += character === '*' ? '.*' : escapeRegexCharacter(character);
  }
  return new RegExp(`${expression}$`, 'u').test(value);
}

function fieldValue(input: EvalInput, field: string): unknown {
  return input.targets[field] ?? input.args[field];
}

function requireStringArray(value: unknown, condition: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new TypeError(`${condition} must be an array of strings`);
  }
  return value;
}

function compareField(actual: unknown, expected: unknown): ConditionResult {
  if (actual === undefined || actual === 'unknown') {
    return 'unknown';
  }
  return Object.is(actual, expected) ? 'match' : 'no_match';
}

function matchAny(actual: unknown, expected: unknown, condition: string): ConditionResult {
  const values = requireStringArray(expected, condition);
  if (actual === undefined || actual === 'unknown') {
    return 'unknown';
  }
  if (typeof actual !== 'string') {
    return 'unknown';
  }
  return values.some((candidate) => wildcardMatch(actual, candidate))
    ? 'match'
    : 'no_match';
}

function sqlMatches(actual: unknown, expected: unknown): ConditionResult {
  const patterns = requireStringArray(expected, 'sql_matches');
  if (actual === undefined || typeof actual !== 'string') {
    return 'unknown';
  }
  const matches = patterns.some((pattern) => {
    const expression = pattern
      .split('')
      .map(escapeRegexCharacter)
      .join('');
    return new RegExp(`\\b${expression}\\b`, 'iu').test(actual);
  });
  return matches ? 'match' : 'no_match';
}

function collectStrings(value: unknown, active: WeakSet<object>, output: string[]): void {
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (value === null || typeof value !== 'object' || active.has(value)) {
    return;
  }
  active.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        collectStrings(item, active, output);
      }
    } else {
      for (const child of Object.values(value)) {
        collectStrings(child, active, output);
      }
    }
  } finally {
    active.delete(value);
  }
}

function outputContains(actual: unknown, expected: unknown): ConditionResult {
  const patterns = requireStringArray(expected, 'output_contains');
  if (actual === undefined) {
    return 'unknown';
  }
  const strings: string[] = [];
  collectStrings(actual, new WeakSet(), strings);
  if (strings.length === 0 && typeof actual !== 'string') {
    return 'unknown';
  }
  const matches = patterns.some((pattern) => {
    if (pattern === 'secret_pattern') {
      return strings.some((value) => secretPatterns.some((secret) => secret.test(value)));
    }
    return strings.some((value) => value.includes(pattern));
  });
  return matches ? 'match' : 'no_match';
}

function conditionResult(key: string, expected: unknown, input: EvalInput): ConditionResult {
  if (key === 'branch_in') {
    return matchAny(fieldValue(input, 'branch'), expected, key);
  }
  if (key === 'env') {
    return compareField(input.targets.env, expected);
  }
  if (key === 'role_class') {
    return compareField(fieldValue(input, 'role_class'), expected);
  }
  if (key === 'role_class_in') {
    return matchAny(fieldValue(input, 'role_class'), expected, key);
  }
  if (key === 'sql_matches') {
    return sqlMatches(fieldValue(input, 'sql'), expected);
  }
  if (key === 'output_contains') {
    return outputContains(fieldValue(input, 'output'), expected);
  }
  if (key.endsWith('_in')) {
    return matchAny(fieldValue(input, key.slice(0, -3)), expected, key);
  }
  return compareField(fieldValue(input, key), expected);
}

function matchConditions(
  conditions: Record<string, unknown> | undefined,
  input: EvalInput,
): ConditionResult {
  if (conditions === undefined) {
    return 'match';
  }
  if (conditions === null || typeof conditions !== 'object' || Array.isArray(conditions)) {
    throw new TypeError('rule conditions must be an object');
  }

  let sawUnknown = false;
  for (const [key, expected] of Object.entries(conditions)) {
    const result = conditionResult(key, expected, input);
    if (result === 'no_match') {
      return 'no_match';
    }
    if (result === 'unknown') {
      sawUnknown = true;
    }
  }
  return sawUnknown ? 'unknown' : 'match';
}

function decisionFor(level: Level, mode: Mode, phase: EvalInput['phase']): Decision {
  if (level === 'L4') {
    return 'deny';
  }
  if (level === 'L0') {
    return 'allow';
  }
  if (mode === 'shadow') {
    return 'record_intent';
  }
  if (level === 'L1') {
    return mode === 'ask' && phase === 'plan' ? 'record_intent' : 'allow';
  }
  return 'require_approval';
}

function validatedDefault(policy: Policy): 'L2' | 'L3' | 'L4' {
  const fallback = policy.defaults?.unclassified_tool ?? 'L2';
  if (fallback !== 'L2' && fallback !== 'L3' && fallback !== 'L4') {
    throw new TypeError('unclassified_tool must be L2, L3, or L4');
  }
  return fallback;
}

function validateInput(input: EvalInput): void {
  if (
    typeof input.service !== 'string' ||
    typeof input.tool !== 'string' ||
    input.args === null ||
    typeof input.args !== 'object' ||
    Array.isArray(input.args) ||
    input.targets === null ||
    typeof input.targets !== 'object' ||
    Array.isArray(input.targets) ||
    !validModes.has(input.mode) ||
    (input.phase !== 'plan' && input.phase !== 'execute') ||
    (input.llmHint !== undefined && !isLevel(input.llmHint))
  ) {
    throw new TypeError('invalid evaluation input');
  }
  if (
    input.taskContext !== undefined &&
    (!Array.isArray(input.taskContext.priorLevels) ||
      !input.taskContext.priorLevels.every(isLevel))
  ) {
    throw new TypeError('invalid task context');
  }
}

export function evaluate(
  policy: Policy,
  input: EvalInput,
): { level: Level; decision: Decision; reasons: string[] } {
  try {
    validateInput(input);
    if (policy === null || typeof policy !== 'object') {
      throw new TypeError('policy must be an object');
    }
    const rules = policy.rules ?? [];
    if (!Array.isArray(rules)) {
      throw new TypeError('rules must be an array');
    }
    const repeatedL1Setting = policy.defaults?.escalate_repeated_l1_writes;
    if (repeatedL1Setting !== undefined && typeof repeatedL1Setting !== 'boolean') {
      throw new TypeError('escalate_repeated_l1_writes must be boolean');
    }

    const matchedLevels: Level[] = [];
    const uncertainLevels: Level[] = [];
    const reasons: string[] = [];
    for (const rule of rules) {
      if (
        rule === null ||
        typeof rule !== 'object' ||
        typeof rule.id !== 'string' ||
        typeof rule.service !== 'string' ||
        (rule.tool !== undefined && typeof rule.tool !== 'string') ||
        !isLevel(rule.level)
      ) {
        throw new TypeError('invalid policy rule');
      }
      if (rule.service !== '*' && rule.service !== input.service) {
        continue;
      }
      if (rule.tool !== undefined && rule.tool !== input.tool) {
        continue;
      }

      const condition = matchConditions(rule.when, input);
      if (condition === 'match') {
        matchedLevels.push(rule.level);
        reasons.push(`matched:${rule.id}:${rule.level}`);
      } else if (condition === 'unknown') {
        const raised = raiseLevel(rule.level);
        uncertainLevels.push(raised);
        reasons.push(`indeterminate:${rule.id}:${rule.level}->${raised}`);
      }
    }

    let ruleLevel: Level;
    if (matchedLevels.length === 0 && uncertainLevels.length === 0) {
      ruleLevel = validatedDefault(policy);
      reasons.push(`default:unclassified:${ruleLevel}`);
    } else {
      ruleLevel = mergeLevels(...matchedLevels, ...uncertainLevels);
    }

    let combinationLevel: Level | undefined;
    const priorLevels = input.taskContext?.priorLevels ?? [];
    if (
      repeatedL1Setting !== false &&
      ruleLevel === 'L1' &&
      priorLevels.filter((level) => level === 'L1').length >= 2
    ) {
      combinationLevel = 'L2';
      reasons.push('combination:repeated-l1-writes:L2');
    }
    if (input.llmHint !== undefined) {
      reasons.push(`llm_hint:${input.llmHint}`);
    }

    const level = mergeLevels(ruleLevel, input.llmHint, combinationLevel);
    return { level, decision: decisionFor(level, input.mode, input.phase), reasons };
  } catch {
    return { level: 'L4', decision: 'deny', reasons: ['evaluation_error:fail_closed'] };
  }
}

export function classifyGcpEnv(
  policy: Policy,
  projectId: string,
): 'production' | 'nonprod' {
  if (typeof projectId !== 'string' || projectId.length === 0) {
    return 'production';
  }
  const source = policy.envs?.gcp?.nonprod?.project_id_regex ?? '(^|-)test(-|$)';
  try {
    return new RegExp(source, 'u').test(projectId) ? 'nonprod' : 'production';
  } catch {
    return 'production';
  }
}

function pathSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

function isWithin(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(`${parent}/`);
}

function globToRegex(glob: string): RegExp {
  const normalized = glob.replaceAll('\\', '/');
  let expression = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index];
    if (character === '*') {
      if (normalized[index + 1] === '*') {
        if (normalized[index + 2] === '/') {
          expression += '(?:.*/)?';
          index += 2;
        } else {
          expression += '.*';
          index += 1;
        }
      } else {
        expression += '[^/]*';
      }
    } else if (character === '?') {
      expression += '[^/]';
    } else {
      expression += escapeRegexCharacter(character ?? '');
    }
  }
  return new RegExp(`${expression}$`, 'u');
}

function matchesDenyPattern(path: string, pattern: string): boolean {
  const expression = globToRegex(pattern);
  return expression.test(path) || expression.test(`${path}/_`);
}

function validPosixPath(path: string): boolean {
  return (
    path.startsWith('/') &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    !/^[A-Za-z]:/u.test(path)
  );
}

function safeAllowedRoots(host: HostPolicy): string[] {
  if (!Array.isArray(host.read_allow)) {
    return [];
  }
  return host.read_allow
    .filter((root): root is string => typeof root === 'string' && validPosixPath(root))
    .map((root) => posix.normalize(root))
    .filter((root) => root !== '/' && pathSegments(root).length > 1);
}

export function evaluatePath(
  host: HostPolicy,
  op: 'read' | 'write',
  rawPath: string,
  realpath: (path: string) => string | null,
): { level: 'L0' | 'L4'; reasons: string[] } {
  if (op === 'write') {
    return { level: 'L4', reasons: ['host writes are denied'] };
  }
  if (op !== 'read') {
    return { level: 'L4', reasons: ['unsupported host operation'] };
  }
  try {
    if (
      host === null ||
      typeof host !== 'object' ||
      !Array.isArray(host.read_deny_patterns) ||
      !host.read_deny_patterns.every((pattern) => typeof pattern === 'string')
    ) {
      return { level: 'L4', reasons: ['invalid host policy'] };
    }
    const allowedRoots = safeAllowedRoots(host);
    if (allowedRoots.length === 0) {
      return { level: 'L4', reasons: ['read_allow is empty'] };
    }
    if (typeof rawPath !== 'string' || !validPosixPath(rawPath)) {
      return { level: 'L4', reasons: ['unsupported path'] };
    }

    const normalized = posix.normalize(rawPath);
    const matchingRoots = allowedRoots.filter((root) => isWithin(root, normalized));
    if (matchingRoots.length === 0) {
      return { level: 'L4', reasons: ['path is outside read_allow'] };
    }
    if (host.read_deny_patterns.some((pattern) => matchesDenyPattern(normalized, pattern))) {
      return { level: 'L4', reasons: ['path matches read_deny_patterns'] };
    }

    const resolved = realpath(normalized);
    if (resolved === null || !validPosixPath(resolved)) {
      return { level: 'L4', reasons: ['realpath is unavailable or unsupported'] };
    }
    const normalizedResolved = posix.normalize(resolved);
    if (!matchingRoots.some((root) => isWithin(root, normalizedResolved))) {
      return { level: 'L4', reasons: ['realpath escapes read_allow'] };
    }
    if (
      host.read_deny_patterns.some((pattern) =>
        matchesDenyPattern(normalizedResolved, pattern),
      )
    ) {
      return { level: 'L4', reasons: ['realpath matches read_deny_patterns'] };
    }
    return { level: 'L0', reasons: ['path is within read_allow'] };
  } catch {
    return { level: 'L4', reasons: ['path evaluation failed closed'] };
  }
}
