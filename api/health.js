import { APP_VERSION, getSupabaseAdmin, setCorsHeaders, checkAppToken, isTokenRequired, rateLimit } from './_supabase.js';

/**
 * ตรวจสุขภาพระบบ (ไม่เรียก AI จึงไม่เปลือง quota)
 * - ทุกคนเห็นได้: version, tokenRequired, authorized
 * - เฉพาะผู้มี token ถูกต้อง (หรือเมื่อไม่ได้ตั้ง token): สถานะ provider / supabase
 */
export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!rateLimit(req, res, 60)) return;

  const tokenRequired = isTokenRequired();
  const authorized = checkAppToken(req);
  const out = { ok: true, version: APP_VERSION, tokenRequired, authorized };

  if (authorized) {
    out.providers = {
      groq: Boolean((process.env.GROQ_API_KEY || '').trim()),
      gemini: Boolean((process.env.GEMINI_API_KEY || '').trim()),
      openrouter: Boolean((process.env.OPENROUTER_API_KEY || '').trim())
    };
    out.supabase = Boolean(getSupabaseAdmin());
  }
  return res.status(200).json(out);
}
