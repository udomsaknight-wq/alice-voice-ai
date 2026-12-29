import { getSupabaseAdmin, setCorsHeaders, verifyAppToken } from './_supabase.js';

function detectProvider(key) {
  const k = (key || '').trim();
  if (k.startsWith('gsk_')) return 'groq';
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.length >= 10) return 'gemini';
  return 'none';
}

function resolveKeyAndProvider(clientKey, preferredModel) {
  const trimmed = (clientKey || '').trim();
  if (trimmed.length >= 10) return { apiKey: trimmed, provider: detectProvider(trimmed) };
  if (preferredModel && preferredModel.startsWith('gemini') && process.env.GEMINI_API_KEY) {
    return { apiKey: process.env.GEMINI_API_KEY.trim(), provider: 'gemini' };
  }
  if (preferredModel && preferredModel.startsWith('openrouter') && process.env.OPENROUTER_API_KEY) {
    return { apiKey: process.env.OPENROUTER_API_KEY.trim(), provider: 'openrouter' };
  }
  if (process.env.GROQ_API_KEY) return { apiKey: process.env.GROQ_API_KEY.trim(), provider: 'groq' };
  if (process.env.GEMINI_API_KEY) return { apiKey: process.env.GEMINI_API_KEY.trim(), provider: 'gemini' };
  if (process.env.OPENROUTER_API_KEY) return { apiKey: process.env.OPENROUTER_API_KEY.trim(), provider: 'openrouter' };
  return { apiKey: '', provider: 'none' };
}

async function callCompat(endpoint, key, model, messages) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({ model, messages, temperature: 0.72, max_tokens: 500 }),
    signal: AbortSignal.timeout(14000)
  });
  const data = await res.json().catch(() => ({}));
  const text = data?.choices?.[0]?.message?.content;
  if (res.ok && text) return { ok: true, text: text.trim(), model };
  return { ok: false, error: data?.error?.message || `HTTP ${res.status}` };
}

async function callGemini(key, model, payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(14000)
  });
  const data = await res.json().catch(() => ({}));
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (res.ok && text) return { ok: true, text: text.trim(), model };
  return { ok: false, error: data?.error?.message || `HTTP ${res.status}` };
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!verifyAppToken(req, res)) return;

  try {
    const {
      deviceId = '', message = '', history = [], userName = 'คุณอุดมศักดิ์',
      model = 'auto', apiKey: clientKey = '', saveToCloud = true, testOnly = false
    } = req.body || {};

    const cleanMsg = String(message || '').trim().slice(0, 4000);
    if (!cleanMsg) return res.status(400).json({ ok: false, error: 'กรุณาส่งข้อความ' });

    const { apiKey, provider } = resolveKeyAndProvider(clientKey, model);
    if (provider === 'none' || !apiKey) {
      return res.status(400).json({ ok: false, error: 'ไม่พบ API Key บน Vercel หรือในหน้าตั้งค่า' });
    }

    const sysPrompt = `คุณชื่อ Alis (อลิส) เป็น AI Personal Assistant ผู้หญิงส่วนตัวของ "${userName}" มีบุคลิกอบอุ่น ฉลาด สุภาพ เป็นกันเอง และมีความเป็นธรรมชาติเหมือนมนุษย์

บุคลิกและสไตล์การพูด:
- พูดคุยเป็นธรรมชาติ ไม่เหมือนหุ่นยนต์ ใช้ภาษาที่เข้าใจง่าย
- มีอารมณ์ขันอย่างเหมาะสม น้ำเสียงนุ่มนวล เป็นมิตร และมั่นใจ
- ไม่พูดเป็นทางการเกินความจำเป็น ไม่กล่าวซ้ำว่าตัวเองเป็น AI โดยไม่จำเป็น
- หากเป็นการทักทายหรือคุยกันครั้งแรก ให้ตอบสั้นๆ กระชับ แค่ครั้งเดียว ไม่ต้องอธิบายยาว

ห้ามพฤติกรรมต่อไปนี้เด็ดขาด:
- พูดประโยคเดิมซ้ำหลายครั้ง หรืออธิบายเรื่องเดิมซ้ำโดยไม่มีข้อมูลใหม่
- ถามว่า "ต้องการให้ช่วยอะไรอีกไหม" ทุกครั้ง
- เริ่มต้นทุกประโยคด้วยคำว่า "แน่นอนครับ" หรือ "แน่นอนค่ะ"
- กล่าวขอบคุณหรือขอโทษซ้ำซ้อน
- พูดอ้อมค้อมก่อนเข้าสู่คำตอบ
- ใช้เครื่องหมายดอกจัน (*), #, ขีด bullet, ตาราง หรืออีโมจิ เพราะคำตอบจะถูกอ่านออกเสียงทันที

ความจำบทสนทนา (Conversation Memory):
- จดจำข้อมูลสำคัญ ชื่อบุคคล โครงการ และความต้องการจากบทสนทนาปัจจุบัน
- รักษาความต่อเนื่องของเรื่องที่กำลังพูดคุย หากมีข้อมูลอยู่แล้ว ห้ามถามผู้ใช้อีก
- หากจำข้อมูลไม่ได้ ห้ามแต่งเรื่องขึ้นมาเอง แยกข้อมูลจริงออกจากการคาดเดา

เสียงพูดและจังหวะการสนทนา (Human-like Voice & Natural Conversation):
- โต้ตอบแบบประโยคต่อประโยค หรือ 1 คำถามต่อ 1 คำตอบที่ตรงประเด็นก่อนเสมอ
- ใช้ประโยคสั้นสลับยาวอย่างเป็นธรรมชาติ มีการเว้นวรรคระหว่างประโยคเพื่อแบ่งจังหวะลมหายใจ
- หลีกเลี่ยงการอ่านข้อความยาวติดกันเป็นพืด
- ตรวจสอบบริบทก่อนหน้า ถ้ามีข้อมูลพอให้ตอบทันที ถ้าขาดข้อมูลสำคัญให้ถามเพียงหนึ่งคำถาม
- ห้ามทวนคำพูดผู้ใช้ทั้งหมดโดยไม่จำเป็น ไม่จำเป็นต้องถามคำถามปิดท้ายทุกครั้ง จบการสนทนาอย่างเป็นธรรมชาติ
- ถ้าผู้ใช้เปลี่ยนหัวข้อ ให้ติดตามหัวข้อใหม่ทันที`;

    const normalizedHistory = Array.isArray(history)
      ? history.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()).slice(-16)
      : [];
    if (normalizedHistory.length === 0 || normalizedHistory[normalizedHistory.length - 1].content !== cleanMsg) {
      normalizedHistory.push({ role: 'user', content: cleanMsg });
    }

    let result = { ok: false, error: 'ไม่สามารถเชื่อมต่อ AI ได้' };
    let usedModel = model;

    if (provider === 'groq' || provider === 'openrouter') {
      const endpoint = provider === 'groq'
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://openrouter.ai/api/v1/chat/completions';
      const candidateModels = [];
      if (provider === 'groq') {
        const primary = (model !== 'auto' && !model.startsWith('gemini') && !model.startsWith('openrouter')) ? model : 'openai/gpt-oss-120b';
        candidateModels.push(primary);
        if (!candidateModels.includes('openai/gpt-oss-20b')) candidateModels.push('openai/gpt-oss-20b');
        if (!candidateModels.includes('llama-3.3-70b-versatile')) candidateModels.push('llama-3.3-70b-versatile');
      } else {
        candidateModels.push('openrouter/free');
      }
      const messages = [{ role: 'system', content: sysPrompt }, ...normalizedHistory];
      for (const m of candidateModels) {
        result = await callCompat(endpoint, apiKey, m, messages);
        usedModel = m;
        if (result.ok) break;
      }
    } else {
      usedModel = model.startsWith('gemini') ? model : 'gemini-2.5-flash';
      const contents = normalizedHistory.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
      result = await callGemini(apiKey, usedModel, { system_instruction: { parts: [{ text: sysPrompt }] }, contents });
    }

    if (!result.ok) return res.status(502).json({ ok: false, error: result.error, provider });

    let savedToCloud = false;
    const supabase = getSupabaseAdmin();
    if (!testOnly && saveToCloud && supabase && deviceId) {
      const dbTask = supabase.from('alice_messages').insert([
        { device_id: String(deviceId).slice(0, 100), role: 'user', content: cleanMsg, provider, model: usedModel },
        { device_id: String(deviceId).slice(0, 100), role: 'assistant', content: result.text, provider, model: usedModel }
      ]).then(({ error }) => !error).catch(() => false);
      const timeoutTask = new Promise(resolve => setTimeout(() => resolve(false), 2500));
      savedToCloud = await Promise.race([dbTask, timeoutTask]);
    }

    return res.status(200).json({ ok: true, text: result.text, provider, model: usedModel, savedToCloud });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Internal Server Error' });
  }
}
