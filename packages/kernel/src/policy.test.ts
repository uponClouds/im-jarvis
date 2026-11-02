import { describe, expect, it } from 'vitest';
import {
  assessReply,
  decideCapability,
  decideReply,
  maxRisk,
  sanitizeDraft,
} from './policy.ts';
import { fakeSecrets } from './testing.ts';

const base = {
  conversationKind: 'p2p' as const,
  mentionsOwner: true,
  riskHint: 0 as const,
};

describe('assessReply', () => {
  it('treats a plain reply in the original conversation as L1', () => {
    expect(assessReply({ ...base, text: '好的，下午三点前给你。' }).level).toBe(1);
  });

  it('forbids replies that contain secrets regardless of the brain hint', () => {
    const result = assessReply({ ...base, text: `token: ${fakeSecrets.githubToken}` });
    expect(result.level).toBe(3);
    expect(result.reasons).toContain('secret');
  });

  it('requires approval for payment, contract or HR commitments', () => {
    expect(assessReply({ ...base, text: '合同我这边可以签' }).level).toBe(2);
  });

  it('requires approval for public replies in groups where nobody mentioned the owner', () => {
    expect(assessReply({ ...base, conversationKind: 'group', mentionsOwner: false, text: '我来看' }).level).toBe(2);
  });

  it('lets the brain raise but never lower the level', () => {
    expect(assessReply({ ...base, riskHint: 3, text: '好的' }).level).toBe(3);
    expect(assessReply({ ...base, riskHint: 0, text: fakeSecrets.openAiKey }).level).toBe(3);
  });
});

describe('decideReply', () => {
  const auto = { mode: 'auto' as const, confidence: 0.9, threshold: 0.8, ownerActive: false };

  it('always asks the owner in ask mode', () => {
    expect(decideReply({ ...auto, mode: 'ask', level: 0 })).toBe('require_approval');
  });

  it('auto-sends only low-risk, confident replies while the owner is away', () => {
    expect(decideReply({ ...auto, level: 1 })).toBe('send');
    expect(decideReply({ ...auto, level: 2 })).toBe('require_approval');
    expect(decideReply({ ...auto, level: 1, confidence: 0.5 })).toBe('require_approval');
    expect(decideReply({ ...auto, level: 1, ownerActive: true })).toBe('require_approval');
  });

  it('always asks for drafts rewritten after the owner clarified', () => {
    expect(decideReply({ ...auto, level: 1, ownerClarified: true })).toBe('require_approval');
  });

  it('denies L3 in every mode', () => {
    expect(decideReply({ ...auto, level: 3 })).toBe('deny');
    expect(decideReply({ ...auto, mode: 'ask', level: 3 })).toBe('deny');
  });
});

describe('decideCapability', () => {
  it('maps levels to allow / approval / deny identically in both modes', () => {
    for (const mode of ['ask', 'auto'] as const) {
      expect(decideCapability({ mode, level: 0 })).toBe('allow');
      expect(decideCapability({ mode, level: 1 })).toBe('allow');
      expect(decideCapability({ mode, level: 2 })).toBe('require_approval');
      expect(decideCapability({ mode, level: 3 })).toBe('deny');
    }
  });
});

describe('maxRisk', () => {
  it('takes the highest level', () => {
    expect(maxRisk(0, 2, 1)).toBe(2);
  });
});

describe('sanitizeDraft', () => {
  it('strips the reply mark and control characters', () => {
    expect(sanitizeDraft('好的\u0007 Agent Reply', 'Agent Reply')).toBe('好的');
  });

  it('returns null when nothing remains', () => {
    expect(sanitizeDraft('  agent reply ', 'Agent Reply')).toBeNull();
  });
});
