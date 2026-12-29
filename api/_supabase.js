import { createClient } from '@supabase/supabase-js';

let cachedClient = null;

export function getSupabaseAdmin() {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return null;
  if (!cachedClient) {
    cachedClient = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }
  return cachedClient;
}

export function setCorsHeaders(req, res) {
  const allowedOrigin = (process.env.ALLOWED_ORIGIN || '').trim();
  const reqOrigin = req?.headers?.origin || '';
  if (allowedOrigin) {
    const allowedList = allowedOrigin.split(',').map(s => s.trim()).filter(Boolean);
    if (allowedList.includes(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    } else if (allowedList.length > 0) {
      res.setHeader('Access-Control-Allow-Origin', allowedList[0]);
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin || '*');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-alice-token');
}

export function verifyAppToken(req, res) {
  const expected = (process.env.APP_SECRET_TOKEN || '').trim();
  if (!expected) return true;
  const provided = String(req.headers['x-alice-token'] || '').trim();
  if (provided && provided === expected) return true;
  res.status(401).json({
    ok: false,
    error: 'Unauthorized: รหัสผ่านเชื่อมต่อ (App Secret Token) ไม่ถูกต้อง กรุณาตรวจสอบในหน้าตั้งค่า'
  });
  return false;
}
