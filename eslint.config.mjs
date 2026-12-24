import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import vue from 'eslint-plugin-vue'
import prettier from 'eslint-config-prettier'

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      'packages/center/dist-web/**',
      '**/out/**',
      '**/release/**',
      '**/coverage/**',
      // 编码代理 / 宣传片 / 截图 / 本机测试素材，不参与源码检查
      '.agents/**',
      '.dsh/**',
      '.zcode/**',
      '.readme-capture/**',
      '.capture-*/**',
      '.promo-cache/**',
      'promo/**',
      'scripts/promo/**',
      'Design/**',
      'cu-test/**',
      'pnpm-lock.yaml',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...vue.configs['flat/recommended'],
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
  },
  {
    // 脚本与测试夹具（Node ESM，不在 tsconfig 的 include 内）
    files: ['scripts/**/*.mjs', '**/src/**/testing/**/*.mjs'],
    languageOptions: {
      globals: {
        Buffer: 'readonly',
        process: 'readonly',
        console: 'readonly',
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      'vue/multi-word-component-names': 'off',
      'no-console': 'off',
    },
  },
  prettier,
)
