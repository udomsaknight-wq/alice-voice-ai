import {
  getSupabaseAdmin, setCorsHeaders, verifyAppToken, rateLimit, readJsonBody, cleanDeviceId
} from './_supabase.js';

/** เรียงข้อความเก่า -> ใหม่ ถ้าเวลาเท่ากันให้ user มาก่อน assistant (รองรับข้อมูลเก่าที่ timestamp ซ้ำกัน) */
export function orderMessages(rows) {
  return (rows || [])
    .slice()
    .sort((a, b) => {
      const ta = String(a.created_at || '');
      const tb = String(b.created_at || '');
      if (ta !== tb) return ta < tb ? -1 : 1;
      const ra = a.role === 'user' ? 0 : 1;
      const rb = b.role === 'user' ? 0 : 1;
      return ra - rb;
    })
    .map(m => ({ role: m.role, content: m.content }));
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'DELETE') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!verifyAppToken(req, res)) return;
  if (!rateLimit(req, res, 60)) return;

  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(200).json({ ok: false, configured: false, messages: [], error: 'ยังไม่ได้ตั้งค่า Supabase บน Vercel' });

  const body = readJsonBody(req);
  const deviceId = cleanDeviceId(req.query?.deviceId || body.deviceId);
  if (!deviceId) return res.status(400).json({ ok: false, error: 'Missing deviceId' });

  try {
    if (req.method === 'GET') {
      const limit = Math.min(Math.max(parseInt(req.query?.limit || '16', 10) || 16, 2), 40);
      const { data, error } = await supabase
        .from('alice_messages')
        .select('role, content, created_at')
        .eq('device_id', deviceId)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) return res.status(500).json({ ok: false, configured: true, error: error.message });
      return res.status(200).json({ ok: true, configured: true, messages: orderMessages(data) });
    }

    const { error } = await supabase.from('alice_messages').delete().eq('device_id', deviceId);
    if (error) return res.status(500).json({ ok: false, configured: true, error: error.message });
    return res.status(200).json({ ok: true, configured: true, cleared: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Internal Server Error' });
  }
}
