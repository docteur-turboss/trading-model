const { dbJestConfig } = require('../../scripts/jest-db-config.cjs');
const baseConfig = require('./jest.config.js');

// One worker: every spec recreates the audit tables of the one test database.
/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = { ...dbJestConfig(baseConfig, { databases: ['mysql'] }), maxWorkers: 1 };
