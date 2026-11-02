import tseslint from 'typescript-eslint';

const plugins = ['brain', 'hub', 'channel-lark', 'provider-im', 'provider-github', 'worker-codex'];
const only = (allowed) => ({
  'no-restricted-imports': ['error', {
    patterns: [
      { group: ['../../*/src/*', '../../../*/src/*'], message: 'Import other packages by their workspace name.' },
      {
        group: [...plugins, 'sandbox', 'app'].filter((name) => !allowed.includes(name)).map((name) => `@im-jarvis/${name}`),
        message: `This package may only depend on: ${['kernel', ...allowed].join(', ')}.`,
      },
    ],
  }],
});

export default tseslint.config(
  { ignores: ['**/node_modules/**', '.pnpm-store/**', 'coverage/**'] },
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-restricted-imports': ['error', {
        patterns: [{ group: ['../../*/src/*', '../../../*/src/*'], message: 'Import other packages by their workspace name.' }],
      }],
    },
  },
  {
    files: ['packages/kernel/**/*.ts', 'packages/sandbox/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{ group: ['@im-jarvis/*'], message: 'kernel and sandbox must not depend on other packages.' }],
      }],
    },
  },
  { files: ['packages/{brain,hub,channels,providers}/**/*.ts'], rules: only([]) },
  { files: ['packages/workers/**/*.ts'], rules: only(['sandbox']) },
);
