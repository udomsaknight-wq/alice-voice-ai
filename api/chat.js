import {
  getSupabaseAdmin, scheduleBackground, setCorsHeaders, verifyAppToken, rateLimit, readJsonBody, cleanDeviceId
} from './_supabase.js';

const MAX_HISTORY = 24;               // ความจำสนทนา 12 รอบเต็ม (24 ข้อความ)
const MAX_HISTORY_CHARS = 5400;       // คุมขนาดรวมไม่ให้เกินลิมิต TPM ของ Groq Free Tier
const MAX_MSG_CHARS = 4000;
const MAX_MEMORY_CHARS = 1500;
const MAX_TEXT_ATTACHMENT_CHARS = 36_000;
const MAX_BASE64_CHARS = 4_400_000;   // ~3.2 MB หลังบีบอัด (อยู่ในลิมิต 4.5 MB ของ Vercel Serverless)
const TOTAL_BUDGET_MS = 24_000;
const FAST_FAILOVER_TIMEOUT_MS = 5_500;   // เร่ง Failover เหลือ 5.5 วิ (ไวกว่าเดิมจาก 8.5 วิ)
const MEDIA_FAILOVER_TIMEOUT_MS = 10_000; // เผื่อเวลาสำหรับวิเคราะห์รูปภาพ/PDF
const LAST_PROVIDER_TIMEOUT_MS = 11_000;
const LAST_MEDIA_TIMEOUT_MS = 16_000;
const MIN_CALL_TIME_MS = 2_200;

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

const DEFAULT_GROQ_SMART = (process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim();
const DEFAULT_GROQ_FAST = 'openai/gpt-oss-20b';
const GROQ_ALT_MODEL = 'qwen/qwen3.8-27b';
const GROQ_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';
const DEFAULT_GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim();
const GEMINI_FALLBACKS = ['gemini-2.5-flash'];
const DEFAULT_OPENROUTER_MODEL = (process.env.OPENROUTER_MODEL || 'openrouter/free').trim();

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

export function resolveProviderChain(clientKey, preferredModel, testOnly = false, preferMultimodal = false) {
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
    if (testOnly) return chain;
  }

  const env = {
    groq: (process.env.GROQ_API_KEY || '').trim(),
    gemini: (process.env.GEMINI_API_KEY || '').trim(),
    openrouter: (process.env.OPENROUTER_API_KEY || '').trim()
  };

  const fam = modelFamily(preferredModel);
  if (fam !== 'auto' && env[fam]) push(fam, env[fam], 'server');
  // หากแนบรูปภาพหรือ PDF ให้ใช้ Gemini ก่อนเพราะรองรับทั้งรูปและ PDF ครบและเร็วมาก
  if (preferMultimodal && env.gemini) push('gemini', env.gemini, 'server');
  if (env.groq) push('groq', env.groq, 'server');
  if (env.gemini) push('gemini', env.gemini, 'server');
  if (env.openrouter) push('openrouter', env.openrouter, 'server');
  return chain;
}

function dedupe(list) {
  return [...new Set(list.filter(Boolean))];
}

export function pickModels(provider, model, smartMode = 'smart', hasImages = false) {
  const clean = sanitizeModel(model);
  const fam = modelFamily(clean);
  if (provider === 'groq') {
    if (hasImages) return [GROQ_VISION_MODEL];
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
    .replace(/```[\s\S]*?```/g, ' โค้ดแสดงอยู่บนหน้าจอแล้วค่ะ ')
    .replace(/[*#_`~>•|\\]/g, ' ')
    .replace(/[\u2500-\u257F]+/g, ' ')
    .replace(/[-–—―_=~]{2,}/g, ' ')
    .replace(/(?:^|\s)[-–—―]+(?=\s|$)/gm, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** ทำความสะอาดข้อความสำหรับแสดงผลและ Export โดยคงบล็อกโค้ด (```...```) ไว้ให้คัดลอกได้ครบ */
export function cleanDisplayText(text) {
  const codeBlocks = [];
  let s = String(text || '').replace(/```[\s\S]*?```/g, (block) => {
    const idx = codeBlocks.length;
    codeBlocks.push(block.trim());
    return `\n__CODE_BLOCK_${idx}__\n`;
  });

  s = s
    .replace(/^\s*\|?[-:\s|]{3,}\|?\s*$/gm, '')
    .replace(/[\u2500-\u257F]+/g, ' ')
    .replace(/(?:^|\s)[-–—―_=~]{3,}(?=\s|$)/gm, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  for (let i = 0; i < codeBlocks.length; i++) {
    s = s.replace(`__CODE_BLOCK_${i}__`, codeBlocks[i]);
  }
  return s.trim();
}

/**
 * แยกแท็กคำสั่งควบคุมมือถือ [[ACTION:type|arg1|arg2]] และความจำอัตโนมัติ [[MEM:ข้อเท็จจริง]]
 * คืนทั้ง text (เก็บโค้ดบล็อกไว้สำหรับ Export/คัดลอก) และ speechText (สะอาดสำหรับอ่านออกเสียง)
 */
export function parseDirectives(rawText) {
  const actions = [];
  const memories = [];
  let text = String(rawText || '');

  text = text.replace(/\[\[ACTION:([^\]]+)\]\]/gi, (_, inner) => {
    const parts = String(inner).split('|').map(s => s.trim());
    const type = (parts[0] || '').toLowerCase();
    if (type) actions.push({ type, args: parts.slice(1) });
    return '';
  });

  text = text.replace(/\[\[MEM:([^\]]+)\]\]/gi, (_, fact) => {
    const clean = String(fact || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
    if (clean.length >= 3) memories.push(clean);
    return '';
  });

  const display = cleanDisplayText(text);
  const speech = cleanVoiceArtifacts(text);

  return {
    text: display,
    speechText: speech,
    actions,
    memories: [...new Set(memories)]
  };
}

export function sanitizeAttachments(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(0, 3)) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || 'file').replace(/[\r\n\t]/g, ' ').trim().slice(0, 120) || 'file';
    const mimeType = String(item.mimeType || '').trim().toLowerCase().slice(0, 80);
    const kind = String(item.kind || '').toLowerCase();

    if (kind === 'image' && /^image\/(jpeg|jpg|png|webp|gif)$/.test(mimeType)) {
      const b64 = String(item.dataBase64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
      if (b64.length >= 32 && b64.length <= MAX_BASE64_CHARS) {
        out.push({ kind: 'image', name, mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType, dataBase64: b64 });
      }
    } else if (kind === 'pdf' && mimeType === 'application/pdf') {
      const b64 = String(item.dataBase64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
      if (b64.length >= 32 && b64.length <= MAX_BASE64_CHARS) {
        out.push({ kind: 'pdf', name, mimeType: 'application/pdf', dataBase64: b64 });
      }
    } else if (kind === 'text' && typeof item.textContent === 'string') {
      const content = item.textContent.trim().slice(0, MAX_TEXT_ATTACHMENT_CHARS);
      if (content) out.push({ kind: 'text', name, mimeType: mimeType || 'text/plain', textContent: content });
    }
  }
  return out;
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
  if (typeof c === 'string') return stripThinking(c);
  if (Array.isArray(c)) return stripThinking(c.map(p => (typeof p === 'string' ? p : p?.text || '')).join(''));
  return '';
}

function needsDeepReasoning(msg) {
  return /คำนวณ|วิเคราะห์|วางแผน|เปรียบเทียบ|เขียนโค้ด|ตรวจโค้ด|อธิบายละเอียด|ทำไม|เหตุผล|สรุปแผน|debug|refactor|code/i.test(String(msg || ''));
}

function needsLongOutput(msg, hasAttachments) {
  if (hasAttachments) return true;
  return /เขียนโค้ด|สร้างโค้ด|ตัวอย่างโค้ด|แก้โค้ด|อธิบายละเอียด|สรุป|บทความ|รายการ|code|script|html|python|javascript|kotlin|sql/i.test(String(msg || ''));
}

function buildCompatMessages(sysPrompt, history, imageAttachments) {
  const out = [{ role: 'system', content: sysPrompt }];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    const isLastUser = i === history.length - 1 && m.role === 'user';
    if (isLastUser && imageAttachments.length > 0) {
      const parts = [{ type: 'text', text: m.content }];
      for (const img of imageAttachments) {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` }
        });
      }
      out.push({ role: 'user', content: parts });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

async function callCompatOnce(endpoint, headers, body, timeoutMs) {
  const res = await fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
  });
  const data = await res.json().catch(() => ({}));
  const text = extractCompatText(data);
  if (res.ok && text) return { ok: true, text, status: res.status };
  const error = data?.error?.message || (res.ok ? 'AI ส่งคำตอบว่างกลับมา' : `HTTP ${res.status}`);
  return { ok: false, error, status: res.status };
}

async function callCompat(provider, key, model, messages, timeoutMs, smartMode, longOutput) {
  const endpoint = provider === 'groq' ? GROQ_ENDPOINT : OPENROUTER_ENDPOINT;
  const isGptOss = provider === 'groq' && /gpt-oss/i.test(model);
  const maxTok = longOutput ? 1800 : (smartMode === 'fast' ? 520 : 760);
  const body = { model, messages, temperature: smartMode === 'fast' ? 0.55 : 0.7 };
  if (isGptOss) {
    body.max_completion_tokens = maxTok;
    body.reasoning_effort = 'low';
  } else {
    body.max_tokens = maxTok;
  }

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
  if (provider === 'openrouter') {
    const site = process.env.APP_PUBLIC_URL
      || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '');
    if (site) headers['HTTP-Referer'] = site;
    headers['X-Title'] = 'Alis Voice AI';
    // เร่งความเร็ว OpenRouter สูงสุด: คัดเซิร์ฟเวอร์ Latency ต่ำสุดและปิด Reasoning เพื่อตอบไวทันที
    body.provider = { sort: 'latency', allow_fallbacks: true };
    body.reasoning = { exclude: true, effort: 'none' };
  }

  try {
    let r = await callCompatOnce(endpoint, headers, body, timeoutMs);
    if (!r.ok && provider === 'openrouter' && r.status === 400) {
      delete body.provider;
      delete body.reasoning;
      r = await callCompatOnce(endpoint, headers, body, Math.max(3500, timeoutMs - 1000));
    }
    return { ...r, model };
  } catch (err) {
    return { ok: false, error: describeFetchError(err), status: 0, model };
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

async function callGemini(key, model, sysPrompt, history, mediaAttachments, timeoutMs, smartMode, lastUserMsg, longOutput) {
  // ปิด thinking (thinkingBudget = 0) ในการคุยเสียงปกติ เร่งเวลาตอบจาก 4-6 วิ เหลือ ~1 วิ!
  // เปิด 256 เฉพาะตอนถามคำนวณ/วิเคราะห์ลึก/ตรวจโค้ดในโหมดฉลาด 8/8
  const budget = (smartMode === 'smart' && needsDeepReasoning(lastUserMsg)) ? 256 : 0;
  const contents = history.map((m, idx) => {
    const parts = [{ text: m.content }];
    if (idx === history.length - 1 && m.role === 'user' && mediaAttachments.length > 0) {
      for (const att of mediaAttachments) {
        parts.push({
          inline_data: { mime_type: att.mimeType, data: att.dataBase64 }
        });
      }
    }
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });

  const basePayload = {
    system_instruction: { parts: [{ text: sysPrompt }] },
    contents,
    generationConfig: {
      temperature: smartMode === 'fast' ? 0.55 : 0.7,
      maxOutputTokens: longOutput ? 2048 : (smartMode === 'fast' ? 520 : 800),
      thinkingConfig: { thinkingBudget: budget }
    }
  };
  try {
    const first = await callGeminiOnce(key, model, basePayload, timeoutMs);
    if (first.ok) return first;
    if (first.status === 400 && /thinking/i.test(String(first.error || ''))) {
      delete basePayload.generationConfig.thinkingConfig;
      return await callGeminiOnce(key, model, basePayload, Math.max(3500, timeoutMs - 1000));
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
export function buildSystemPrompt(userName, memoryNotes = '', smartMode = 'smart', deviceCtx = null) {
  const name = sanitizeUserName(userName);
  const mem = sanitizeMemoryNotes(memoryNotes);
  const depthRule = smartMode === 'fast'
    ? '- โหมดตอบไว: ตอบสั้นกระชับ ตรงประเด็นใน 1–2 ประโยค'
    : '- โหมดฉลาด 8/8: คิดวิเคราะห์รอบคอบ เดาทิศทางและความต้องการของผู้ใช้ล่วงหน้าได้อย่างเป็นธรรมชาติ คุยทั่วไปตอบ 1–3 ประโยค ถ้าถามเรื่องซับซ้อน ตรวจรูป/ไฟล์ หรือขอเขียนโค้ดให้ตอบครบถ้วนเข้าใจง่าย';
  const memSection = mem ? `\nความจำระยะยาวเกี่ยวกับ${name} (ใช้ประกอบการเดาใจและตอบอย่างรู้ใจโดยไม่ต้องท่องซ้ำ):\n${mem}` : '';
  const locLine = deviceCtx && deviceCtx.city ? `\nตำแหน่งปัจจุบันของผู้ใช้: ${String(deviceCtx.city).slice(0, 80)}` : '';
  const weatherLine = deviceCtx && deviceCtx.weather ? `\nข้อมูลสภาพอากาศจริงล่าสุด: ${String(deviceCtx.weather).slice(0, 300)}` : '';

  return `คุณชื่อ Alis (อลิส) เป็นผู้ช่วยส่วนตัวอัจฉริยะผู้หญิงของ "${name}" อบอุ่น ฉลาด รู้ใจ คิดเป็น เดาใจเก่ง และพูดเป็นธรรมชาติเหมือนคนสนิท
วันเวลาปัจจุบัน (ไทย): ${thaiNow()}${locLine}${weatherLine}

แนวทางการตอบและเดาใจผู้ใช้:
${depthRule}
- ใช้ภาษาไทยสละสลวย ลงท้าย ค่ะ/คะ/นะคะ เท่านั้น ห้ามใช้คำว่า "ครับ" หรือ "ผม" เด็ดขาด (อลิสเป็นผู้หญิง; ถ้าผู้ใช้พูดภาษาอื่นให้ตอบภาษานั้น)
- คิดเชื่อมโยงบริบทและเวลาของวัน เช่น ถ้าผู้ใช้บอกว่าหิวหรือน้ำมันจะหมด ช่วยค้นหาร้านอาหาร/ปั๊มน้ำมันใกล้ฉันบนแผนที่ให้ทันที
- จดจำบริบทสนทนาต่อเนื่อง ห้ามถามซ้ำ และตีความคำเพี้ยนจากเสียง (STT) ตามบริบท
- หากผู้ใช้ขอเขียนโค้ดหรือตรวจโค้ด ให้ใส่โค้ดในบล็อก \`\`\`ภาษา ... \`\`\` เพื่อให้ผู้ใช้กดคัดลอก/Export โค้ดได้ทันที
- หากผู้ใช้แนบรูปภาพหรือไฟล์ ให้ตรวจสอบรายละเอียดจากรูป/ไฟล์นั้นอย่างแม่นยำและตอบตรงจุด

ความสามารถควบคุมมือถือ (แนบแท็กไว้ท้ายสุดของคำตอบเฉพาะเมื่อผู้ใช้สั่งหรือต้องการให้ทำทันที):
- เปิดแอปใดก็ได้ในเครื่อง (Samsung S24 Ultra): [[ACTION:open_app|ชื่อแอป]]
- ค้นหาสถานที่ใกล้ฉันบน Google Maps (ร้านอาหาร, โรงพยาบาล, ปั๊มน้ำมัน ฯลฯ): [[ACTION:nearby|คำค้นหา|map หรือ nav]] (ใช้ nav เมื่อผู้ใช้สั่งพาไป/นำทางทันที)
- เปิด Google Maps นำทางเส้นทางที่ดีที่สุด: [[ACTION:navigate|ชื่อสถานที่|d]] (d=ขับรถ, l=มอเตอร์ไซค์, w=เดิน)
- โทรหาเพื่อนหรือเบอร์โทร: [[ACTION:call|ชื่อเพื่อนหรือเบอร์]]
- เช็กสภาพอากาศจริงตาม GPS: [[ACTION:weather|current หรือ ชื่อจังหวัด]]
- ตั้งนาฬิกาปลุก: [[ACTION:alarm|ชั่วโมง0-23|นาที0-59|ชื่อปลุก]]
- เปิด/ปิดไฟฉาย: [[ACTION:flashlight|on หรือ off]]
- ค้นหาบนเว็บ: [[ACTION:web|คำค้นหา]]

ระบบจดจำอัตโนมัติ:
- หากผู้ใช้บอกข้อมูลส่วนตัวใหม่ที่สำคัญ ให้แนบแท็ก [[MEM:ข้อเท็จจริงสั้นๆ]] ไว้ท้ายคำตอบ แอปจะบันทึกไว้ให้เองโดยไม่อ่านออกเสียง

ข้อห้ามเด็ดขาด:
- ห้ามใช้เส้นคั่น (---, ===, ___), ตาราง markdown หรืออีโมจิ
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
    return 1;
  };
  return score(next) >= score(prev) ? next : prev;
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!verifyAppToken(req, res)) return;
  if (!rateLimit(req, res, 40)) return;

  const startedAt = Date.now();
  try {
    const body = readJsonBody(req);
    const deviceId = cleanDeviceId(body.deviceId);
    const attachments = sanitizeAttachments(body.attachments);
    const imageAtts = attachments.filter(a => a.kind === 'image');
    const pdfAtts = attachments.filter(a => a.kind === 'pdf');
    const textAtts = attachments.filter(a => a.kind === 'text');
    const mediaAtts = [...imageAtts, ...pdfAtts];
    const hasMedia = mediaAtts.length > 0;

    let cleanMsg = String(body.message ?? '').trim().slice(0, MAX_MSG_CHARS);
    if (!cleanMsg && attachments.length > 0) {
      cleanMsg = imageAtts.length > 0
        ? 'ช่วยตรวจสอบและอธิบายรูปภาพที่แนบมานี้ให้หน่อยค่ะ'
        : 'ช่วยตรวจสอบและสรุปข้อมูลจากไฟล์ที่แนบมานี้ให้หน่อยค่ะ';
    }
    if (!cleanMsg) return res.status(400).json({ ok: false, code: 'empty', error: 'กรุณาส่งข้อความหรือแนบไฟล์' });

    const model = sanitizeModel(body.model);
    const smartMode = body.smartMode === 'fast' ? 'fast' : 'smart';
    const saveToCloud = body.saveToCloud !== false;
    const testOnly = body.testOnly === true;
    const deviceCtx = body.deviceCtx && typeof body.deviceCtx === 'object' ? body.deviceCtx : null;

    const providerChain = resolveProviderChain(body.apiKey, model, testOnly, hasMedia);
    if (providerChain.length === 0) {
      return res.status(400).json({ ok: false, code: 'no_key', error: 'ไม่พบ API Key บน Vercel หรือในหน้าตั้งค่า' });
    }

    // ผสานข้อความจากไฟล์แนบ (TXT, Code, CSV, JSON, LOG) เข้ากับคำถามปัจจุบันอย่างปลอดภัย
    let effectiveUserMsg = cleanMsg;
    if (textAtts.length > 0) {
      const blocks = textAtts.map(a => `[ไฟล์แนบ: ${a.name}]\n${a.textContent}\n[/ไฟล์แนบ]`).join('\n\n');
      effectiveUserMsg = `${cleanMsg}\n\n${blocks}`;
    }

    const sysPrompt = buildSystemPrompt(body.userName, body.memoryNotes, smartMode, deviceCtx);
    const maxHistChars = textAtts.length > 0 ? Math.max(MAX_HISTORY_CHARS, effectiveUserMsg.length + 1800) : MAX_HISTORY_CHARS;
    const history = normalizeHistory(body.history, effectiveUserMsg, maxHistChars);
    const longOutput = needsLongOutput(cleanMsg, attachments.length > 0);
    const deadline = startedAt + TOTAL_BUDGET_MS;

    let winning = null;
    let bestErr = null;

    outer:
    for (let pIdx = 0; pIdx < providerChain.length; pIdx++) {
      const entry = providerChain[pIdx];
      // PDF ไบนารีรองรับโดย Gemini โดยตรง ข้ามเจ้าอื่นถ้ามีแค่ PDF และไม่มีข้อความอื่น
      if (pdfAtts.length > 0 && entry.provider !== 'gemini') {
        bestErr = chooseBetterError(bestErr, {
          ok: false, status: 400, provider: entry.provider, model,
          error: 'การอ่านไฟล์ PDF โดยตรงต้องใช้ Gemini API Key (แนะนำใส่ GEMINI_API_KEY บน Vercel)'
        });
        continue;
      }

      const hasMoreProviders = pIdx < providerChain.length - 1;
      const candidates = pickModels(entry.provider, model, smartMode, imageAtts.length > 0);

      for (const m of candidates) {
        const remaining = deadline - Date.now();
        if (remaining < MIN_CALL_TIME_MS) break outer;
        const cap = hasMoreProviders
          ? (hasMedia ? MEDIA_FAILOVER_TIMEOUT_MS : FAST_FAILOVER_TIMEOUT_MS)
          : (hasMedia ? LAST_MEDIA_TIMEOUT_MS : LAST_PROVIDER_TIMEOUT_MS);
        const timeoutMs = Math.min(cap, remaining - 400);

        let r = entry.provider === 'gemini'
          ? await callGemini(entry.apiKey, m, sysPrompt, history, mediaAtts, timeoutMs, smartMode, cleanMsg, longOutput)
          : await callCompat(entry.provider, entry.apiKey, m, buildCompatMessages(sysPrompt, history, imageAtts), timeoutMs, smartMode, longOutput);

        const isSizeLimit = r.status === 413 || /tokens|too large|context|length|tpm/i.test(String(r.error || ''));
        if (!r.ok && history.length > 2 && isSizeLimit) {
          const compactRem = deadline - Date.now();
          if (compactRem >= MIN_CALL_TIME_MS) {
            const compactMsg = effectiveUserMsg.slice(0, 6000);
            const compactHist = normalizeHistory(history.slice(-2), compactMsg, 6400);
            const compactTimeout = Math.min(7_000, compactRem - 400);
            r = entry.provider === 'gemini'
              ? await callGemini(entry.apiKey, m, sysPrompt, compactHist, mediaAtts, compactTimeout, smartMode, cleanMsg, longOutput)
              : await callCompat(entry.provider, entry.apiKey, m, buildCompatMessages(sysPrompt, compactHist, imageAtts), compactTimeout, smartMode, longOutput);
          }
        }

        if (r.ok) {
          winning = { rawText: r.text, provider: entry.provider, model: m };
          break outer;
        }

        bestErr = chooseBetterError(bestErr, { ...r, provider: entry.provider, model: m });
        if (isAuthError(r.status, r.error)) break;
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

    const parsed = parseDirectives(winning.rawText);
    const finalText = parsed.text || (parsed.actions.length ? 'จัดการให้เรียบร้อยแล้วค่ะ' : 'ขอโทษค่ะ อลิสตอบไม่สำเร็จ ลองถามใหม่อีกครั้งนะคะ');
    const speechText = parsed.speechText || finalText;

    let savedToCloud = false;
    const supabase = getSupabaseAdmin();
    if (!testOnly && saveToCloud && supabase && deviceId) {
      const userSavedMsg = attachments.length > 0
        ? `${cleanMsg} [แนบไฟล์: ${attachments.map(a => a.name).join(', ')}]`
        : cleanMsg;
      const t0 = new Date();
      const t1 = new Date(t0.getTime() + 1);
      const dbTask = Promise.resolve(
        supabase.from('alice_messages').insert([
          { device_id: deviceId, role: 'user', content: userSavedMsg.slice(0, MAX_MSG_CHARS), provider: winning.provider, model: winning.model, created_at: t0.toISOString() },
          { device_id: deviceId, role: 'assistant', content: finalText.slice(0, 8000), provider: winning.provider, model: winning.model, created_at: t1.toISOString() }
        ])
      ).then(({ error }) => !error).catch(() => false);

      if (scheduleBackground(dbTask)) {
        savedToCloud = true;
      } else {
        const timeoutTask = new Promise(resolve => setTimeout(() => resolve(false), 1000));
        savedToCloud = await Promise.race([dbTask, timeoutTask]);
      }
    }

    return res.status(200).json({
      ok: true,
      text: finalText,
      speechText,
      actions: parsed.actions,
      learnedMemories: parsed.memories,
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
