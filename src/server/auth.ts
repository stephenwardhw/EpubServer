import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config.ts';
import { dbGet } from './db.ts';

export type UserRole = 'reader' | 'admin';

export interface AuthUser {
  id: number;
  username: string;
  email: string;
  role: UserRole;
  is_active: number;
  email_verified?: number;
  default_genre?: string;
  created_at: string;
}

export function hashVerificationToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

interface TokenPayload {
  sub: number;
  role: UserRole;
  exp: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
  } catch {
    return false;
  }
}

export function createSessionToken(user: AuthUser): string {
  const payload: TokenPayload = {
    sub: user.id,
    role: user.role,
    exp: Date.now() + 1000 * 60 * 60 * 24 * 7, // 7 days
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): TokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as TokenPayload;
    if (!payload || typeof payload.sub !== 'number' || typeof payload.exp !== 'number') {
      return null;
    }
    if (Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

const SESSION_COOKIE_NAME = 'folio_session';

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(eqIdx + 1).trim());
      } catch {
        return part.slice(eqIdx + 1).trim();
      }
    }
  }
  return null;
}

function isSecureRequest(req: Request): boolean {
  const fwd = req.headers['x-forwarded-proto'];
  if (typeof fwd === 'string' && fwd.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return Boolean(req.secure);
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const secure = isSecureRequest(req);
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    path: '/',
    maxAge: 1000 * 60 * 60 * 24 * 7,
    sameSite: secure ? 'none' : 'lax',
    secure,
  });
}

export function clearSessionCookie(req: Request, res: Response): void {
  const secure = isSecureRequest(req);
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    path: '/',
    sameSite: secure ? 'none' : 'lax',
    secure,
  });
}

interface StreamTicketPayload {
  uid: number;
  bid: number;
  exp: number;
}

export function createStreamTicket(userId: number, bookId: number): string {
  const payload: StreamTicketPayload = {
    uid: userId,
    bid: bookId,
    exp: Date.now() + 1000 * 60 * 60 * 12, // 12 hours
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(`stream:${encoded}`)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyStreamTicket(ticket: string, bookId: number): number | null {
  const parts = ticket.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(`stream:${encoded}`)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as StreamTicketPayload;
    if (!payload || payload.bid !== bookId || typeof payload.uid !== 'number' || Date.now() > payload.exp) {
      return null;
    }
    return payload.uid;
  } catch {
    return null;
  }
}

async function resolveUserFromBasicAuth(authHeader: string): Promise<AuthUser | null> {
  if (!authHeader.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf-8');
    const colonIdx = decoded.indexOf(':');
    if (colonIdx === -1) return null;
    const identifier = decoded.slice(0, colonIdx).trim();
    const password = decoded.slice(colonIdx + 1);
    if (!identifier || !password) return null;

    const row = await dbGet<AuthUser & { password_hash: string }>(
      'SELECT id, username, email, password_hash, role, is_active, email_verified, default_genre, created_at FROM users WHERE (username = ? OR email = ?) AND is_active = 1',
      [identifier, identifier.toLowerCase()]
    );
    if (!row || row.email_verified === 0 || !verifyPassword(password, row.password_hash)) {
      return null;
    }
    return {
      id: row.id,
      username: row.username,
      email: row.email,
      role: row.role,
      is_active: row.is_active,
      email_verified: row.email_verified,
      default_genre: row.default_genre || '',
      created_at: row.created_at,
    };
  } catch {
    return null;
  }
}

export async function attachUserIfPresent(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const payload = verifySessionToken(token);
    if (payload) {
      const user = await dbGet<AuthUser>(
        'SELECT id, username, email, role, is_active, email_verified, default_genre, created_at FROM users WHERE id = ? AND is_active = 1',
        [payload.sub]
      );
      if (user) {
        req.user = user;
      }
    }
    next();
    return;
  }

  if (authHeader && authHeader.startsWith('Basic ')) {
    const user = await resolveUserFromBasicAuth(authHeader);
    if (user) {
      req.user = user;
    }
    next();
    return;
  }

  const cookieToken = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
  if (cookieToken) {
    const payload = verifySessionToken(cookieToken);
    if (payload) {
      const user = await dbGet<AuthUser>(
        'SELECT id, username, email, role, is_active, email_verified, default_genre, created_at FROM users WHERE id = ? AND is_active = 1',
        [payload.sub]
      );
      if (user) {
        req.user = user;
      }
    }
  }

  next();
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Administrator authentication required.' });
    return;
  }
  if (req.user.role !== 'admin') {
    res.status(403).json({ error: 'Administrator privileges required. Reader accounts cannot access the Admin Console.' });
    return;
  }
  next();
}
