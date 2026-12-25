import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['**/dist/', 'artifacts/', 'coverage/', 'packages/coding/skills/', 'packages/*/docs/', 'packages/*/examples/'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      // Control characters are what these expressions look for.
      'no-control-regex': 'off',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // A name that starts with _ is left out on purpose.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }],
    },
  },
  {
    files: ['docs/guide/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['packages/*/src/**/*.ts'],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    // A forgotten promise is an error that nobody sees.
    rules: { '@typescript-eslint/no-floating-promises': 'error' },
  },
  {
    files: ['**/test/**'],
    // Stand-ins for a model may fail before they yield.
    rules: { '@typescript-eslint/no-explicit-any': 'off', 'require-yield': 'off', '@typescript-eslint/no-require-imports': 'off' },
  },
)
