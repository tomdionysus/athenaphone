//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//
// The live suite on the PJSIP engine (build/native/engine.node), against the
// Asterisk fixture. Separate from the unit config: it needs the fixture and a
// native build.
//
//   cmake -S native -B build/native -DENGINE_BUILD_NODE=ON
//   cmake --build build/native --target engine_node
//   npm run test:pjsip

module.exports = {
  preset: '@react-native/jest-preset',
  testEnvironment: 'node',
  globalSetup: '<rootDir>/test/integration/globalSetup.ts',
  testMatch: ['<rootDir>/test/pjsip/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  testTimeout: 40000,
};
