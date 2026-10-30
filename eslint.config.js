import tseslint from 'typescript-eslint';

const plugins = [
  'brain',
  'hub',
  'channel-lark',
  'provider-im',
];

export default tseslint.config(
  { ignores: ['**/node_modules/**', '.pnpm-store/**', 'coverage/**'] },
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['../../*/src/*', '../../../*/src/*'], message: 'Import other packages by their workspace name.' },
        ],
      }],
    },
  },
  {
    files: ['packages/kernel/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{ group: ['@im-jarvis/*'], message: 'kernel must not depend on other packages.' }],
      }],
    },
  },
  {
    files: ['packages/{brain,hub,channels,providers}/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: plugins.map((name) => `@im-jarvis/${name}`).concat('@im-jarvis/app'),
          message: 'Plugins may only depend on @im-jarvis/kernel.',
        }],
      }],
    },
  },
);
