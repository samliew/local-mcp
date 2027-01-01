// @ts-check
import js from '@eslint/js';
import globals from 'globals';

/** @type {import('eslint').Linter.Config[]} */
export default [
  {
    ignores: [
      'node_modules/**',
      '.local-mcp-dev/**',
      'coverage/**',
      'dist/**',
      '.git/**',
      'src/**/mcp-app/inspector.html',
      'src/**/mcp-app/control-center.html',
      'src/**/mcp-app/panel.html',
      'src/shared/css/dist/**',
      'src/shared/dist/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['src/**/mcp-app/**/*.js', 'src/shared/mcp-app-shell.js', 'src/shared/client/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      'no-var': 'error',
      'prefer-const': 'error',
      eqeqeq: ['error', 'always'],
      'no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-restricted-properties': [
        'error',
        {
          object: 'Reflect',
          property: 'get',
          message: 'Avoid Reflect.get(); use direct property access or explicit safe lookup helpers.',
        },
      ],
    },
  },
  {
    files: ['bin/**/*.js', 'src/**/*.js', 'scripts/**/*.mjs', '.agents/**/*.mjs', 'tests/**/*.js', 'eslint.config.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'no-var': 'error',
      'prefer-const': 'error',
      eqeqeq: ['error', 'always'],
      'no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off',
      'preserve-caught-error': 'off',
      'no-restricted-properties': [
        'error',
        {
          object: 'Reflect',
          property: 'get',
          message: 'Avoid Reflect.get(); use direct property access or explicit safe lookup helpers.',
        },
      ],
    },
  },
];
