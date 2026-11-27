import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const serverDirectory = path.resolve(scriptDirectory, '..');
const projectDirectory = path.resolve(serverDirectory, '..');
const protectedDevelopmentDatabases = [
  path.join(serverDirectory, 'prisma', 'dev.db'),
  path.join(serverDirectory, 'prisma', 'prisma', 'dev.db'),
];
const require = createRequire(import.meta.url);
const prismaCli = require.resolve('prisma/build/index.js');
const tsxCli = require.resolve('tsx/cli');
const protectedDevelopmentFiles = protectedDevelopmentDatabases.flatMap((database) => [
  database,
  `${database}-journal`,
  `${database}-wal`,
  `${database}-shm`,
]);

function isWithin(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function snapshotDevelopmentDatabase() {
  const entries = [];
  for (const filename of protectedDevelopmentFiles) {
    try {
      const contents = await readFile(filename);
      entries.push(`${filename}:${contents.length}:${createHash('sha256').update(contents).digest('hex')}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      entries.push(`${filename}:missing`);
    }
  }
  return entries.join('\n');
}

function minimalEnvironment(overrides) {
  const environment = {};
  const inheritedNames = [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'ComSpec',
    'PATHEXT',
    'PROCESSOR_ARCHITECTURE',
    'HOME',
  ];

  for (const name of inheritedNames) {
    if (process.env[name]) environment[name] = process.env[name];
  }

  return { ...environment, ...overrides };
}

function runNodeScript(script, args, options) {
  const result = spawnSync(process.execPath, [script, ...args], {
    ...options,
    windowsHide: true,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

let temporaryDirectory;
let developmentSnapshot;
let exitCode = 1;
let failure;
let developmentDatabaseChanged = false;

try {
  temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'efhamny-integration-'));
  if (isWithin(projectDirectory, temporaryDirectory)) {
    throw new Error('Temporary test directory must be outside the project directory.');
  }

  const testDatabase = path.join(temporaryDirectory, 'integration.db');
  const testUploads = path.join(temporaryDirectory, 'uploads');
  const testSchema = path.join(temporaryDirectory, 'schema.prisma');
  const schemaSource = path.join(serverDirectory, 'prisma', 'schema.prisma');
  const databaseUrl = `file:${testDatabase.replace(/\\/g, '/')}`;

  if (protectedDevelopmentDatabases.some((database) => path.resolve(testDatabase).toLowerCase() === path.resolve(database).toLowerCase())) {
    throw new Error('Refusing to use the development database for integration tests.');
  }

  await copyFile(schemaSource, testSchema);
  developmentSnapshot = await snapshotDevelopmentDatabase();

  const testEnvironment = minimalEnvironment({
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    UPLOAD_DIR: testUploads,
    PORT: '0',
    CLIENT_URL: 'http://127.0.0.1',
    AI_PROVIDER: 'openai',
    OPENAI_API_KEY: 'efhamny-integration-test-key',
    OPENAI_MODEL: 'integration-test-model',
    GROQ_API_KEY: '',
    GEMINI_API_KEY: '',
    EFHAMNY_TEST_ROOT: temporaryDirectory,
    EFHAMNY_TEST_DATABASE_PATH: testDatabase,
    EFHAMNY_TEST_UPLOAD_DIR: testUploads,
    EFHAMNY_PROTECTED_DEVELOPMENT_DATABASES: JSON.stringify(protectedDevelopmentDatabases),
    EFHAMNY_PROTECTED_UPLOADS: path.join(serverDirectory, 'uploads'),
  });

  console.log('Preparing disposable SQLite database from a temporary Prisma schema copy...');
  const schemaResult = runNodeScript(
    prismaCli,
    ['db', 'push', '--skip-generate', '--schema', testSchema],
    { cwd: temporaryDirectory, env: testEnvironment },
  );
  if (schemaResult !== 0) {
    throw new Error(`Temporary Prisma schema setup failed with exit code ${schemaResult}.`);
  }

  console.log('Running policy and isolated Express API integration tests...');
  exitCode = runNodeScript(
    tsxCli,
    ['--test', 'src/policy.test.ts', 'src/integration.test.ts'],
    { cwd: serverDirectory, env: testEnvironment },
  );
} catch (error) {
  failure = error;
  console.error(`Integration test setup failed: ${error.message}`);
} finally {
  if (developmentSnapshot !== undefined) {
    try {
      developmentDatabaseChanged = (await snapshotDevelopmentDatabase()) !== developmentSnapshot;
      if (developmentDatabaseChanged) {
        console.error('Safety check failed: the development SQLite database or its journal files changed during the test run.');
      } else {
        console.log('Development SQLite integrity check passed: database and journal files are unchanged.');
      }
    } catch (error) {
      failure ??= error;
      console.error(`Could not verify development database integrity: ${error.message}`);
    }
  }

  if (temporaryDirectory) {
    try {
      await rm(temporaryDirectory, { recursive: true, force: true });
    } catch (error) {
      failure ??= error;
      console.error(`Could not remove the disposable test directory: ${error.message}`);
    }
  }
}

process.exitCode = failure || developmentDatabaseChanged ? 1 : exitCode;
