import { getSupabaseAdmin, setCorsHeaders, verifyAppToken } from './_supabase.js';

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!verifyAppToken(req, res)) return;

  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(200).json({ ok: false, configured: false, error: 'ยังไม่ได้ตั้งค่า Supabase บน Vercel' });

  try {
    if (req.method === 'GET') {
      const deviceId = String(req.query.deviceId || '').trim().slice(0, 100);
      if (!deviceId) return res.status(400).json({ ok: false, error: 'Missing deviceId' });
      const { data, error } = await supabase.from('alice_settings').select('*').eq('device_id', deviceId).maybeSingle();
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.status(200).json({ ok: true, configured: true, settings: data || null });
    }
    if (req.method === 'POST') {
      const { deviceId, userName = 'คุณอุดมศักดิ์', model = 'auto', voiceOn = true, rate = 0.98, pitch = 1.05, echoGuard = true, showCaption = true } = req.body || {};
      if (!deviceId) return res.status(400).json({ ok: false, error: 'Missing deviceId' });
      const payload = {
        device_id: String(deviceId).trim().slice(0, 100),
        user_name: String(userName).trim().slice(0, 80) || 'เพื่อน',
        model: String(model || 'auto').slice(0, 80),
        voice_on: Boolean(voiceOn),
        rate: Number(rate) || 0.98,
        pitch: Number(pitch) || 1.05,
        echo_guard: Boolean(echoGuard),
        show_caption: Boolean(showCaption)
      };
      const { data, error } = await supabase.from('alice_settings').upsert(payload, { onConflict: 'device_id' }).select().single();
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.status(200).json({ ok: true, configured: true, settings: data });
    }
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Internal Server Error' });
  }
}
