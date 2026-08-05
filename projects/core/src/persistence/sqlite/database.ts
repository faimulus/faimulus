import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SqliteDatabaseSource = string | DatabaseSync;

export interface SqliteConnection {
  readonly database: DatabaseSync;
  close(): void;
}

/** Opens and configures one owned SQLite database connection. */
export function createSqliteConnection(filename: string): SqliteConnection {
  if (filename !== ":memory:")
    fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
  const database = new DatabaseSync(filename);
  database.exec(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  let closed = false;
  return {
    database,
    close: () => {
      if (closed) return;
      closed = true;
      database.close();
    },
  };
}

/** Resolves a standalone owned connection or a shared borrowed connection. */
export function resolveSqliteConnection(
  source: SqliteDatabaseSource,
): SqliteConnection {
  if (typeof source === "string") return createSqliteConnection(source);
  return { database: source, close: () => undefined };
}
