import { describe, expect, it } from 'vitest';
import { credentialChecks } from './commands.ts';
import { parseConfig } from './config.ts';

const base = `
owner: { open_id: ou_test_owner, name: 主人, slack_user_id: U0TESTOWNER }
brain: { model: deepseek/deepseek-flash }
slack: { enabled: true }
control: { platform: slack }
conversations:
  - { id: C0TEST1, kind: group, name: 频道, platform: slack }
`;
/** Stands in for the brain's lookup: the key counts only once it is in the environment. */
const source = (env: NodeJS.ProcessEnv) => async () => ((env.DEEPSEEK_API_KEY ?? '') === '' ? null : 'DEEPSEEK_API_KEY');

describe('credentialChecks (jarvis doctor)', () => {
  it('finds the model key in the Keychain, as `jarvis run` does', async () => {
    const env: NodeJS.ProcessEnv = {};
    const checks = await credentialChecks(parseConfig(base), { env, authSource: source(env), read: async () => 'value-for-test' });
    expect(checks.map((check) => check.ok)).toEqual([true, true]);
    // Names only: never what a key is.
    expect(JSON.stringify(checks)).not.toContain('value-for-test');
  });

  it('names what neither the environment nor the Keychain has', async () => {
    const env: NodeJS.ProcessEnv = {};
    const read = async (name: string) => (name === 'SLACK_USER_TOKEN' ? 'value-for-test' : null);
    const [model, slack] = await credentialChecks(parseConfig(base), { env, authSource: source(env), read });
    expect(model).toMatchObject({ ok: false, hint: expect.stringContaining('DEEPSEEK_API_KEY') as string });
    expect(slack?.ok).toBe(false);
    expect(slack?.hint).toContain('SLACK_APP_TOKEN');
    expect(slack?.hint).toContain('SLACK_BOT_TOKEN');
    expect(slack?.hint).not.toContain('SLACK_USER_TOKEN');
  });
});
