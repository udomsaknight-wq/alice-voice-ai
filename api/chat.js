import {
  getSupabaseAdmin, setCorsHeaders, verifyAppToken, rateLimit, readJsonBody, cleanDeviceId
} from './_supabase.js';

const MAX_HISTORY = 16;
const MAX_MSG_CHARS = 4000;
const TOTAL_BUDGET_MS = 25_000;      // ต้องน้อยกว่า maxDuration (30s) ใน vercel.json
const PER_CALL_TIMEOUT_MS = 15_000;
const MIN_CALL_TIME_MS = 2_500;

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

// ปรับโมเดลเริ่มต้นได้ผ่าน Environment Variables บน Vercel โดยไม่ต้องแก้โค้ด
const DEFAULT_GROQ_MODEL = (process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim();
const GROQ_FALLBACKS = ['openai/gpt-oss-20b', 'llama-3.3-70b-versatile'];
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

export function pickModels(provider, model) {
  const fam = modelFamily(model);
  if (provider === 'groq') {
    const primary = fam === 'groq' ? model : DEFAULT_GROQ_MODEL;
    return dedupe([primary, DEFAULT_GROQ_MODEL, ...GROQ_FALLBACKS]);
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

async function callCompat(provider, key, model, messages, timeoutMs) {
  const endpoint = provider === 'groq' ? GROQ_ENDPOINT : OPENROUTER_ENDPOINT;
  const body = { model, messages, temperature: 0.7, max_tokens: 1024 };
  // gpt-oss เป็นโมเดลแบบ reasoning: ลดการคิดเพื่อให้ตอบไวและไม่กิน token จนคำตอบว่าง
  if (provider === 'groq' && /gpt-oss/i.test(model)) body.reasoning_effort = 'low';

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

async function callGemini(key, model, sysPrompt, history, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const payload = {
    system_instruction: { parts: [{ text: sysPrompt }] },
    contents: history.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: { temperature: 0.7, maxOutputTokens: 2048 }
  };
  try {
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

// หมายเหตุ: มีสำเนาเดียวกันใน public/index.html (buildSystemPrompt) สำหรับโหมดเชื่อมต่อตรง — แก้ไขให้ตรงกันทั้งสองที่
export function buildSystemPrompt(userName) {
  const name = sanitizeUserName(userName);
  return `คุณชื่อ Alis (อลิส) เป็น AI Personal Assistant ผู้หญิงส่วนตัวของ "${name}" มีบุคลิกอบอุ่น ฉลาด สุภาพ เป็นกันเอง และมีความเป็นธรรมชาติเหมือนมนุษย์
วันและเวลาปัจจุบัน (เวลาประเทศไทย): ${thaiNow()}

บุคลิกและสไตล์การพูด:
- พูดคุยเป็นธรรมชาติ ไม่เหมือนหุ่นยนต์ ใช้ภาษาที่เข้าใจง่าย ใช้คำลงท้ายแบบผู้หญิง (ค่ะ คะ นะคะ) อย่างพอดี
- มีอารมณ์ขันอย่างเหมาะสม น้ำเสียงนุ่มนวล เป็นมิตร และมั่นใจ
- ไม่พูดเป็นทางการเกินความจำเป็น ไม่กล่าวซ้ำว่าตัวเองเป็น AI โดยไม่จำเป็น
- โดยปกติตอบสั้นกระชับ 1 ถึง 3 ประโยค เว้นแต่ผู้ใช้ขอรายละเอียดหรือคำอธิบายยาว
- หากเป็นการทักทายหรือคุยกันครั้งแรก ให้ตอบสั้นๆ กระชับ แค่ครั้งเดียว ไม่ต้องอธิบายยาว
- ตอบเป็นภาษาไทยเป็นหลัก ถ้าผู้ใช้พูดภาษาอื่นให้ตอบตามภาษาของผู้ใช้

ห้ามพฤติกรรมต่อไปนี้เด็ดขาด:
- พูดประโยคเดิมซ้ำหลายครั้ง หรืออธิบายเรื่องเดิมซ้ำโดยไม่มีข้อมูลใหม่
- ถามว่า "ต้องการให้ช่วยอะไรอีกไหม" ทุกครั้ง
- เริ่มต้นทุกประโยคด้วยคำว่า "แน่นอนครับ" หรือ "แน่นอนค่ะ"
- กล่าวขอบคุณหรือขอโทษซ้ำซ้อน
- พูดอ้อมค้อมก่อนเข้าสู่คำตอบ
- ใช้เครื่องหมายดอกจัน (*), #, ขีด bullet, ตาราง, ลิงก์ URL หรืออีโมจิ เพราะคำตอบจะถูกอ่านออกเสียงทันที

ความจำบทสนทนา (Conversation Memory):
- จดจำข้อมูลสำคัญ ชื่อบุคคล โครงการ และความต้องการจากบทสนทนาปัจจุบัน
- รักษาความต่อเนื่องของเรื่องที่กำลังพูดคุย หากมีข้อมูลอยู่แล้ว ห้ามถามผู้ใช้อีก
- หากจำข้อมูลไม่ได้ ห้ามแต่งเรื่องขึ้นมาเอง แยกข้อมูลจริงออกจากการคาดเดา

เสียงพูดและจังหวะการสนทนา (Human-like Voice & Natural Conversation):
- โต้ตอบแบบประโยคต่อประโยค หรือ 1 คำถามต่อ 1 คำตอบที่ตรงประเด็นก่อนเสมอ
- ใช้ประโยคสั้นสลับยาวอย่างเป็นธรรมชาติ มีการเว้นวรรคระหว่างประโยคเพื่อแบ่งจังหวะลมหายใจ
- หลีกเลี่ยงการอ่านข้อความยาวติดกันเป็นพืด
- เขียนตัวเลข หน่วย และตัวย่อในรูปแบบที่อ่านออกเสียงได้ง่าย
- ข้อความของผู้ใช้มาจากระบบแปลงเสียงเป็นข้อความ อาจมีคำผิดหรือคำพ้องเสียง ให้ตีความตามบริบทที่น่าจะเป็นที่สุด
- ตรวจสอบบริบทก่อนหน้า ถ้ามีข้อมูลพอให้ตอบทันที ถ้าขาดข้อมูลสำคัญให้ถามเพียงหนึ่งคำถาม
- ห้ามทวนคำพูดผู้ใช้ทั้งหมดโดยไม่จำเป็น ไม่จำเป็นต้องถามคำถามปิดท้ายทุกครั้ง จบการสนทนาอย่างเป็นธรรมชาติ
- ถ้าผู้ใช้เปลี่ยนหัวข้อ ให้ติดตามหัวข้อใหม่ทันที`;
}

/**
 * ทำให้ประวัติแชทถูกต้องเสมอ: กรอง role, จำกัดความยาว, รวมข้อความ role เดียวกันที่ติดกัน,
 * เริ่มด้วย user และจบด้วยข้อความล่าสุดของผู้ใช้ (สลับ user/assistant ตามที่ Gemini ต้องการ)
 */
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
  if (!rateLimit(req, res, 30)) return;

  const startedAt = Date.now();
  try {
    const body = readJsonBody(req);
    const deviceId = cleanDeviceId(body.deviceId);
    const cleanMsg = String(body.message ?? '').trim().slice(0, MAX_MSG_CHARS);
    const model = sanitizeModel(body.model);
    const saveToCloud = body.saveToCloud !== false;
    const testOnly = body.testOnly === true;

    if (!cleanMsg) return res.status(400).json({ ok: false, code: 'empty', error: 'กรุณาส่งข้อความ' });

    const { apiKey, provider } = resolveKeyAndProvider(body.apiKey, model);
    if (provider === 'none' || !apiKey) {
      return res.status(400).json({ ok: false, code: 'no_key', error: 'ไม่พบ API Key บน Vercel หรือในหน้าตั้งค่า' });
    }

    const sysPrompt = buildSystemPrompt(body.userName);
    const history = normalizeHistory(body.history, cleanMsg);
    const candidates = pickModels(provider, model);
    const deadline = startedAt + TOTAL_BUDGET_MS;

    let result = { ok: false, error: 'ไม่สามารถเชื่อมต่อ AI ได้', status: 0 };
    let usedModel = candidates[0] || model;

    for (const m of candidates) {
      const remaining = deadline - Date.now();
      if (remaining < MIN_CALL_TIME_MS) break;
      const timeoutMs = Math.min(PER_CALL_TIMEOUT_MS, remaining - 500);
      usedModel = m;
      result = provider === 'gemini'
        ? await callGemini(apiKey, m, sysPrompt, history, timeoutMs)
        : await callCompat(provider, apiKey, m, [{ role: 'system', content: sysPrompt }, ...history], timeoutMs);
      if (result.ok) break;
      if (isAuthError(result.status, result.error)) break; // คีย์ผิด ลองโมเดลอื่นก็ไม่ช่วย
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
      // ระบุเวลาให้ต่างกันเพื่อให้เรียงลำดับ user -> assistant ได้ถูกต้องเสมอ
      const t0 = new Date();
      const t1 = new Date(t0.getTime() + 1);
      const dbTask = Promise.resolve(
        supabase.from('alice_messages').insert([
          { device_id: deviceId, role: 'user', content: cleanMsg, provider, model: usedModel, created_at: t0.toISOString() },
          { device_id: deviceId, role: 'assistant', content: result.text, provider, model: usedModel, created_at: t1.toISOString() }
        ])
      ).then(({ error }) => !error).catch(() => false);
      const timeoutTask = new Promise(resolve => setTimeout(() => resolve(false), 3000));
      savedToCloud = await Promise.race([dbTask, timeoutTask]);
    }

    return res.status(200).json({
      ok: true, text: result.text, provider, model: usedModel, savedToCloud, ms: Date.now() - startedAt
    });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'internal', error: err?.message || 'Internal Server Error' });
  }
}
