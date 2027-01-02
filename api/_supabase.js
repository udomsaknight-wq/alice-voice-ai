import { createClient } from '@supabase/supabase-js';
import { timingSafeEqual } from 'node:crypto';

export const APP_VERSION = '5.0.4';

let cachedClient = null;
const APK_ASSET_ORIGIN = 'https://appassets.androidplatform.net';

export function getSupabaseAdmin() {
  const url = (process.env.SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) return null;
  if (!cachedClient) {
    cachedClient = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }
  return cachedClient;
}

/**
 * ส่งงานเบื้องหลังให้ Vercel waitUntil เพื่อไม่ต้องรอ DB ก่อนตอบผู้ใช้ (ลดเวลาตอบ 300-1500ms)
 * คืนค่า true หากฝากไว้กับ waitUntil สำเร็จ
 */
export function scheduleBackground(promise) {
  try {
    const sym = Symbol.for('@vercel/request-context');
    const ctx = globalThis[sym]?.get?.();
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(Promise.resolve(promise).catch(() => {}));
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * CORS
 * - ไม่ตั้ง ALLOWED_ORIGIN  -> อนุญาตทุก origin (สะท้อน origin ที่ส่งมา)
 * - ตั้ง ALLOWED_ORIGIN     -> อนุญาตเฉพาะรายการ (คั่นด้วย ,) เช่น
 *   https://your-app.vercel.app,https://appassets.androidplatform.net
 */
export function setCorsHeaders(req, res) {
  const allowedOrigin = (process.env.ALLOWED_ORIGIN || '').trim();
  const reqOrigin = String(req?.headers?.origin || '');
  if (allowedOrigin) {
    const allowedList = allowedOrigin.split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
    // แอป APK โหลด UI จาก Local Assets เสมอ จึงต้องอนุญาต origin นี้ไว้เสมอ (ไม่งั้น API ถูกบล็อกหากตั้ง ALLOWED_ORIGIN ไม่ครบ)
    if (!allowedList.includes(APK_ASSET_ORIGIN)) allowedList.push(APK_ASSET_ORIGIN);
    if (allowedList.includes('*')) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin || '*');
    } else if (reqOrigin && allowedList.includes(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin || '*');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-alice-token');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Cache-Control', 'no-store');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function isTokenRequired() {
  return Boolean((process.env.APP_SECRET_TOKEN || '').trim());
}

export function checkAppToken(req) {
  const expected = (process.env.APP_SECRET_TOKEN || '').trim();
  if (!expected) return true;
  const provided = String(req?.headers?.['x-alice-token'] || '').trim();
  return Boolean(provided) && safeEqual(provided, expected);
}

export function verifyAppToken(req, res) {
  if (checkAppToken(req)) return true;
  res.status(401).json({
    ok: false,
    code: 'app_token',
    error: 'Unauthorized: รหัสผ่านเชื่อมต่อ (App Secret Token) ไม่ถูกต้อง กรุณาตรวจสอบในหน้าตั้งค่า'
  });
  return false;
}

const rateBuckets = new Map();
export function rateLimit(req, res, defaultPerMin = 40) {
  const envLimit = process.env.RATE_LIMIT_PER_MIN;
  const max = envLimit !== undefined && envLimit !== '' ? Number(envLimit) : defaultPerMin;
  if (!Number.isFinite(max) || max <= 0) return true;

  const windowMs = 60_000;
  const fwd = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || String(req?.headers?.['x-real-ip'] || '') || req?.socket?.remoteAddress || 'unknown';
  const now = Date.now();

  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start >= windowMs) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;

  if (rateBuckets.size > 5000) {
    for (const [k, b] of rateBuckets) {
      if (now - b.start >= windowMs) rateBuckets.delete(k);
    }
  }

  if (bucket.count > max) {
    const retryAfter = Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ ok: false, code: 'rate_limit', error: `ส่งคำขอถี่เกินไป กรุณารอ ${retryAfter} วินาที` });
    return false;
  }
  return true;
}

export function readJsonBody(req) {
  const b = req?.body;
  if (!b) return {};
  if (typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  try {
    const parsed = JSON.parse(Buffer.isBuffer(b) ? b.toString('utf8') : String(b));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function cleanDeviceId(v) {
  // eslint-disable-next-line no-control-regex
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
}

export function clampNumber(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
