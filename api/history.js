import { getSupabaseAdmin, setCorsHeaders } from './_supabase.js';

export default async function handler(req, res) {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return res.status(200).json({
      ok: false,
      configured: false,
      messages: [],
      error: 'ยังไม่ได้ตั้งค่า Supabase บน Vercel'
    });
  }

  const deviceId = String(req.query.deviceId || req.body?.deviceId || '').trim();
  if (!deviceId) return res.status(400).json({ ok: false, error: 'Missing deviceId' });

  try {
    if (req.method === 'GET') {
      const limit = Math.min(Math.max(parseInt(req.query.limit || '12', 10) || 12, 2), 40);
      const { data, error } = await supabase
        .from('alice_messages')
        .select('role, content, created_at')
        .eq('device_id', deviceId)
        .order('created_at', { ascending: false })
        .limit(limit);

      if (error) return res.status(500).json({ ok: false, error: error.message });
      const ordered = (data || []).reverse().map(m => ({ role: m.role, content: m.content }));
      return res.status(200).json({ ok: true, configured: true, messages: ordered });
    }

    if (req.method === 'DELETE') {
      const { error } = await supabase
        .from('alice_messages')
        .delete()
        .eq('device_id', deviceId);

      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.status(200).json({ ok: true, configured: true, cleared: true });
    }

    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Internal Server Error' });
  }
}
