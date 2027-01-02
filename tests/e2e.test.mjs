import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';

let supabaseMockMode = 'ok';
const dbMessages = [];
const dbSettings = new Map();

function makeSupabaseMock() {
  return {
    from(table) {
      if (table === 'alice_settings') {
        return {
          select() {
            return {
              eq(_col, id) {
                return {
                  async maybeSingle() { return { data: dbSettings.get(id) || null, error: null }; }
                };
              }
            };
          },
          upsert(payload) {
            return {
              select() {
                return {
                  async single() {
                    if (supabaseMockMode === 'legacy_schema' && 'smart_mode' in payload) {
                      return { data: null, error: { code: 'PGRST204', message: "Could not find the 'smart_mode' column" } };
                    }
                    const row = { ...payload, updated_at: new Date().toISOString() };
                    dbSettings.set(payload.device_id, row);
                    return { data: row, error: null };
                  }
                };
              }
            };
          }
        };
      }
      if (table === 'alice_messages') {
        return {
          select() {
            return {
              eq(_col, id) {
                return {
                  order() {
                    return {
                      async limit(n) {
                        const rows = dbMessages.filter(m => m.device_id === id).slice(-n).reverse();
                        return { data: rows, error: null };
                      }
                    };
                  }
                };
              }
            };
          },
          async insert(rows) { dbMessages.push(...rows); return { data: rows, error: null }; },
          delete() {
            return {
              async eq(_col, id) {
                for (let i = dbMessages.length - 1; i >= 0; i--) {
                  if (dbMessages[i].device_id === id) dbMessages.splice(i, 1);
                }
                return { error: null };
              }
            };
          }
        };
      }
      throw new Error('Unknown table ' + table);
    }
  };
}

globalThis.__ALIS_TEST_SUPABASE__ = makeSupabaseMock;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@supabase/supabase-js') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export function createClient(){return globalThis.__ALIS_TEST_SUPABASE__();}'
      };
    }
    return nextResolve(specifier, context);
  }
});

delete process.env.GROQ_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.OPENROUTER_API_KEY;
process.env.SUPABASE_URL = 'https://mock.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
process.env.RATE_LIMIT_PER_MIN = '0';

const { default: healthHandler } = await import('../api/health.js');
const { default: chatHandler } = await import('../api/chat.js');
const { default: weatherHandler } = await import('../api/weather.js');
const { default: settingsHandler } = await import('../api/settings.js');
const { default: historyHandler } = await import('../api/history.js');

const root = path.resolve(import.meta.dirname, '..');
const pubHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const iconPng = fs.readFileSync(path.join(root, 'public', 'icon.png'));

function enhanceRes(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
    return res;
  };
  return res;
}

function startTestServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      enhanceRes(res);
      const u = new URL(req.url, 'http://127.0.0.1');
      req.query = Object.fromEntries(u.searchParams.entries());

      if (req.method === 'POST') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks).toString('utf8');
        try { req.body = raw ? JSON.parse(raw) : {}; } catch { req.body = raw; }
      }

      if (u.pathname === '/api/health') return healthHandler(req, res);
      if (u.pathname === '/api/chat') return chatHandler(req, res);
      if (u.pathname === '/api/weather') return weatherHandler(req, res);
      if (u.pathname === '/api/settings') return settingsHandler(req, res);
      if (u.pathname === '/api/history') return historyHandler(req, res);
      if (u.pathname === '/icon.png') {
        res.setHeader('Content-Type', 'image/png');
        return res.end(iconPng);
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(pubHtml);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('E2E HTTP API: v5.0.0 fast failover, Gemini multimodal image/PDF, OpenRouter latency routing, code block export & legacy schema fallback', async () => {
  const { server, baseUrl } = await startTestServer();
  const realFetch = globalThis.fetch;
  const upstreamCalls = [];

  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith(baseUrl)) return realFetch(url, init);
    const body = init?.body ? JSON.parse(init.body) : {};
    upstreamCalls.push({ url: s, headers: init?.headers || {}, body });

    if (s.includes('api.groq.com')) {
      if (init?.headers?.Authorization === 'Bearer gsk_invalid_key_0000') {
        return new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 });
      }
      if (body.model === 'openai/gpt-oss-120b') {
        return new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 503 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '<think>step</think>นี่คือโค้ดค่ะ\n--------------\n```js\nconsole.log("Alis");\n```' } }]
      }), { status: 200 });
    }

    if (s.includes('generativelanguage.googleapis.com')) {
      if (body?.generationConfig?.thinkingConfig && body.contents?.[0]?.parts?.[0]?.text === 'ทดสอบ400') {
        return new Response(JSON.stringify({ error: { message: 'Unknown name "thinkingConfig"' } }), { status: 400 });
      }
      const hasInline = body.contents?.some(c => c.parts?.some(p => p.inline_data));
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: hasInline ? 'เห็นรูปภาพชัดเจนแล้วค่ะ เป็นใบเสร็จร้านกาแฟ' : 'ตอบไวจากเจมินี่ค่ะ' }] } }]
      }), { status: 200 });
    }

    if (s.includes('openrouter.ai')) {
      assert.equal(body.provider?.sort, 'latency');
      assert.equal(body.reasoning?.exclude, true);
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ตอบไวจาก OpenRouter ค่ะ' } }]
      }), { status: 200 });
    }

    if (s.includes('api.open-meteo.com')) {
      return new Response(JSON.stringify({
        current: { temperature_2m: 31.4, apparent_temperature: 34.2, relative_humidity_2m: 68, precipitation_probability: 55, weather_code: 2, wind_speed_10m: 12 },
        daily: { temperature_2m_max: [34], temperature_2m_min: [26], precipitation_probability_max: [60], weather_code: [2] }
      }), { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  };

  try {
    const htmlRes = await realFetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('Alis — Voice AI v5.0.1'));

    const health = await realFetch(`${baseUrl}/api/health`).then(r => r.json());
    assert.equal(health.version, '5.0.1');

    // 1. Groq 120b -> 20b fallback, code block preserved in text, replaced in speechText
    upstreamCalls.length = 0;
    const chat1 = await realFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-e2e-5',
        message: 'เขียนโค้ด JS ให้หน่อย',
        apiKey: 'gsk_valid_key_1234567890'
      })
    }).then(r => r.json());

    assert.equal(chat1.ok, true);
    assert.ok(chat1.text.includes('```js\nconsole.log("Alis");\n```'));
    assert.ok(!chat1.text.includes('--------------'));
    assert.ok(chat1.speechText.includes('โค้ดแสดงอยู่บนหน้าจอแล้วค่ะ'));
    assert.ok(!chat1.speechText.includes('```'));

    // 2. Multimodal image attachment routed to Gemini inline_data
    upstreamCalls.length = 0;
    const chatImg = await realFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-e2e-5',
        message: 'ช่วยดูรูปนี้ให้หน่อย',
        apiKey: 'AIzaSyValidKey1234567890',
        attachments: [{ kind: 'image', name: 'bill.jpg', mimeType: 'image/jpeg', dataBase64: 'A'.repeat(120) }]
      })
    }).then(r => r.json());

    assert.equal(chatImg.ok, true);
    assert.equal(chatImg.text, 'เห็นรูปภาพชัดเจนแล้วค่ะ เป็นใบเสร็จร้านกาแฟ');
    assert.equal(upstreamCalls[0].body.generationConfig.thinkingConfig.thinkingBudget, 0);

    // 3. OpenRouter latency routing verified
    upstreamCalls.length = 0;
    const chatOr = await realFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-e2e-5',
        message: 'สวัสดี',
        apiKey: 'sk-or-v1-validkey1234567890'
      })
    }).then(r => r.json());
    assert.equal(chatOr.ok, true);
    assert.equal(chatOr.provider, 'openrouter');

    // 4. Gemini thinkingConfig 400 retry
    upstreamCalls.length = 0;
    const chatGemRetry = await realFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-e2e-5', message: 'ทดสอบ400', apiKey: 'AIzaSyValidKey1234567890' })
    }).then(r => r.json());
    assert.equal(chatGemRetry.ok, true);
    assert.equal(upstreamCalls.length, 2);

    // 5. Legacy Supabase schema fallback
    supabaseMockMode = 'legacy_schema';
    const setRes = await realFetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-e2e-5', userName: 'คุณอุดมศักดิ์', smartMode: 'smart' })
    }).then(r => r.json());
    assert.equal(setRes.ok, true);
    supabaseMockMode = 'ok';
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }
});

test('E2E Frontend Runtime: executes v5.0.0 UI with nearby Maps search, S24 Ultra apps, attachments, and topic/code export', async () => {
  const { server, baseUrl } = await startTestServer();
  const realFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith(baseUrl)) return realFetch(url, init);
    if (s.includes('api.groq.com')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'นี่คือตัวอย่างโค้ด Python ค่ะ\n```python\nprint("Hello Alis")\n``` [[MEM:เขียนโปรแกรม Python]]' } }]
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const elements = new Map();
  function makeEl(id = '') {
    const classes = new Set();
    const attrs = {};
    const children = [];
    return {
      id, value: '', textContent: '', innerHTML: '', type: 'text', checked: false,
      hidden: false, disabled: false, options: [], scrollTop: 0, scrollHeight: 0, style: {},
      className: '',
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        toggle: (c, f) => { const on = f === undefined ? !classes.has(c) : !!f; if (on) classes.add(c); else classes.delete(c); },
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => attrs[k] ?? null,
      addEventListener: () => {},
      appendChild: (c) => { children.push(c); if (c && 'value' in c && id === 'cfgModel') elements.get(id)?.options?.push(c); return c; },
      children,
      focus: () => {}, blur: () => {}, click: () => {}, select: () => {},
      getBoundingClientRect: () => ({ width: 264, height: 264 }),
      getContext: () => ({
        setTransform: () => {}, clearRect: () => {}, beginPath: () => {}, arc: () => {},
        fill: () => {}, stroke: () => {}, moveTo: () => {}, lineTo: () => {}, closePath: () => {},
        createRadialGradient: () => ({ addColorStop: () => {} })
      })
    };
  }

  for (const m of pubHtml.matchAll(/id="([^"]+)"/g)) {
    const el = makeEl(m[1]);
    if (['textBar', 'captionCard', 'attachTray', 'capHead'].includes(m[1])) el.hidden = true;
    elements.set(m[1], el);
  }
  const storage = new Map();
  const bridgeCalls = [];

  const AndroidNative = {
    saveNativeConfig(s) { bridgeCalls.push(['saveNativeConfig', s]); },
    getNativeConfig() { return ''; },
    getDefaultApiBase() { return baseUrl; },
    getAppVersion() { return '5.0.1'; },
    getTtsStatus() { return 'ready'; },
    getSavedApiKey() { return ''; },
    hasMicPermission() { return true; },
    getMediaVolume() { return 70; },
    setMediaVolume(p) { bridgeCalls.push(['setMediaVolume', p]); return p; },
    getDeviceStatus() { return JSON.stringify({ battery: 92, availRamMb: 6144, volume: 70 }); },
    listInstalledApps() { return JSON.stringify({ ok: true, count: 148, apps: [] }); },
    openApp(q) { bridgeCalls.push(['openApp', q]); return JSON.stringify({ ok: true, app: q }); },
    searchNearbyMaps(q, autoNav) { bridgeCalls.push(['searchNearbyMaps', q, autoNav]); return JSON.stringify({ ok: true, query: q, mode: autoNav ? 'navigate' : 'nearby_map' }); },
    navigateMaps(dest, mode) { bridgeCalls.push(['navigateMaps', dest, mode]); return JSON.stringify({ ok: true, destination: dest, mode }); },
    callContact(q) { bridgeCalls.push(['callContact', q]); return JSON.stringify({ ok: true, name: q, number: '0812345678' }); },
    getDeviceLocation() { bridgeCalls.push(['getDeviceLocation']); return JSON.stringify({ ok: true, lat: 13.7563, lon: 100.5018, city: 'กรุงเทพ' }); },
    getCachedLocationSilent() { return JSON.stringify({ ok: true, lat: 13.7563, lon: 100.5018, city: 'กรุงเทพ' }); },
    setAlarm(h, m, l) { bridgeCalls.push(['setAlarm', h, m, l]); return JSON.stringify({ ok: true, hour: h, minute: m }); },
    toggleFlashlight(on) { bridgeCalls.push(['toggleFlashlight', on]); return JSON.stringify({ ok: true, on }); },
    openUrl(u) { bridgeCalls.push(['openUrl', u]); return JSON.stringify({ ok: true }); },
    copyToClipboard(text) { bridgeCalls.push(['copyToClipboard', text]); return true; },
    shareText(title, text) { bridgeCalls.push(['shareText', title, text]); return true; },
    requestAssistantPermissions() { bridgeCalls.push(['requestAssistantPermissions']); },
    setThinkingState(t) { bridgeCalls.push(['setThinkingState', t]); },
    startContinuousMicSession(mode) { bridgeCalls.push(['startContinuousMicSession', mode]); },
    stopContinuousMicSession() { bridgeCalls.push(['stopContinuousMicSession']); },
    speak(text, rate, pitch) { bridgeCalls.push(['speak', text, rate, pitch]); },
    stopSpeaking() { bridgeCalls.push(['stopSpeaking']); },
    cancelSpeakingSilently() { bridgeCalls.push(['cancelSpeakingSilently']); }
  };

  const timers = [];
  const ctx = vm.createContext({
    console, URL, URLSearchParams, Promise, Math, Date, Number, String, Boolean, Array, Object, JSON, RegExp, Set, Map, Intl,
    Uint8Array, AbortController, parseInt, parseFloat, encodeURIComponent,
    fetch: (url, init) => globalThis.fetch(String(url).startsWith('/') ? baseUrl + url : url, init),
    crypto: globalThis.crypto,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms, 20)); timers.push(t); return t; },
    clearTimeout: (t) => clearTimeout(t),
    setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    localStorage: {
      getItem: (k) => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    navigator: { onLine: true },
    location: { protocol: 'https:', hostname: 'appassets.androidplatform.net' },
    document: {
      hidden: false,
      head: { appendChild: () => {} },
      body: { appendChild: () => {}, removeChild: () => {} },
      getElementById: (id) => { if (!elements.has(id)) elements.set(id, makeEl(id)); return elements.get(id); },
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      addEventListener: () => {}
    },
    AndroidNative
  });
  ctx.window = ctx;
  ctx.window.addEventListener = () => {};

  try {
    const scriptMatch = pubHtml.match(/<script>([\s\S]*?)<\/script>/);
    vm.runInContext(scriptMatch[1], ctx, { filename: 'public/index.html' });
    await new Promise(r => setTimeout(r, 80));

    // 1. Initial telemetry & physical volume respect
    assert.equal(elements.get('stBat').textContent, '92%');
    assert.equal(elements.get('volVal').textContent, '70');
    assert.equal(bridgeCalls.filter(c => c[0] === 'setMediaVolume').length, 0);

    // 2. Nearby Maps commands: Restaurants, Hospital, Gas Station, and auto-navigate!
    vm.runInContext('cfg.apiKey = "gsk_valid_key_1234567890";', ctx);
    ctx.onNativeFinalSpeech('ร้านอาหารใกล้ฉัน');
    await new Promise(r => setTimeout(r, 35));
    assert.ok(bridgeCalls.some(c => c[0] === 'searchNearbyMaps' && c[1] === 'ร้านอาหาร' && c[2] === false));

    vm.runInContext('isSpeakingNow = false; pendingSpeakUntil = 0; speakEndCooldownUntil = 0;', ctx);
    ctx.onNativeFinalSpeech('โรงพยาบาลใกล้ฉัน');
    await new Promise(r => setTimeout(r, 35));
    assert.ok(bridgeCalls.some(c => c[0] === 'searchNearbyMaps' && c[1] === 'โรงพยาบาล' && c[2] === false));

    vm.runInContext('isSpeakingNow = false; pendingSpeakUntil = 0; speakEndCooldownUntil = 0;', ctx);
    ctx.onNativeFinalSpeech('พาไปปั๊มน้ำมันใกล้ฉัน');
    await new Promise(r => setTimeout(r, 35));
    assert.ok(bridgeCalls.some(c => c[0] === 'searchNearbyMaps' && c[1] === 'ปั๊มน้ำมัน' && c[2] === true));

    // 3. Samsung S24 Ultra native app open
    vm.runInContext('isSpeakingNow = false; pendingSpeakUntil = 0; speakEndCooldownUntil = 0;', ctx);
    ctx.onNativeFinalSpeech('เปิดโน้ต');
    await new Promise(r => setTimeout(r, 35));
    assert.ok(bridgeCalls.some(c => c[0] === 'openApp' && c[1] === 'โน้ต'));

    // 4. Ask for code with attached text file -> code block preserved in topic & Exportable!
    vm.runInContext(`
      isSpeakingNow = false; pendingSpeakUntil = 0; speakEndCooldownUntil = 0;
      pendingAttachments = [{ id: 'f1', kind: 'text', name: 'script.py', mimeType: 'text/plain', textContent: 'x = 1', size: 5 }];
    `, ctx);
    ctx.onNativeFinalSpeech('ช่วยตรวจโค้ดในไฟล์นี้หน่อย');
    await new Promise(r => setTimeout(r, 120));

    assert.ok(elements.get('capAi').textContent.includes('```python'));
    assert.equal(vm.runInContext('pendingAttachments.length', ctx), 0, 'Attachments must clear after send');

    // 5. Export ONLY selected topic (latest topic with Python code) via Copy & Share!
    await ctx.exportSelectedTopics('copy');
    const copied = bridgeCalls.find(c => c[0] === 'copyToClipboard');
    assert.ok(copied, 'Must copy selected topic via AndroidNative.copyToClipboard');
    assert.ok(copied[1].includes('print("Hello Alis")'), 'Exported topic must preserve full code block');
    assert.ok(!copied[1].includes('ร้านอาหารใกล้ฉัน'), 'Export must include ONLY selected topic, not unselected ones');

    await ctx.exportSelectedTopics('share');
    const shared = bridgeCalls.find(c => c[0] === 'shareText');
    assert.ok(shared && shared[2].includes('print("Hello Alis")'));
  } finally {
    timers.forEach(t => clearTimeout(t));
    globalThis.fetch = realFetch;
    server.close();
  }
});
