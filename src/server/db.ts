import fs from 'fs';
import mysql from 'mysql2/promise';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { logError, logInfo } from './logger.ts';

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
  configuredClient: config.dbClient,
  activeClient: config.dbClient,
  host: config.mysql.host,
  database: config.mysql.database,
};

interface MysqlLikeError extends Error {
  code?: string;
  errno?: number;
  sqlState?: string;
  sqlMessage?: string;
  syscall?: string;
  address?: string;
  port?: number;
  fatal?: boolean;
  cause?: unknown;
}

function getMysqlTroubleshootingHint(err: MysqlLikeError): string {
  const code = err.code || '';
  const msg = `${err.message || ''} ${err.sqlMessage || ''}`.toLowerCase();

  if (msg.includes('caching_sha2_password')) {
    return 'MySQL 8 caching_sha2_password requires TLS (DB_SSL="true"), a pinned key (DB_SERVER_PUBLIC_KEY_PATH), or DB_ALLOW_PUBLIC_KEY_RETRIEVAL="true" on a trusted LAN/VPN.';
  }
  if (code === 'ECONNREFUSED') {
    return `Connection refused at ${config.mysql.host}:${config.mysql.port}. Verify MySQL is running, listening on that port, and bind-address allows connections from this host.`;
  }
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return `Network timeout/unreachable connecting to ${config.mysql.host}:${config.mysql.port}. Check firewall rules, port 3306, and VPN/LAN routing.`;
  }
  if (code === 'ENOTFOUND') {
    return `DNS lookup failed for DB_HOST="${config.mysql.host}". Verify the hostname or IP address in .env.`;
  }
  if (code === 'ER_ACCESS_DENIED_ERROR' || err.errno === 1045) {
    return `Authentication rejected for user "${config.mysql.user}". Check DB_USER, DB_PASSWORD, and ensure MySQL grants access from this client host (e.g. '${config.mysql.user}'@'%').`;
  }
  if (code === 'ER_DBACCESS_DENIED_ERROR' || err.errno === 1044) {
    return `User "${config.mysql.user}" lacks privileges on database "${config.mysql.database}". Run GRANT ALL PRIVILEGES ON \`${config.mysql.database}\`.* TO '${config.mysql.user}'@'%'.`;
  }
  if (msg.includes('ssl') || msg.includes('certificate') || code === 'HANDSHAKE_SSL_ERROR') {
    return 'TLS/SSL handshake failed. Verify DB_SSL, DB_SSL_CA_PATH, or set DB_SSL_REJECT_UNAUTHORIZED="false" for self-signed certificates.';
  }
  return 'Verify DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME, and network connectivity in .env.';
}

function formatMysqlFailureDetails(err: unknown, stage: string): string {
  const e = (err instanceof Error ? err : new Error(String(err))) as MysqlLikeError;
  const sslCaExists = config.mysql.sslCaPath ? fs.existsSync(config.mysql.sslCaPath) : false;
  const pubKeyExists = config.mysql.serverPublicKeyPath ? fs.existsSync(config.mysql.serverPublicKeyPath) : false;

  const lines = [
    `MySQL connection failed during stage: ${stage}`,
    `  Message      : ${e.message || 'Unknown error'}`,
    `  Code / Errno : ${e.code || 'N/A'} / ${e.errno !== undefined ? e.errno : 'N/A'}`,
    ...(e.sqlState || e.sqlMessage
      ? [`  SQL State/Msg: ${e.sqlState || 'N/A'} — ${e.sqlMessage || ''}`]
      : []),
    ...(e.syscall || e.address
      ? [`  Socket Info  : syscall=${e.syscall || 'N/A'}, address=${e.address || 'N/A'}, port=${e.port ?? 'N/A'}`]
      : []),
    ...(typeof e.fatal === 'boolean' ? [`  Fatal        : ${e.fatal}`] : []),
    ...(e.cause ? [`  Cause        : ${e.cause instanceof Error ? e.cause.message : String(e.cause)}`] : []),
    `  Target       : mysql://${config.mysql.user}@${config.mysql.host}:${config.mysql.port}/${config.mysql.database} (passwordSet=${Boolean(config.mysql.password)})`,
    `  Auth/TLS Cfg : ssl=${config.mysql.ssl}, rejectUnauthorized=${config.mysql.sslRejectUnauthorized}, sslCaPath=${config.mysql.sslCaPath || 'none'} (exists=${sslCaExists}), serverPublicKeyPath=${config.mysql.serverPublicKeyPath || 'none'} (exists=${pubKeyExists}), allowPublicKeyRetrieval=${config.mysql.allowPublicKeyRetrieval}`,
    `  Hint         : ${getMysqlTroubleshootingHint(e)}`,
  ];

  return lines.join('\n');
}

function buildMysqlConnectionOptions(database?: string): mysql.PoolOptions {
  const opts: mysql.PoolOptions = {
    host: config.mysql.host,
    port: config.mysql.port,
    user: config.mysql.user,
    password: config.mysql.password,
    connectTimeout: 5000,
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

async function initMysql(): Promise<void> {
  const safeDbName = config.mysql.database.replace(/[^a-zA-Z0-9_]/g, '');
  logInfo(
    'database',
    `Connecting to MySQL at ${config.mysql.host}:${config.mysql.port}/${safeDbName || config.mysql.database} as "${config.mysql.user}" (ssl=${config.mysql.ssl}, allowPublicKeyRetrieval=${config.mysql.allowPublicKeyRetrieval})...`
  );

  let bootstrapConn: mysql.Connection | null = null;
  try {
    bootstrapConn = await mysql.createConnection(buildMysqlConnectionOptions());
    if (safeDbName) {
      await bootstrapConn.query(
        `CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
    }
    await bootstrapConn.end();
    bootstrapConn = null;
  } catch (err) {
    if (bootstrapConn) {
      await bootstrapConn.end().catch(() => {});
    }
    const details = formatMysqlFailureDetails(err, 'bootstrap (TCP/TLS handshake, auth, or CREATE DATABASE)');
    logError('database', `\n${details}`);
    throw new Error(details);
  }

  try {
    mysqlPool = mysql.createPool({
      ...buildMysqlConnectionOptions(safeDbName || config.mysql.database),
      waitForConnections: true,
      connectionLimit: 10,
    });

    await mysqlPool.query('SELECT 1');
    dbStatus.activeClient = 'mysql';
    dbStatus.fallbackReason = undefined;
    logInfo('database', `MySQL connection established successfully (${config.mysql.host}:${config.mysql.port}/${safeDbName || config.mysql.database}).`);
  } catch (err) {
    if (mysqlPool) {
      await mysqlPool.end().catch(() => {});
      mysqlPool = null;
    }
    const details = formatMysqlFailureDetails(err, 'pool verification (database selection / SELECT 1)');
    logError('database', `\n${details}`);
    throw new Error(details);
  }
}

function initSqlite(): void {
  sqliteDb = new DatabaseSync(config.sqlitePath);
  sqliteDb.exec('PRAGMA journal_mode = WAL;');
  sqliteDb.exec('PRAGMA foreign_keys = ON;');
  dbStatus.activeClient = 'sqlite';
  logInfo('database', `Initialized embedded SQLite database at ${config.sqlitePath}`);
}

export async function initDatabase(): Promise<void> {
  if (config.dbClient === 'mysql') {
    await initMysql();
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
        email_verified TINYINT(1) NOT NULL DEFAULT 1,
        verification_token_hash VARCHAR(128) NOT NULL DEFAULT '',
        verification_expires_at DATETIME NULL DEFAULT NULL,
        default_genre VARCHAR(128) NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await mysqlPool.query(`
      CREATE TABLE IF NOT EXISTS books (
        id INT AUTO_INCREMENT PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        author VARCHAR(255) NOT NULL DEFAULT 'Unknown Author',
        narrator VARCHAR(255) NOT NULL DEFAULT '',
        genre VARCHAR(128) NOT NULL DEFAULT 'Uncategorized',
        series VARCHAR(255) NOT NULL DEFAULT '',
        series_index DOUBLE NULL DEFAULT NULL,
        duration_seconds INT NOT NULL DEFAULT 0,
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
        is_read TINYINT(1) NOT NULL DEFAULT 0,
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

    await mysqlPool.query(`
      CREATE TABLE IF NOT EXISTS duplicate_exclusions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        book_id_a INT NOT NULL,
        book_id_b INT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_dup_pair (book_id_a, book_id_b),
        CONSTRAINT fk_de_book_a FOREIGN KEY (book_id_a) REFERENCES books(id) ON DELETE CASCADE,
        CONSTRAINT fk_de_book_b FOREIGN KEY (book_id_b) REFERENCES books(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await mysqlPool.query(`
      CREATE TABLE IF NOT EXISTS epub_bookmarks (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        book_id INT NOT NULL,
        cfi VARCHAR(512) NOT NULL,
        label VARCHAR(240) NOT NULL DEFAULT '',
        chapter VARCHAR(240) NOT NULL DEFAULT '',
        percentage INT NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_eb_user_book (user_id, book_id),
        CONSTRAINT fk_eb_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        CONSTRAINT fk_eb_book FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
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
        email_verified INTEGER NOT NULL DEFAULT 1,
        verification_token_hash TEXT NOT NULL DEFAULT '',
        verification_expires_at TEXT DEFAULT NULL,
        default_genre TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS books (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT 'Unknown Author',
        narrator TEXT NOT NULL DEFAULT '',
        genre TEXT NOT NULL DEFAULT 'Uncategorized',
        series TEXT NOT NULL DEFAULT '',
        series_index REAL DEFAULT NULL,
        duration_seconds INTEGER NOT NULL DEFAULT 0,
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
        is_read INTEGER NOT NULL DEFAULT 0,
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

      CREATE TABLE IF NOT EXISTS duplicate_exclusions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id_a INTEGER NOT NULL,
        book_id_b INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (book_id_a, book_id_b),
        FOREIGN KEY (book_id_a) REFERENCES books(id) ON DELETE CASCADE,
        FOREIGN KEY (book_id_b) REFERENCES books(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS epub_bookmarks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        book_id INTEGER NOT NULL,
        cfi TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        chapter TEXT NOT NULL DEFAULT '',
        percentage INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_eb_user_book ON epub_bookmarks (user_id, book_id);
    `);
  }

  await ensureUsersExtraColumns();
  await ensureBooksExtraColumns();
  await ensureReadingProgressExtraColumns();
}

async function ensureUsersExtraColumns(): Promise<void> {
  if (dbStatus.activeClient === 'mysql' && mysqlPool) {
    const [cols] = await mysqlPool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users'`,
      [config.mysql.database]
    );
    const names = new Set((cols as Array<{ COLUMN_NAME: string }>).map((c) => c.COLUMN_NAME.toLowerCase()));
    if (!names.has('email_verified')) {
      await mysqlPool.query(`ALTER TABLE users ADD COLUMN email_verified TINYINT(1) NOT NULL DEFAULT 1 AFTER is_active`);
    }
    if (!names.has('verification_token_hash')) {
      await mysqlPool.query(
        `ALTER TABLE users ADD COLUMN verification_token_hash VARCHAR(128) NOT NULL DEFAULT '' AFTER email_verified`
      );
    }
    if (!names.has('verification_expires_at')) {
      await mysqlPool.query(
        `ALTER TABLE users ADD COLUMN verification_expires_at DATETIME NULL DEFAULT NULL AFTER verification_token_hash`
      );
    }
    if (!names.has('default_genre')) {
      await mysqlPool.query(
        `ALTER TABLE users ADD COLUMN default_genre VARCHAR(128) NOT NULL DEFAULT '' AFTER verification_expires_at`
      );
    }
  } else if (sqliteDb) {
    const cols = sqliteDb.prepare(`PRAGMA table_info(users)`).all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name.toLowerCase()));
    if (!names.has('email_verified')) {
      sqliteDb.exec(`ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1`);
    }
    if (!names.has('verification_token_hash')) {
      sqliteDb.exec(`ALTER TABLE users ADD COLUMN verification_token_hash TEXT NOT NULL DEFAULT ''`);
    }
    if (!names.has('verification_expires_at')) {
      sqliteDb.exec(`ALTER TABLE users ADD COLUMN verification_expires_at TEXT DEFAULT NULL`);
    }
    if (!names.has('default_genre')) {
      sqliteDb.exec(`ALTER TABLE users ADD COLUMN default_genre TEXT NOT NULL DEFAULT ''`);
    }
  }
}

async function ensureBooksExtraColumns(): Promise<void> {
  if (dbStatus.activeClient === 'mysql' && mysqlPool) {
    const [cols] = await mysqlPool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'books'`,
      [config.mysql.database]
    );
    const names = new Set((cols as Array<{ COLUMN_NAME: string }>).map((c) => c.COLUMN_NAME.toLowerCase()));
    if (!names.has('series')) {
      await mysqlPool.query(`ALTER TABLE books ADD COLUMN series VARCHAR(255) NOT NULL DEFAULT '' AFTER genre`);
    }
    if (!names.has('series_index')) {
      await mysqlPool.query(`ALTER TABLE books ADD COLUMN series_index DOUBLE NULL DEFAULT NULL AFTER series`);
    }
    if (!names.has('narrator')) {
      await mysqlPool.query(`ALTER TABLE books ADD COLUMN narrator VARCHAR(255) NOT NULL DEFAULT '' AFTER author`);
    }
    if (!names.has('duration_seconds')) {
      await mysqlPool.query(`ALTER TABLE books ADD COLUMN duration_seconds INT NOT NULL DEFAULT 0 AFTER series_index`);
    }
  } else if (sqliteDb) {
    const cols = sqliteDb.prepare(`PRAGMA table_info(books)`).all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name.toLowerCase()));
    if (!names.has('series')) {
      sqliteDb.exec(`ALTER TABLE books ADD COLUMN series TEXT NOT NULL DEFAULT ''`);
    }
    if (!names.has('series_index')) {
      sqliteDb.exec(`ALTER TABLE books ADD COLUMN series_index REAL DEFAULT NULL`);
    }
    if (!names.has('narrator')) {
      sqliteDb.exec(`ALTER TABLE books ADD COLUMN narrator TEXT NOT NULL DEFAULT ''`);
    }
    if (!names.has('duration_seconds')) {
      sqliteDb.exec(`ALTER TABLE books ADD COLUMN duration_seconds INTEGER NOT NULL DEFAULT 0`);
    }
  }
}

async function ensureReadingProgressExtraColumns(): Promise<void> {
  if (dbStatus.activeClient === 'mysql' && mysqlPool) {
    const [cols] = await mysqlPool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'reading_progress'`,
      [config.mysql.database]
    );
    const names = new Set((cols as Array<{ COLUMN_NAME: string }>).map((c) => c.COLUMN_NAME.toLowerCase()));
    if (!names.has('is_read')) {
      await mysqlPool.query(
        `ALTER TABLE reading_progress ADD COLUMN is_read TINYINT(1) NOT NULL DEFAULT 0 AFTER percentage`
      );
    }
  } else if (sqliteDb) {
    const cols = sqliteDb.prepare(`PRAGMA table_info(reading_progress)`).all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name.toLowerCase()));
    if (!names.has('is_read')) {
      sqliteDb.exec(`ALTER TABLE reading_progress ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0`);
    }
  }
}

export async function dbAll<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
  if (dbStatus.activeClient === 'mysql' && mysqlPool) {
    try {
      const [rows] = await mysqlPool.execute(sql, params);
      return rows as T[];
    } catch (err) {
      logError('database', `\n${formatMysqlFailureDetails(err, 'query execution (dbAll)')}`);
      throw err;
    }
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
    try {
      const [result] = await mysqlPool.execute(sql, params);
      const info = result as mysql.ResultSetHeader;
      return {
        insertId: Number(info.insertId || 0),
        changes: Number(info.affectedRows || 0),
      };
    } catch (err) {
      logError('database', `\n${formatMysqlFailureDetails(err, 'query execution (dbRun)')}`);
      throw err;
    }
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
