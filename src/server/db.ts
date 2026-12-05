import fs from 'fs';
import mysql from 'mysql2/promise';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';

export interface DbStatus {
  configuredClient: 'mysql' | 'sqlite';
  activeClient: 'mysql' | 'sqlite';
  host: string;
  database: string;
  fallbackReason?: string;
}

type SqlParam = string | number | null;

let mysqlPool: mysql.Pool | null = null;
let sqliteDb: DatabaseSync | null = null;

export const dbStatus: DbStatus = {
  configuredClient: config.dbClient as 'mysql' | 'sqlite',
  activeClient: 'sqlite',
  host: config.mysql.host,
  database: config.mysql.database,
};

function buildMysqlConnectionOptions(database?: string): mysql.PoolOptions {
  const opts: mysql.PoolOptions = {
    host: config.mysql.host,
    port: config.mysql.port,
    user: config.mysql.user,
    password: config.mysql.password,
    connectTimeout: 3000,
  };

  if (database) {
    opts.database = database;
  }

  if (config.mysql.ssl) {
    const sslOpts: { rejectUnauthorized: boolean; ca?: string } = {
      rejectUnauthorized: config.mysql.sslRejectUnauthorized,
    };
    if (config.mysql.sslCaPath && fs.existsSync(config.mysql.sslCaPath)) {
      sslOpts.ca = fs.readFileSync(config.mysql.sslCaPath, 'utf-8');
    }
    opts.ssl = sslOpts;
  }

  if (config.mysql.serverPublicKeyPath && fs.existsSync(config.mysql.serverPublicKeyPath)) {
    (opts as Record<string, unknown>).serverPublicKey = fs.readFileSync(config.mysql.serverPublicKeyPath, 'utf-8');
  } else if (config.mysql.allowPublicKeyRetrieval) {
    (opts as Record<string, unknown>).allowPublicKeyRetrieval = true;
  }

  return opts;
}

async function initMysql(): Promise<boolean> {
  try {
    // First connect without database to ensure database exists if permitted
    const bootstrapConn = await mysql.createConnection(buildMysqlConnectionOptions());
    const safeDbName = config.mysql.database.replace(/[^a-zA-Z0-9_]/g, '');
    if (safeDbName) {
      await bootstrapConn.query(`CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    }
    await bootstrapConn.end();

    mysqlPool = mysql.createPool({
      ...buildMysqlConnectionOptions(safeDbName || config.mysql.database),
      waitForConnections: true,
      connectionLimit: 10,
    });

    await mysqlPool.query('SELECT 1');
    dbStatus.activeClient = 'mysql';
    dbStatus.fallbackReason = undefined;
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to reach MySQL server';
    dbStatus.activeClient = 'sqlite';
    dbStatus.fallbackReason = `MySQL (${config.mysql.host}:${config.mysql.port}) unavailable: ${message}. Using embedded SQLite at ${config.sqlitePath}.`;
    if (mysqlPool) {
      await mysqlPool.end().catch(() => {});
      mysqlPool = null;
    }
    return false;
  }
}

function initSqlite(): void {
  sqliteDb = new DatabaseSync(config.sqlitePath);
  sqliteDb.exec('PRAGMA journal_mode = WAL;');
  sqliteDb.exec('PRAGMA foreign_keys = ON;');
  dbStatus.activeClient = 'sqlite';
}

export async function initDatabase(): Promise<void> {
  if (config.dbClient === 'mysql') {
    const ok = await initMysql();
    if (!ok) {
      initSqlite();
    }
  } else {
    initSqlite();
  }

  await createSchema();
}

async function createSchema(): Promise<void> {
  if (dbStatus.activeClient === 'mysql' && mysqlPool) {
    await mysqlPool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(64) NOT NULL UNIQUE,
        email VARCHAR(191) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role VARCHAR(16) NOT NULL DEFAULT 'reader',
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await mysqlPool.query(`
      CREATE TABLE IF NOT EXISTS books (
        id INT AUTO_INCREMENT PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        author VARCHAR(255) NOT NULL DEFAULT 'Unknown Author',
        genre VARCHAR(128) NOT NULL DEFAULT 'Uncategorized',
        description TEXT,
        language VARCHAR(32) NOT NULL DEFAULT 'en',
        isbn VARCHAR(64) DEFAULT '',
        published_year VARCHAR(32) DEFAULT '',
        format VARCHAR(16) NOT NULL,
        filename VARCHAR(255) NOT NULL,
        file_path VARCHAR(512) NOT NULL UNIQUE,
        file_size BIGINT NOT NULL DEFAULT 0,
        cover_path VARCHAR(512) DEFAULT '',
        source VARCHAR(32) NOT NULL DEFAULT 'local',
        external_id VARCHAR(128) DEFAULT '',
        metadata_enriched TINYINT(1) NOT NULL DEFAULT 0,
        added_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await mysqlPool.query(`
      CREATE TABLE IF NOT EXISTS reading_progress (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        book_id INT NOT NULL,
        location VARCHAR(512) NOT NULL DEFAULT '',
        percentage INT NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_user_book (user_id, book_id),
        CONSTRAINT fk_rp_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        CONSTRAINT fk_rp_book FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await mysqlPool.query(`
      CREATE TABLE IF NOT EXISTS scan_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        started_at DATETIME NOT NULL,
        finished_at DATETIME NOT NULL,
        files_found INT NOT NULL DEFAULT 0,
        files_imported INT NOT NULL DEFAULT 0,
        files_failed INT NOT NULL DEFAULT 0,
        summary TEXT
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await mysqlPool.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        setting_key VARCHAR(64) PRIMARY KEY,
        setting_value TEXT NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
  } else if (sqliteDb) {
    sqliteDb.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'reader',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS books (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT 'Unknown Author',
        genre TEXT NOT NULL DEFAULT 'Uncategorized',
        description TEXT DEFAULT '',
        language TEXT NOT NULL DEFAULT 'en',
        isbn TEXT DEFAULT '',
        published_year TEXT DEFAULT '',
        format TEXT NOT NULL,
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL UNIQUE,
        file_size INTEGER NOT NULL DEFAULT 0,
        cover_path TEXT DEFAULT '',
        source TEXT NOT NULL DEFAULT 'local',
        external_id TEXT DEFAULT '',
        metadata_enriched INTEGER NOT NULL DEFAULT 0,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS reading_progress (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        book_id INTEGER NOT NULL,
        location TEXT NOT NULL DEFAULT '',
        percentage INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (user_id, book_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS scan_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        files_found INTEGER NOT NULL DEFAULT 0,
        files_imported INTEGER NOT NULL DEFAULT 0,
        files_failed INTEGER NOT NULL DEFAULT 0,
        summary TEXT DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        setting_key TEXT PRIMARY KEY,
        setting_value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }
}

export async function dbAll<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
  if (dbStatus.activeClient === 'mysql' && mysqlPool) {
    const [rows] = await mysqlPool.execute(sql, params);
    return rows as T[];
  }
  if (!sqliteDb) throw new Error('Database not initialized');
  const stmt = sqliteDb.prepare(sql);
  return stmt.all(...params) as T[];
}

export async function dbGet<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | undefined> {
  const rows = await dbAll<T>(sql, params);
  return rows[0];
}

export async function dbRun(sql: string, params: SqlParam[] = []): Promise<{ insertId: number; changes: number }> {
  if (dbStatus.activeClient === 'mysql' && mysqlPool) {
    const [result] = await mysqlPool.execute(sql, params);
    const info = result as mysql.ResultSetHeader;
    return {
      insertId: Number(info.insertId || 0),
      changes: Number(info.affectedRows || 0),
    };
  }
  if (!sqliteDb) throw new Error('Database not initialized');
  const stmt = sqliteDb.prepare(sql);
  const info = stmt.run(...params);
  return {
    insertId: Number(info.lastInsertRowid || 0),
    changes: Number(info.changes || 0),
  };
}

export async function getSetting(key: string): Promise<string | null> {
  const row = await dbGet<{ setting_value: string }>(
    'SELECT setting_value FROM app_settings WHERE setting_key = ?',
    [key]
  );
  return row ? row.setting_value : null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const existing = await getSetting(key);
  if (existing !== null) {
    if (dbStatus.activeClient === 'mysql') {
      await dbRun('UPDATE app_settings SET setting_value = ?, updated_at = NOW() WHERE setting_key = ?', [value, key]);
    } else {
      await dbRun("UPDATE app_settings SET setting_value = ?, updated_at = datetime('now') WHERE setting_key = ?", [value, key]);
    }
  } else {
    await dbRun('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)', [key, value]);
  }
}
