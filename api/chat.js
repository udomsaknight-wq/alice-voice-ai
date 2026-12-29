import { getSupabaseAdmin, setCorsHeaders } from './_supabase.js';

function detectProvider(key) {
  const k = (key || '').trim();
  if (k.startsWith('gsk_')) return 'groq';
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.length >= 10) return 'gemini';
  return 'none';
}

function resolveKeyAndProvider(clientKey, preferredModel) {
  const trimmed = (clientKey || '').trim();
  if (trimmed.length >= 10) {
    return { apiKey: trimmed, provider: detectProvider(trimmed) };
  }
  // Fallback to Vercel Environment Variables (ปลอดภัย ไม่ต้องเก็บคีย์บนเบราว์เซอร์)
  if (preferredModel && preferredModel.startsWith('gemini') && process.env.GEMINI_API_KEY) {
    return { apiKey: process.env.GEMINI_API_KEY.trim(), provider: 'gemini' };
  }
  if (preferredModel && preferredModel.startsWith('openrouter') && process.env.OPENROUTER_API_KEY) {
    return { apiKey: process.env.OPENROUTER_API_KEY.trim(), provider: 'openrouter' };
  }
  if (process.env.GROQ_API_KEY) {
    return { apiKey: process.env.GROQ_API_KEY.trim(), provider: 'groq' };
  }
  if (process.env.GEMINI_API_KEY) {
    return { apiKey: process.env.GEMINI_API_KEY.trim(), provider: 'gemini' };
  }
  if (process.env.OPENROUTER_API_KEY) {
    return { apiKey: process.env.OPENROUTER_API_KEY.trim(), provider: 'openrouter' };
  }
  return { apiKey: '', provider: 'none' };
}

async function callCompat(endpoint, key, model, messages) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.76,
      max_tokens: 700
    })
  });
  const data = await res.json().catch(() => ({}));
  const text = data?.choices?.[0]?.message?.content;
  if (res.ok && text) {
    return { ok: true, text: text.trim(), model };
  }
  return { ok: false, error: data?.error?.message || `HTTP ${res.status}` };
}

async function callGemini(key, model, payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (res.ok && text) {
    return { ok: true, text: text.trim(), model };
  }
  return { ok: false, error: data?.error?.message || `HTTP ${res.status}` };
}

export default async function handler(req, res) {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  try {
    const {
      deviceId = '',
      message = '',
      history = [],
      userName = 'คุณอุดมศักดิ์',
      model = 'auto',
      apiKey: clientKey = '',
      saveToCloud = true,
      testOnly = false
    } = req.body || {};

    const cleanMsg = String(message || '').trim();
    if (!cleanMsg) {
      return res.status(400).json({ ok: false, error: 'กรุณาส่งข้อความ' });
    }

    const { apiKey, provider } = resolveKeyAndProvider(clientKey, model);
    if (provider === 'none' || !apiKey) {
      return res.status(400).json({
        ok: false,
        error: 'ไม่พบ API Key (กรุณาตั้งค่า GROQ_API_KEY / GEMINI_API_KEY บน Vercel หรือใส่คีย์ในหน้าตั้งค่า)'
      });
    }

    const sysPrompt = `คุณชื่อ "อลิส" เป็นเพื่อนสนิทผู้หญิงและผู้ช่วย AI ส่วนตัวของ "${userName}" ตอบเป็นภาษาไทยด้วยภาษาพูดที่อบอุ่น กระชับ เป็นธรรมชาติเหมือนคนคุยกันจริงๆ ห้ามใช้เครื่องหมายดอกจัน (*), #, ขีด bullet, ตาราง หรืออีโมจิ เพราะคำตอบจะถูกอ่านออกเสียงทันที`;

    const normalizedHistory = Array.isArray(history)
      ? history
          .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
          .slice(-12)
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
        const primary = (model !== 'auto' && !model.startsWith('gemini') && !model.startsWith('openrouter'))
          ? model
          : 'openai/gpt-oss-120b';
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
      const contents = normalizedHistory.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
      }));
      result = await callGemini(apiKey, usedModel, {
        system_instruction: { parts: [{ text: sysPrompt }] },
        contents
      });
    }

    if (!result.ok) {
      return res.status(502).json({ ok: false, error: result.error, provider });
    }

    let savedToCloud = false;
    const supabase = getSupabaseAdmin();
    if (!testOnly && saveToCloud && supabase && deviceId) {
      const { error: dbErr } = await supabase.from('alice_messages').insert([
        { device_id: deviceId, role: 'user', content: cleanMsg, provider, model: usedModel },
        { device_id: deviceId, role: 'assistant', content: result.text, provider, model: usedModel }
      ]);
      if (!dbErr) savedToCloud = true;
    }

    return res.status(200).json({
      ok: true,
      text: result.text,
      provider,
      model: usedModel,
      savedToCloud
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Internal Server Error' });
  }
}
