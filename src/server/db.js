import Database from 'better-sqlite3';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const migrations = [
  { version: 1, path: resolve(moduleDirectory, 'migrations/001_initial.sql') },
  { version: 2, path: resolve(moduleDirectory, 'migrations/002_imports_and_scheduler.sql') },
  { version: 3, path: resolve(moduleDirectory, 'migrations/003_rosters.sql') },
  { version: 4, path: resolve(moduleDirectory, 'migrations/004_feed_evidence.sql') },
  { version: 5, path: resolve(moduleDirectory, 'migrations/005_roster_strategy.sql') },
];

export async function openDatabase(databasePath = process.env.DATABASE_PATH ?? '.data/fantacalcio.sqlite') {
  const isMemoryDatabase = databasePath === ':memory:';
  const resolvedPath = isMemoryDatabase ? ':memory:' : resolve(databasePath);
  if (!isMemoryDatabase) {
    await mkdir(dirname(resolvedPath), { recursive: true });
  }

  const database = new Database(resolvedPath);
  database.pragma('foreign_keys = ON');
  database.pragma('busy_timeout = 5000');
  if (!isMemoryDatabase) {
    database.pragma('journal_mode = WAL');
  }

  try {
    const pendingMigrations = await Promise.all(
      migrations.map(async ({ version, path }) => ({ version, schema: await readFile(path, 'utf8') })),
    );
    migrate(database, pendingMigrations);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function migrate(database, pendingMigrations) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const isApplied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?');
  for (const { version, schema } of pendingMigrations) {
    if (isApplied.get(version)) continue;
    const applyMigration = database.transaction(() => {
      database.exec(schema);
      database
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(version, new Date().toISOString());
    });
    applyMigration();
  }
}
