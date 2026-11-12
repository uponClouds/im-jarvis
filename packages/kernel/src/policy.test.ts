import { describe, expect, it } from 'vitest';
import {
  assessReply,
  decideCapability,
  decideReply,
  looksLikeCredential,
  maxRisk,
  sanitizeDraft,
} from './policy.ts';
import { fakeSecrets } from './testing.ts';
import { alwaysAskLocal } from './policy.ts';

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

describe('looksLikeCredential', () => {
  it('spots known secret formats, labelled values and long mixed-case tokens', () => {
    expect(looksLikeCredential(`就是这个 ${fakeSecrets.openAiKey}`)).toBe(true);
    expect(looksLikeCredential('token: abcd1234efgh')).toBe(true);
    expect(looksLikeCredential('令牌：q1w2e3r4t5y6')).toBe(true);
    expect(looksLikeCredential('密码是 hunter2hunter2')).toBe(true);
    expect(looksLikeCredential(`拿去用 ${['Zx9', 'Qw8', 'Er7', 'Ty6', 'Ui5', 'Op4', 'As3', 'Df2', 'Gh1', 'Jk0', 'Lm'].join('')}`)).toBe(true);
  });

  it('leaves ordinary answers alone, including commit hashes, UUIDs and links', () => {
    expect(looksLikeCredential('令牌就在和 Matthew 的私聊里')).toBe(false);
    expect(looksLikeCredential('我直接找 Matthew 再要一份，你先回 Kai：稍后给')).toBe(false);
    expect(looksLikeCredential('见提交 3f2a9c0d1e4b5a6978c0d1e2f3a4b5c6d7e8f901')).toBe(false);
    expect(looksLikeCredential('工单号 123e4567-e89b-12d3-a456-426614174000')).toBe(false);
    expect(looksLikeCredential('看 https://example.com/dashboards/voice-service-overview')).toBe(false);
    expect(looksLikeCredential('走 token 申请流程')).toBe(false);
  });
});

describe('alwaysAskLocal', () => {
  const command = (text: string) => alwaysAskLocal({ kind: 'command', command: text, cwd: '/work/app', reason: null, detail: null });

  it('leaves ordinary work, including normal outward steps, to the brain', () => {
    for (const text of [
      'git log --oneline -20', 'git status', 'git fetch origin', 'ls -la src', 'rg "TODO" src', 'cat src/a.ts', 'npm run build', 'env FOO=1 npm test',
      'git commit --allow-empty -m "trigger"', 'git push origin stage', 'gh release create v1.2.3 --target main', 'gh pr merge 12', 'gh api -X POST repos/a/b/issues',
      'curl -X POST https://example.com/hook', 'kubectl apply -f x.yaml -n stage', 'kubectl get pods -n app', 'helm upgrade api ./chart --namespace stage', 'rm -rf build', 'ssh dev-box uptime',
    ]) {
      expect(command(text), text).toBeNull();
    }
  });

  it('always asks for credentials, lost history, deletes outside the work, root and system changes, publishing and production', () => {
    for (const text of [
      'cat ~/.ssh/id_ed25519', 'cat $HOME/.aws/credentials', 'cat ~/.kube/config', 'cat .env', 'security find-generic-password -s x -w', 'printenv', 'env',
      'git push --force origin main', 'git push -f origin stage', 'git push origin --delete feat', 'git push origin :feat', 'git reset --hard HEAD~3', 'git clean -fdx', 'git branch -D old', 'git tag -d v1',
      'gh repo delete a/b', 'gh release delete v1', 'gh api -X DELETE repos/a/b/git/refs/heads/x',
      'rm -rf /tmp/other', 'rm -rf ~/projects', 'rm -rf ../sibling', 'sudo ls', 'launchctl unload x', 'crontab -e', 'chown -R me .',
      'npm publish', 'docker push registry.example.com/app:1', 'twine upload dist/*',
      'kubectl apply -f x.yaml --context prod-cluster', 'kubectl delete pod api -n production', 'helm upgrade api ./chart -n prod', 'terraform apply -var env=prod',
    ]) {
      expect(command(text), text).not.toBeNull();
    }
  });

  it('always asks for writes to the home directory or system paths, and full disk access', () => {
    expect(alwaysAskLocal({ kind: 'file', command: null, cwd: null, reason: null, detail: '/Users/example' })).not.toBeNull();
    expect(alwaysAskLocal({ kind: 'file', command: null, cwd: null, reason: null, detail: '/etc' })).not.toBeNull();
    expect(alwaysAskLocal({ kind: 'file', command: null, cwd: null, reason: null, detail: '/Users/example/.ssh' })).not.toBeNull();
    expect(alwaysAskLocal({ kind: 'file', command: null, cwd: null, reason: null, detail: '/work/app/build' })).toBeNull();
    expect(alwaysAskLocal({ kind: 'permissions', command: null, cwd: null, reason: null, detail: '{"fileSystem":{"fullDiskAccess":true}}' })).not.toBeNull();
    expect(alwaysAskLocal({ kind: 'permissions', command: null, cwd: null, reason: null, detail: '{"network":{"enabled":true}}' })).toBeNull();
    expect(alwaysAskLocal({ kind: 'command', command: null, cwd: null, reason: null, detail: null })).not.toBeNull();
  });
});
