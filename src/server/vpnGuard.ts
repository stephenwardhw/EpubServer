import type { NextFunction, Request, Response } from 'express';
import net from 'net';
import { config } from './config.ts';
import { getSetting } from './db.ts';

function normalizeIp(rawIp: string | undefined): string {
  if (!rawIp) return '127.0.0.1';
  const ip = rawIp.trim();
  if (ip.startsWith('::ffff:')) {
    return ip.slice(7);
  }
  return ip;
}

function ipv4ToLong(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    result = (result << 8) | num;
  }
  return result >>> 0;
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = [...left, ...Array(missing).fill('0'), ...right];
  let result = 0n;
  for (const seg of full) {
    const val = parseInt(seg || '0', 16);
    if (Number.isNaN(val) || val < 0 || val > 0xffff) return null;
    result = (result << 16n) | BigInt(val);
  }
  return result;
}

export function ipMatchesCidr(clientIpRaw: string, cidr: string): boolean {
  const clientIp = normalizeIp(clientIpRaw);
  const [rangeRaw, prefixRaw] = cidr.split('/');
  const rangeIp = normalizeIp(rangeRaw);

  if (net.isIPv4(clientIp) && net.isIPv4(rangeIp)) {
    const prefix = prefixRaw !== undefined ? Number(prefixRaw) : 32;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const ipNum = ipv4ToLong(clientIp);
    const rangeNum = ipv4ToLong(rangeIp);
    if (ipNum === null || rangeNum === null) return false;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (ipNum & mask) === (rangeNum & mask);
  }

  if (net.isIPv6(clientIp) && net.isIPv6(rangeIp)) {
    const prefix = prefixRaw !== undefined ? Number(prefixRaw) : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
    const ipBig = ipv6ToBigInt(clientIp);
    const rangeBig = ipv6ToBigInt(rangeIp);
    if (ipBig === null || rangeBig === null) return false;
    const shift = BigInt(128 - prefix);
    return (ipBig >> shift) === (rangeBig >> shift);
  }

  return false;
}

export function extractClientIp(req: Request): string {
  if (config.trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      const first = forwarded.split(',')[0]?.trim();
      if (first) return normalizeIp(first);
    }
  }
  return normalizeIp(req.ip || req.socket.remoteAddress);
}

export async function getVpnStatus(req: Request): Promise<{
  clientIp: string;
  matchesVpnCidr: boolean;
  strictMode: boolean;
  allowedCidrs: string[];
}> {
  const clientIp = extractClientIp(req);
  const strictSetting = await getSetting('admin_vpn_strict');
  const strictMode = strictSetting !== null ? strictSetting === 'true' : config.adminVpnStrict;
  const cidrsSetting = await getSetting('admin_vpn_cidrs');
  const allowedCidrs = cidrsSetting
    ? cidrsSetting.split(',').map((c) => c.trim()).filter(Boolean)
    : config.adminVpnCidrs;

  const matchesVpnCidr = allowedCidrs.some((cidr) => ipMatchesCidr(clientIp, cidr));
  return {
    clientIp,
    matchesVpnCidr,
    strictMode,
    allowedCidrs,
  };
}

export async function requireAdminVpn(req: Request, res: Response, next: NextFunction): Promise<void> {
  const status = await getVpnStatus(req);
  if (status.strictMode && !status.matchesVpnCidr) {
    res.status(403).json({
      error: 'Admin interface is restricted to authorized VPN subnets.',
      clientIp: status.clientIp,
    });
    return;
  }
  next();
}
