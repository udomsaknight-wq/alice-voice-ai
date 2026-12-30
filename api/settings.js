import {
  getSupabaseAdmin, setCorsHeaders, verifyAppToken, rateLimit, readJsonBody, cleanDeviceId, clampNumber
} from './_supabase.js';

const DEFAULT_USER_NAME = 'คุณอุดมศักดิ์';

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!verifyAppToken(req, res)) return;
  if (!rateLimit(req, res, 60)) return;

  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(200).json({ ok: false, configured: false, error: 'ยังไม่ได้ตั้งค่า Supabase บน Vercel' });

  try {
    if (req.method === 'GET') {
      const deviceId = cleanDeviceId(req.query?.deviceId);
      if (!deviceId) return res.status(400).json({ ok: false, error: 'Missing deviceId' });
      const { data, error } = await supabase.from('alice_settings').select('*').eq('device_id', deviceId).maybeSingle();
      if (error) return res.status(500).json({ ok: false, configured: true, error: error.message });
      return res.status(200).json({ ok: true, configured: true, settings: data || null });
    }

    const body = readJsonBody(req);
    const deviceId = cleanDeviceId(body.deviceId);
    if (!deviceId) return res.status(400).json({ ok: false, error: 'Missing deviceId' });

    const basePayload = {
      device_id: deviceId,
      user_name: String(body.userName ?? DEFAULT_USER_NAME).replace(/[\r\n\t]/g, ' ').trim().slice(0, 80) || 'เพื่อน',
      model: String(body.model || 'auto').trim().slice(0, 80) || 'auto',
      voice_on: body.voiceOn !== false,
      rate: clampNumber(body.rate, 0.5, 2, 0.98),
      pitch: clampNumber(body.pitch, 0.5, 2, 1.05),
      echo_guard: body.echoGuard !== false,
      show_caption: body.showCaption !== false
    };

    const extendedPayload = {
      ...basePayload,
      smart_mode: body.smartMode === 'fast' ? 'fast' : 'smart',
      voice_boost: body.voiceBoost !== false,
      memory_notes: String(body.memoryNotes ?? '').trim().slice(0, 1500)
    };

    let { data, error } = await supabase.from('alice_settings').upsert(extendedPayload, { onConflict: 'device_id' }).select().single();

    // รองรับฐานข้อมูลเก่าที่ยังไม่ได้รัน schema ใหม่ (ไม่มีคอลัมน์ smart_mode / voice_boost / memory_notes)
    if (error && (error.code === 'PGRST204' || /column .* does not exist/i.test(String(error.message || '')))) {
      ({ data, error } = await supabase.from('alice_settings').upsert(basePayload, { onConflict: 'device_id' }).select().single());
    }

    if (error) return res.status(500).json({ ok: false, configured: true, error: error.message });
    return res.status(200).json({ ok: true, configured: true, settings: data });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Internal Server Error' });
  }
}
