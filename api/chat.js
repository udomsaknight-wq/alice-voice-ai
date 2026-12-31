import {
  getSupabaseAdmin, scheduleBackground, setCorsHeaders, verifyAppToken, rateLimit, readJsonBody, cleanDeviceId
} from './_supabase.js';

const MAX_HISTORY = 24;              // ความจำสนทนา 12 รอบเต็ม (24 ข้อความ)
const MAX_HISTORY_CHARS = 5600;      // คุมขนาดรวมไม่ให้เกินลิมิต 8,000 TPM ของ Groq Free Tier
const MAX_MSG_CHARS = 4000;
const MAX_MEMORY_CHARS = 1500;
const TOTAL_BUDGET_MS = 25_000;      // น้อยกว่า maxDuration (30s) ใน vercel.json
const PER_CALL_TIMEOUT_MS = 13_000;
const MIN_CALL_TIME_MS = 2_500;

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

const DEFAULT_GROQ_SMART = (process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim();
const DEFAULT_GROQ_FAST = 'openai/gpt-oss-20b';
const GROQ_ALT_MODEL = 'qwen/qwen3.8-27b';
const DEFAULT_GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim();
const GEMINI_FALLBACKS = ['gemini-2.5-flash'];
const DEFAULT_OPENROUTER_MODEL = (process.env.OPENROUTER_MODEL || 'openrouter/free').trim();

// โมเดลเก่าที่ถูกปลดระวางบน Groq Free Tier — แปลงเป็น auto อัตโนมัติเพื่อไม่ให้ error 404
const DEPRECATED_MODELS = new Set([
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'llama3-70b-8192',
  'llama3-8b-8192',
  'mixtral-8x7b-32768',
  'gemma2-9b-it'
]);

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

export function sanitizeModel(model) {
  const m = String(model ?? 'auto').trim();
  if (!m || DEPRECATED_MODELS.has(m.toLowerCase())) return 'auto';
  return /^[\w.\-:/@]{1,100}$/.test(m) ? m : 'auto';
}

export function resolveKeyAndProvider(clientKey, preferredModel) {
  const chain = resolveProviderChain(clientKey, preferredModel);
  return chain[0] || { apiKey: '', provider: 'none', source: 'none' };
}

/**
 * สร้างลำดับผู้ให้บริการ AI สำรองทั้งหมดที่มีคีย์ (Multi-Provider Failover)
 * หาก Groq ติดโควตาหรือล่ม จะสลับไป Gemini / OpenRouter บน Vercel ให้อัตโนมัติทันที
 */
export function resolveProviderChain(clientKey, preferredModel, testOnly = false) {
  const chain = [];
  const seen = new Set();
  const push = (provider, apiKey, source) => {
    if (!apiKey || provider === 'none' || seen.has(`${provider}:${source}`)) return;
    seen.add(`${provider}:${source}`);
    chain.push({ provider, apiKey, source });
  };

  const trimmed = (clientKey || '').trim();
  if (trimmed.length >= 10) {
    push(detectProvider(trimmed), trimmed, 'client');
    // ตอนกด "ทดสอบการเชื่อมต่อ" ด้วยคีย์ที่กรอกเอง ไม่ต้องสลับไปคีย์เซิร์ฟเวอร์ เพื่อแจ้งผลคีย์นั้นตามจริง
    if (testOnly) return chain;
  }

  const env = {
    groq: (process.env.GROQ_API_KEY || '').trim(),
    gemini: (process.env.GEMINI_API_KEY || '').trim(),
    openrouter: (process.env.OPENROUTER_API_KEY || '').trim()
  };

  const fam = modelFamily(preferredModel);
  if (fam !== 'auto' && env[fam]) push(fam, env[fam], 'server');
  if (env.groq) push('groq', env.groq, 'server');
  if (env.gemini) push('gemini', env.gemini, 'server');
  if (env.openrouter) push('openrouter', env.openrouter, 'server');
  return chain;
}

function dedupe(list) {
  return [...new Set(list.filter(Boolean))];
}

export function pickModels(provider, model, smartMode = 'smart') {
  const clean = sanitizeModel(model);
  const fam = modelFamily(clean);
  if (provider === 'groq') {
    const def = smartMode === 'fast' ? DEFAULT_GROQ_FAST : DEFAULT_GROQ_SMART;
    const primary = fam === 'groq' ? clean : def;
    return dedupe(
      smartMode === 'fast'
        ? [primary, DEFAULT_GROQ_FAST, GROQ_ALT_MODEL, DEFAULT_GROQ_SMART]
        : [primary, DEFAULT_GROQ_SMART, DEFAULT_GROQ_FAST, GROQ_ALT_MODEL]
    );
  }
  if (provider === 'openrouter') {
    const primary = fam === 'openrouter' ? clean : DEFAULT_OPENROUTER_MODEL;
    return dedupe([primary, DEFAULT_OPENROUTER_MODEL]);
  }
  if (provider === 'gemini') {
    const primary = fam === 'gemini' ? clean.replace(/^models\//, '') : DEFAULT_GEMINI_MODEL;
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

/** ลบเส้นคั่นขีดยาว (-----, ====, ____, ────, |---|) ไม่ให้อลิสอ่านออกเสียงเป็น "ขีด ขีด ขีด" */
export function cleanVoiceArtifacts(text) {
  return String(text || '')
    .replace(/[*#_`~>•|\\]/g, ' ')
    .replace(/[\u2500-\u257F]+/g, ' ')
    .replace(/[-–—―_=~]{2,}/g, ' ')
    .replace(/(?:^|\s)[-–—―]+(?=\s|$)/gm, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isAuthError(status, message) {
  if (status === 401 || status === 403) return true;
  return status === 400 && /api[ _-]?key/i.test(String(message || ''));
}

function isTokenOrRateLimitError(status, message) {
  if (status === 413 || status === 429) return true;
  return /rate[ _-]?limit|tokens per minute|too large|quota/i.test(String(message || ''));
}

function describeFetchError(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'AI ตอบช้าเกินไป (หมดเวลา)';
  return err?.message || 'เชื่อมต่อผู้ให้บริการ AI ไม่สำเร็จ';
}

function extractCompatText(data) {
  const c = data?.choices?.[0]?.message?.content;
  if (typeof c === 'string') return cleanVoiceArtifacts(stripThinking(c));
  if (Array.isArray(c)) return cleanVoiceArtifacts(stripThinking(c.map(p => (typeof p === 'string' ? p : p?.text || '')).join('')));
  return '';
}

async function callCompat(provider, key, model, messages, timeoutMs, smartMode) {
  const endpoint = provider === 'groq' ? GROQ_ENDPOINT : OPENROUTER_ENDPOINT;
  const isGptOss = provider === 'groq' && /gpt-oss/i.test(model);
  const body = { model, messages, temperature: smartMode === 'fast' ? 0.65 : 0.7 };
  if (isGptOss) {
    body.max_completion_tokens = 1000;
    body.reasoning_effort = 'low';
  } else {
    body.max_tokens = 1000;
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
  const text = cleanVoiceArtifacts(stripThinking(parts.filter(p => p && p.text && !p.thought).map(p => p.text).join('')));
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
      thinkingConfig: { thinkingBudget: smartMode === 'fast' ? 0 : 512 }
    }
  };
  try {
    const first = await callGeminiOnce(key, model, basePayload, timeoutMs);
    if (first.ok) return first;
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
    ? '- โหมดตอบไว: ตอบสั้นกระชับ ตรงประเด็นใน 1–2 ประโยค'
    : '- โหมดฉลาด 8/8: คิดวิเคราะห์แม่นยำ คุยทั่วไปตอบกระชับ 1–3 ประโยค ถ้าถามเรื่องซับซ้อนหรือขอรายละเอียดให้ตอบครบถ้วนเข้าใจง่าย';
  const memSection = mem ? `\nความจำระยะยาวของผู้ใช้:\n${mem}` : '';

  return `คุณชื่อ Alis (อลิส) เป็นผู้ช่วยส่วนตัวอัจฉริยะผู้หญิงของ "${name}" อบอุ่น ฉลาด เป็นกันเอง พูดเป็นธรรมชาติเหมือนมนุษย์
วันเวลาปัจจุบัน (ไทย): ${thaiNow()}

แนวทางการตอบ:
${depthRule}
- ใช้ภาษาไทยสละสลวย ลงท้าย ค่ะ/คะ/นะคะ อย่างพอดี (ถ้าผู้ใช้พูดภาษาอื่นให้ตอบภาษานั้น)
- เช็กเหตุผลและตัวเลขให้แม่นยำ ถ้าไม่รู้ให้บอกตรงๆ ห้ามแต่งเรื่อง
- จดจำบริบทสนทนาต่อเนื่อง ห้ามถามซ้ำเรื่องที่ผู้ใช้บอกแล้ว และตีความคำเพี้ยนจากเสียง (STT) ตามบริบท
- เว้นวรรคประโยคให้อ่านออกเสียงลื่นไหลเป็นธรรมชาติ

ข้อห้ามเด็ดขาด (คำตอบจะถูกอ่านออกเสียงทันที):
- ห้ามใช้เส้นคั่น (---, ===, ___), ดอกจัน (*), #, ขีด bullet, ตาราง, URL หรืออีโมจิ
- ห้ามพูดวนซ้ำ ห้ามขึ้นต้นว่า "แน่นอนค่ะ" ทุกครั้ง และไม่ต้องถาม "มีอะไรให้ช่วยอีกไหม" ท้ายทุกคำตอบ${memSection}`;
}

export function normalizeHistory(history, currentMessage, maxChars = MAX_HISTORY_CHARS) {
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
  // คุมงบตัวอักษรรวม (เก็บข้อความล่าสุดไว้ครบเสมอ) เพื่อไม่ให้เกิน 8,000 TPM ของ Groq
  let total = trimmed.reduce((sum, m) => sum + m.content.length, 0);
  while (trimmed.length > 2 && total > maxChars) {
    const removed = trimmed.shift();
    total -= removed.content.length;
  }
  while (trimmed.length > 1 && trimmed[0].role !== 'user') trimmed = trimmed.slice(1);
  return trimmed;
}

function chooseBetterError(prev, next) {
  if (!prev) return next;
  const score = (e) => {
    if (!e) return 0;
    if (e.status === 429 || isTokenOrRateLimitError(e.status, e.error)) return 4;
    if (isAuthError(e.status, e.error)) return 3;
    if (e.status >= 500 || e.status === 0) return 2;
    return 1; // 404 model_not_found มีลำดับความสำคัญต่ำสุด
  };
  return score(next) >= score(prev) ? next : prev;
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

    const providerChain = resolveProviderChain(body.apiKey, model, testOnly);
    if (providerChain.length === 0) {
      return res.status(400).json({ ok: false, code: 'no_key', error: 'ไม่พบ API Key บน Vercel หรือในหน้าตั้งค่า' });
    }

    const sysPrompt = buildSystemPrompt(body.userName, body.memoryNotes, smartMode);
    const history = normalizeHistory(body.history, cleanMsg);
    const deadline = startedAt + TOTAL_BUDGET_MS;

    let winning = null;
    let bestErr = null;

    outer:
    for (const entry of providerChain) {
      const candidates = pickModels(entry.provider, model, smartMode);
      for (const m of candidates) {
        const remaining = deadline - Date.now();
        if (remaining < MIN_CALL_TIME_MS) break outer;
        const timeoutMs = Math.min(PER_CALL_TIMEOUT_MS, remaining - 500);

        let r = entry.provider === 'gemini'
          ? await callGemini(entry.apiKey, m, sysPrompt, history, timeoutMs, smartMode)
          : await callCompat(entry.provider, entry.apiKey, m, [{ role: 'system', content: sysPrompt }, ...history], timeoutMs, smartMode);

        // หากติด 413 หรือ TPM/ขนาดคำขอเกิน ขณะประวัติยาว ให้ลองลดประวัติเหลือ 4 ข้อความล่าสุดทันที 1 ครั้ง
        const isSizeLimit = r.status === 413 || /tokens|too large|context|length|tpm/i.test(String(r.error || ''));
        if (!r.ok && history.length > 4 && isSizeLimit) {
          const compactRem = deadline - Date.now();
          if (compactRem >= MIN_CALL_TIME_MS) {
            const compactHist = normalizeHistory(history.slice(-4), cleanMsg, 2200);
            const compactTimeout = Math.min(10_000, compactRem - 500);
            r = entry.provider === 'gemini'
              ? await callGemini(entry.apiKey, m, sysPrompt, compactHist, compactTimeout, smartMode)
              : await callCompat(entry.provider, entry.apiKey, m, [{ role: 'system', content: sysPrompt }, ...compactHist], compactTimeout, smartMode);
          }
        }

        if (r.ok) {
          winning = { text: r.text, provider: entry.provider, model: m };
          break outer;
        }

        bestErr = chooseBetterError(bestErr, { ...r, provider: entry.provider, model: m });
        if (isAuthError(r.status, r.error)) break; // คีย์ของ provider นี้ผิด -> ข้ามไป provider ถัดไปทันที
      }
    }

    if (!winning) {
      const errObj = bestErr || { error: 'ไม่สามารถเชื่อมต่อ AI ได้', status: 0, provider: providerChain[0].provider, model };
      const authFail = isAuthError(errObj.status, errObj.error);
      const rateFail = isTokenOrRateLimitError(errObj.status, errObj.error);
      let friendlyMsg = errObj.error;
      if (authFail) friendlyMsg = `API Key ของ ${String(errObj.provider).toUpperCase()} ไม่ถูกต้องหรือหมดอายุ (${errObj.error})`;
      else if (rateFail) friendlyMsg = 'โควตา AI เต็มชั่วคราว กรุณารอสัก 15–30 วินาทีแล้วลองพูดใหม่นะคะ';

      return res.status(502).json({
        ok: false,
        code: authFail ? 'provider_auth' : (rateFail ? 'rate_limit' : 'provider_error'),
        error: friendlyMsg,
        provider: errObj.provider,
        model: errObj.model
      });
    }

    let savedToCloud = false;
    const supabase = getSupabaseAdmin();
    if (!testOnly && saveToCloud && supabase && deviceId) {
      const t0 = new Date();
      const t1 = new Date(t0.getTime() + 1);
      const dbTask = Promise.resolve(
        supabase.from('alice_messages').insert([
          { device_id: deviceId, role: 'user', content: cleanMsg, provider: winning.provider, model: winning.model, created_at: t0.toISOString() },
          { device_id: deviceId, role: 'assistant', content: winning.text, provider: winning.provider, model: winning.model, created_at: t1.toISOString() }
        ])
      ).then(({ error }) => !error).catch(() => false);

      if (scheduleBackground(dbTask)) {
        savedToCloud = true;
      } else {
        const timeoutTask = new Promise(resolve => setTimeout(() => resolve(false), 1200));
        savedToCloud = await Promise.race([dbTask, timeoutTask]);
      }
    }

    return res.status(200).json({
      ok: true,
      text: winning.text,
      provider: winning.provider,
      model: winning.model,
      smartMode,
      savedToCloud,
      ms: Date.now() - startedAt
    });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'internal', error: err?.message || 'Internal Server Error' });
  }
}
