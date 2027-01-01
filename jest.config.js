module.exports = {
  preset: 'ts-jest',
  transform: {
    // ts-jest uses TypeScript 6's compiler API (TypeScript 7 has none), so it
    // keeps the classic CommonJS resolution; tsconfig.json itself is ready for
    // TypeScript 7 and emits the same JavaScript (see docs/RELEASE.md)
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: { module: 'commonjs', moduleResolution: 'node10', ignoreDeprecations: '6.0' } }],
    // @peculiar/x509 and its dependencies are ESM-only: Node loads them with require() itself, Jest only from Node 24.9
    '[/\\\\]node_modules[/\\\\](@peculiar|asn1js)[/\\\\].+\\.js$': ['ts-jest', { diagnostics: false, tsconfig: { allowJs: true, isolatedModules: true, module: 'commonjs', moduleResolution: 'node10', ignoreDeprecations: '6.0' } }],
  },
  transformIgnorePatterns: ['/node_modules/(?!(?:.+/)?(?:@peculiar|asn1js)/)'],
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  setupFiles: ['<rootDir>/src/__tests__/helpers/jest-setup.ts'],
  globalSetup: '<rootDir>/src/__tests__/helpers/global-setup.ts',
  globalTeardown: '<rootDir>/src/__tests__/helpers/global-teardown.ts',
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/__tests__/**',
    '!src/web-only.ts' // covered by the Playwright web GUI suite (e2e/)
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  verbose: true,
  testPathIgnorePatterns: ['/node_modules/']
};
