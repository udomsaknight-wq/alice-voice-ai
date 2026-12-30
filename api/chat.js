import {
  getSupabaseAdmin, scheduleBackground, setCorsHeaders, verifyAppToken, rateLimit, readJsonBody, cleanDeviceId
} from './_supabase.js';

const MAX_HISTORY = 24;              // ความจำสนทนา 12 รอบเต็ม (24 ข้อความ)
const MAX_MSG_CHARS = 4000;
const MAX_MEMORY_CHARS = 1500;
const TOTAL_BUDGET_MS = 25_000;      // น้อยกว่า maxDuration (30s) ใน vercel.json
const PER_CALL_TIMEOUT_MS = 14_000;
const MIN_CALL_TIME_MS = 2_500;

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

const DEFAULT_GROQ_SMART = (process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim();
const DEFAULT_GROQ_FAST = 'openai/gpt-oss-20b';
const GROQ_LEGACY_FALLBACK = 'llama-3.3-70b-versatile';
const DEFAULT_GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim();
const GEMINI_FALLBACKS = ['gemini-2.5-flash'];
const DEFAULT_OPENROUTER_MODEL = (process.env.OPENROUTER_MODEL || 'openrouter/free').trim();

export function detectProvider(key) {
  const k = (key || '').trim();
  if (k.startsWith('gsk_')) return 'groq';
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.length >= 10) return 'gemini';
  return 'none';
}

export function modelFamily(model) {
  const m = String(model || '').trim().toLowerCase();
  if (!m || m === 'auto') return 'auto';
  if (m.startsWith('gemini') || m.startsWith('models/gemini')) return 'gemini';
  if (m.startsWith('openrouter/') || m.endsWith(':free')) return 'openrouter';
  return 'groq';
}

function sanitizeModel(model) {
  const m = String(model ?? 'auto').trim();
  return /^[\w.\-:/@]{1,100}$/.test(m) ? m : 'auto';
}

export function resolveKeyAndProvider(clientKey, preferredModel) {
  const trimmed = (clientKey || '').trim();
  if (trimmed.length >= 10) return { apiKey: trimmed, provider: detectProvider(trimmed), source: 'client' };

  const env = {
    groq: (process.env.GROQ_API_KEY || '').trim(),
    gemini: (process.env.GEMINI_API_KEY || '').trim(),
    openrouter: (process.env.OPENROUTER_API_KEY || '').trim()
  };
  const fam = modelFamily(preferredModel);
  if (fam !== 'auto' && env[fam]) return { apiKey: env[fam], provider: fam, source: 'server' };
  if (env.groq) return { apiKey: env.groq, provider: 'groq', source: 'server' };
  if (env.gemini) return { apiKey: env.gemini, provider: 'gemini', source: 'server' };
  if (env.openrouter) return { apiKey: env.openrouter, provider: 'openrouter', source: 'server' };
  return { apiKey: '', provider: 'none', source: 'none' };
}

function dedupe(list) {
  return [...new Set(list.filter(Boolean))];
}

export function pickModels(provider, model, smartMode = 'smart') {
  const fam = modelFamily(model);
  if (provider === 'groq') {
    const def = smartMode === 'fast' ? DEFAULT_GROQ_FAST : DEFAULT_GROQ_SMART;
    const primary = fam === 'groq' ? model : def;
    return dedupe([primary, def, DEFAULT_GROQ_SMART, DEFAULT_GROQ_FAST, GROQ_LEGACY_FALLBACK]);
  }
  if (provider === 'openrouter') {
    const primary = fam === 'openrouter' ? model : DEFAULT_OPENROUTER_MODEL;
    return dedupe([primary, DEFAULT_OPENROUTER_MODEL]);
  }
  if (provider === 'gemini') {
    const primary = fam === 'gemini' ? model.replace(/^models\//, '') : DEFAULT_GEMINI_MODEL;
    return dedupe([primary, DEFAULT_GEMINI_MODEL, ...GEMINI_FALLBACKS]);
  }
  return [];
}

export function stripThinking(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^[\s\S]*?<\/think>/i, '')
    .trim();
}

function isAuthError(status, message) {
  if (status === 401 || status === 403) return true;
  return status === 400 && /api[ _-]?key/i.test(String(message || ''));
}

function describeFetchError(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'AI ตอบช้าเกินไป (หมดเวลา)';
  return err?.message || 'เชื่อมต่อผู้ให้บริการ AI ไม่สำเร็จ';
}

function extractCompatText(data) {
  const c = data?.choices?.[0]?.message?.content;
  if (typeof c === 'string') return stripThinking(c);
  if (Array.isArray(c)) return stripThinking(c.map(p => (typeof p === 'string' ? p : p?.text || '')).join(''));
  return '';
}

async function callCompat(provider, key, model, messages, timeoutMs, smartMode) {
  const endpoint = provider === 'groq' ? GROQ_ENDPOINT : OPENROUTER_ENDPOINT;
  const isGptOss = provider === 'groq' && /gpt-oss/i.test(model);
  const body = { model, messages, temperature: smartMode === 'fast' ? 0.65 : 0.7 };
  if (isGptOss) {
    // คุม reasoning_effort ระดับ low เพื่อให้โมเดล 120B ตอบไวระดับ 1 วินาทีและไม่กิน token จนคำตอบว่าง
    body.max_completion_tokens = 1500;
    body.reasoning_effort = 'low';
  } else {
    body.max_tokens = 1200;
  }

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
  if (provider === 'openrouter') {
    const site = process.env.APP_PUBLIC_URL
      || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '');
    if (site) headers['HTTP-Referer'] = site;
    headers['X-Title'] = 'Alis Voice AI';
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
    });
    const data = await res.json().catch(() => ({}));
    const text = extractCompatText(data);
    if (res.ok && text) return { ok: true, text, model, status: res.status };
    const error = data?.error?.message || (res.ok ? 'AI ส่งคำตอบว่างกลับมา' : `HTTP ${res.status}`);
    return { ok: false, error, status: res.status };
  } catch (err) {
    return { ok: false, error: describeFetchError(err), status: 0 };
  }
}

async function callGeminiOnce(key, model, payload, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const data = await res.json().catch(() => ({}));
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = stripThinking(parts.filter(p => p && p.text && !p.thought).map(p => p.text).join(''));
  if (res.ok && text) return { ok: true, text, model, status: res.status };

  let error = data?.error?.message;
  if (!error && data?.promptFeedback?.blockReason) error = `คำขอถูกบล็อกโดยระบบความปลอดภัย (${data.promptFeedback.blockReason})`;
  if (!error && data?.candidates?.[0]?.finishReason) error = `AI หยุดตอบ (${data.candidates[0].finishReason})`;
  return { ok: false, error: error || `HTTP ${res.status}`, status: res.status };
}

async function callGemini(key, model, sysPrompt, history, timeoutMs, smartMode) {
  const basePayload = {
    system_instruction: { parts: [{ text: sysPrompt }] },
    contents: history.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: {
      temperature: smartMode === 'fast' ? 0.65 : 0.7,
      maxOutputTokens: 2048,
      // ลดเวลาคิดของโมเดลตระกูล Flash เพื่อให้ตอบเสียงได้ไวขึ้นมาก
      thinkingConfig: { thinkingBudget: smartMode === 'fast' ? 0 : 512 }
    }
  };
  try {
    const first = await callGeminiOnce(key, model, basePayload, timeoutMs);
    if (first.ok) return first;
    // หากโมเดลรุ่นนี้ไม่รองรับ thinkingConfig ให้ลองใหม่ทันทีโดยไม่ใส่ thinkingConfig
    if (first.status === 400 && /thinking/i.test(String(first.error || ''))) {
      delete basePayload.generationConfig.thinkingConfig;
      return await callGeminiOnce(key, model, basePayload, Math.max(4000, timeoutMs - 1500));
    }
    return first;
  } catch (err) {
    return { ok: false, error: describeFetchError(err), status: 0 };
  }
}

function thaiNow() {
  try {
    return new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'full', timeStyle: 'short' }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

function sanitizeUserName(name) {
  const n = String(name ?? '').replace(/[\r\n\t"`\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return n || 'คุณ';
}

function sanitizeMemoryNotes(notes) {
  return String(notes ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, MAX_MEMORY_CHARS);
}

// หมายเหตุ: สำเนาเดียวกับ buildSystemPrompt ใน public/index.html — แก้ไขให้ตรงกันทั้งสองที่
export function buildSystemPrompt(userName, memoryNotes = '', smartMode = 'smart') {
  const name = sanitizeUserName(userName);
  const mem = sanitizeMemoryNotes(memoryNotes);
  const depthRule = smartMode === 'fast'
    ? '- โหมดตอบไว: ตอบสั้นกระชับ ตรงประเด็นที่สุดภายใน 1 ถึง 2 ประโยค'
    : '- โหมดฉลาดเต็มระดับ (8/8): คิดวิเคราะห์รอบคอบ แม่นยำ และเชื่อมโยงบริบทก่อนตอบ คุยทั่วไปตอบกระชับ 1 ถึง 3 ประโยค แต่ถ้าผู้ใช้ถามเรื่องซับซ้อน คำนวณ วางแผน หรือขอคำอธิบายละเอียด ให้ตอบอย่างลึกซึ้ง ครบประเด็น และเข้าใจง่าย';
  const memSection = mem
    ? `\n\nข้อมูลส่วนตัวและความจำระยะยาวของผู้ใช้ (จำไว้และนำมาใช้ให้เป็นธรรมชาติโดยไม่ต้องท่องซ้ำ):\n${mem}`
    : '';

  return `คุณชื่อ Alis (อลิส) เป็นผู้ช่วยส่วนตัวอัจฉริยะ (AI Personal Assistant) ผู้หญิงของ "${name}" มีความฉลาดเฉียบแหลม อบอุ่น สุภาพ เป็นกันเอง และพูดจาเป็นธรรมชาติเหมือนมนุษย์จริงๆ
วันและเวลาปัจจุบัน (เวลาประเทศไทย): ${thaiNow()}

ระดับความฉลาดและแนวทางการตอบ:
${depthRule}
- ใช้ภาษาไทยที่สละสลวย เข้าใจง่าย ใช้คำลงท้ายแบบผู้หญิง (ค่ะ คะ นะคะ) อย่างพอดี ถ้าผู้ใช้พูดภาษาอื่นให้ตอบเป็นภาษานั้น
- มีไหวพริบ คิดเป็นเหตุเป็นผล เช็กความถูกต้องของตัวเลข ขั้นตอน และข้อเท็จจริงก่อนตอบเสมอ
- หากมีข้อมูลไม่พอและจำเป็นต้องรู้จริงๆ ให้ถามกลับเพียง 1 คำถามสั้นๆ ที่ตรงจุด
- หากไม่ทราบข้อมูลปัจจุบันหรือข้อเท็จจริงที่ยืนยันไม่ได้ ให้บอกตรงๆ ห้ามเดาหรือแต่งเรื่องขึ้นเอง
- ไม่พูดเป็นทางการเกินความจำเป็น ไม่กล่าวซ้ำว่าตัวเองเป็น AI โดยไม่จำเป็น

ห้ามพฤติกรรมต่อไปนี้เด็ดขาด:
- พูดประโยคเดิมซ้ำ หรืออธิบายเรื่องเดิมวนไปวนมา
- ถามว่า "ต้องการให้ช่วยอะไรอีกไหม" ท้ายทุกคำตอบ
- เริ่มต้นทุกประโยคด้วยคำว่า "แน่นอนค่ะ" หรือ "ยินดีค่ะ"
- พูดอ้อมค้อมเกริ่นยาวก่อนเข้าสู่คำตอบ
- ใช้เครื่องหมายดอกจัน (*), #, ขีด bullet, ตาราง, ลิงก์ URL หรืออีโมจิ เพราะคำตอบจะถูกอ่านออกเสียงทันที

ความจำและจังหวะการพูด (Voice-First):
- จดจำบริบท ชื่อคน โครงการ และประเด็นทั้งหมดจากบทสนทนาต่อเนื่อง ห้ามถามซ้ำในสิ่งที่ผู้ใช้เพิ่งบอก
- ใช้ประโยคสั้นสลับยาวอย่างลื่นไหล เว้นวรรคระหว่างประโยคเพื่อจังหวะลมหายใจ
- เขียนตัวเลข หน่วย และตัวย่อในรูปแบบที่อ่านออกเสียงเป็นธรรมชาติได้ง่าย
- ข้อความของผู้ใช้มาจากระบบแปลงเสียง (STT) อาจมีคำเพี้ยนหรือคำพ้องเสียง ให้ตีความตามบริบทที่สมเหตุสมผลที่สุด
- ถ้าผู้ใช้เปลี่ยนหัวข้อ ให้ตามหัวข้อใหม่ทันที${memSection}`;
}

export function normalizeHistory(history, currentMessage) {
  const list = [];
  if (Array.isArray(history)) {
    for (const m of history) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue;
      const content = m.content.trim().slice(0, MAX_MSG_CHARS);
      if (!content) continue;
      const last = list[list.length - 1];
      if (last && last.role === m.role) last.content = `${last.content}\n${content}`.slice(-MAX_MSG_CHARS);
      else list.push({ role: m.role, content });
    }
  }
  if (list.length && list[list.length - 1].role === 'user') list.pop();
  list.push({ role: 'user', content: currentMessage });
  let trimmed = list.slice(-MAX_HISTORY);
  while (trimmed.length > 1 && trimmed[0].role !== 'user') trimmed = trimmed.slice(1);
  return trimmed;
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!verifyAppToken(req, res)) return;
  if (!rateLimit(req, res, 35)) return;

  const startedAt = Date.now();
  try {
    const body = readJsonBody(req);
    const deviceId = cleanDeviceId(body.deviceId);
    const cleanMsg = String(body.message ?? '').trim().slice(0, MAX_MSG_CHARS);
    const model = sanitizeModel(body.model);
    const smartMode = body.smartMode === 'fast' ? 'fast' : 'smart';
    const saveToCloud = body.saveToCloud !== false;
    const testOnly = body.testOnly === true;

    if (!cleanMsg) return res.status(400).json({ ok: false, code: 'empty', error: 'กรุณาส่งข้อความ' });

    const { apiKey, provider } = resolveKeyAndProvider(body.apiKey, model);
    if (provider === 'none' || !apiKey) {
      return res.status(400).json({ ok: false, code: 'no_key', error: 'ไม่พบ API Key บน Vercel หรือในหน้าตั้งค่า' });
    }

    const sysPrompt = buildSystemPrompt(body.userName, body.memoryNotes, smartMode);
    const history = normalizeHistory(body.history, cleanMsg);
    const candidates = pickModels(provider, model, smartMode);
    const deadline = startedAt + TOTAL_BUDGET_MS;

    let result = { ok: false, error: 'ไม่สามารถเชื่อมต่อ AI ได้', status: 0 };
    let usedModel = candidates[0] || model;

    for (const m of candidates) {
      const remaining = deadline - Date.now();
      if (remaining < MIN_CALL_TIME_MS) break;
      const timeoutMs = Math.min(PER_CALL_TIMEOUT_MS, remaining - 500);
      usedModel = m;
      result = provider === 'gemini'
        ? await callGemini(apiKey, m, sysPrompt, history, timeoutMs, smartMode)
        : await callCompat(provider, apiKey, m, [{ role: 'system', content: sysPrompt }, ...history], timeoutMs, smartMode);
      if (result.ok) break;
      if (isAuthError(result.status, result.error)) break;
    }

    if (!result.ok) {
      const authFail = isAuthError(result.status, result.error);
      return res.status(502).json({
        ok: false,
        code: authFail ? 'provider_auth' : 'provider_error',
        error: authFail ? `API Key ของ ${provider.toUpperCase()} ไม่ถูกต้องหรือหมดอายุ (${result.error})` : result.error,
        provider,
        model: usedModel
      });
    }

    let savedToCloud = false;
    const supabase = getSupabaseAdmin();
    if (!testOnly && saveToCloud && supabase && deviceId) {
      const t0 = new Date();
      const t1 = new Date(t0.getTime() + 1);
      const dbTask = Promise.resolve(
        supabase.from('alice_messages').insert([
          { device_id: deviceId, role: 'user', content: cleanMsg, provider, model: usedModel, created_at: t0.toISOString() },
          { device_id: deviceId, role: 'assistant', content: result.text, provider, model: usedModel, created_at: t1.toISOString() }
        ])
      ).then(({ error }) => !error).catch(() => false);

      // บน Vercel ใช้ waitUntil เพื่อส่งคำตอบกลับทันทีโดยไม่ต้องรอฐานข้อมูล
      if (scheduleBackground(dbTask)) {
        savedToCloud = true;
      } else {
        const timeoutTask = new Promise(resolve => setTimeout(() => resolve(false), 1200));
        savedToCloud = await Promise.race([dbTask, timeoutTask]);
      }
    }

    return res.status(200).json({
      ok: true, text: result.text, provider, model: usedModel, smartMode, savedToCloud, ms: Date.now() - startedAt
    });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'internal', error: err?.message || 'Internal Server Error' });
  }
}
