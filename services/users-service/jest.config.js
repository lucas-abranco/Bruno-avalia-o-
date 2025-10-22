/** @type {import('jest').Config} */
const config = {
  transform: {},
  moduleFileExtensions: ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'json', 'node'],
  testMatch: ['**/__tests__/**/*.test.js?(x)'],
  preset: 'ts-jest/presets/default-esm', // Usamos um preset que suporta ESM, mesmo sem TypeScript
  globals: {
    'ts-jest': {
      useESM: true,
    },
  },
   moduleNameMapper: { // Ajuda a mapear importações se necessário
     '^(\\.{1,2}/.*)\\.js$': '$1',
   },
};

export default config;