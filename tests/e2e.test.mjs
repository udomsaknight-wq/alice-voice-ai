import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';

// Mock Supabase client with controllable behavior for testing schema fallback & CRUD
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
                  async maybeSingle() {
                    return { data: dbSettings.get(id) || null, error: null };
                  }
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
          async insert(rows) {
            dbMessages.push(...rows);
            return { data: rows, error: null };
          },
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

// Isolate env vars for deterministic testing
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

test('E2E HTTP API: health, static files, Groq fallback, <think> strip, Gemini thinkingConfig retry, auth fast-fail, and legacy Supabase schema fallback', async () => {
  const { server, baseUrl } = await startTestServer();
  const realFetch = globalThis.fetch;
  const upstreamCalls = [];

  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith(baseUrl)) return realFetch(url, init);
    const body = init?.body ? JSON.parse(init.body) : {};
    upstreamCalls.push({ url: s, headers: init?.headers || {}, body });

    // Groq: simulate 503 on 120b, success with <think> on 20b
    if (s.includes('api.groq.com')) {
      if (init?.headers?.Authorization === 'Bearer gsk_invalid_key_0000') {
        return new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 });
      }
      if (body.model === 'openai/gpt-oss-120b') {
        return new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 503 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '<think>reasoning step</think>สวัสดีค่ะ\n--------------\nอลิสพร้อมช่วยแล้วค่ะ' } }]
      }), { status: 200 });
    }

    // Gemini: fail once with 400 if thinkingConfig present, succeed on auto-retry without it
    if (s.includes('generativelanguage.googleapis.com')) {
      if (body?.generationConfig?.thinkingConfig) {
        return new Response(JSON.stringify({ error: { message: 'Unknown name "thinkingConfig"' } }), { status: 400 });
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'ตอบจากเจมินี่ค่ะ' }] } }]
      }), { status: 200 });
    }

    // Open-Meteo weather mock
    if (s.includes('api.open-meteo.com')) {
      return new Response(JSON.stringify({
        current: { temperature_2m: 31.4, apparent_temperature: 34.2, relative_humidity_2m: 68, precipitation_probability: 55, weather_code: 2, wind_speed_10m: 12 },
        daily: { temperature_2m_max: [34], temperature_2m_min: [26], precipitation_probability_max: [60], weather_code: [2] }
      }), { status: 200 });
    }

    // OpenRouter fast-latency mock
    if (s.includes('openrouter.ai')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ตอบไวจาก OpenRouter ค่ะ' } }]
      }), { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  };

  try {
    // 1. Static HTML & icon
    const htmlRes = await realFetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('Alis — Voice AI v4.0.1'));

    const iconRes = await realFetch(`${baseUrl}/icon.png`);
    assert.equal(iconRes.status, 200);

    // 2. Health & Weather endpoints
    const health = await realFetch(`${baseUrl}/api/health`).then(r => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.version, '4.0.1');
    assert.equal(health.supabase, true);

    const weather = await realFetch(`${baseUrl}/api/weather?lat=13.7563&lon=100.5018&city=%E0%B8%81%E0%B8%A3%E0%B8%B8%E0%B8%87%E0%B9%80%E0%B8%97%E0%B8%9E`).then(r => r.json());
    assert.equal(weather.ok, true);
    assert.equal(weather.temp, 31);
    assert.ok(weather.summary.includes('พกร่ม'));

    // 3. Groq 120b -> 20b fallback + <think> stripping + long-term memory injection + DB save
    upstreamCalls.length = 0;
    const chat1 = await realFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'dev-e2e-1',
        message: 'สวัสดี',
        userName: 'คุณอุดมศักดิ์',
        memoryNotes: 'ชอบกาแฟดำไม่หวาน',
        apiKey: 'gsk_valid_key_1234567890'
      })
    }).then(r => r.json());

    assert.equal(chat1.ok, true);
    assert.equal(chat1.model, 'openai/gpt-oss-20b');
    assert.ok(!chat1.text.includes('---'), 'dashed separator line must be stripped');
    assert.ok(chat1.text.includes('สวัสดีค่ะ'));
    assert.ok(chat1.text.includes('อลิสพร้อมช่วยแล้วค่ะ'));
    assert.equal(chat1.savedToCloud, true);
    assert.equal(upstreamCalls.length, 2); // tried 120b then 20b
    assert.ok(upstreamCalls[0].body.messages[0].content.includes('ชอบกาแฟดำไม่หวาน'));

    // 3b. Deprecated llama-3.3-70b-versatile auto-migrated & multi-provider failover Groq -> Gemini
    const prevGem = process.env.GEMINI_API_KEY;
    try {
      process.env.GEMINI_API_KEY = 'AIzaSyBackupGeminiKey12345';
      const oldFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('api.groq.com')) {
          return new Response(JSON.stringify({ error: { message: 'Rate limit reached (TPM)' } }), { status: 429 });
        }
        return oldFetch(url, init);
      };
      const failoverRes = await realFetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'dev-e2e-1',
          message: 'ต่อเลยครับ',
          model: 'llama-3.3-70b-versatile',
          apiKey: 'gsk_valid_key_1234567890'
        })
      }).then(r => r.json());
      globalThis.fetch = oldFetch;
      assert.equal(failoverRes.ok, true);
      assert.equal(failoverRes.provider, 'gemini');
      assert.equal(failoverRes.text, 'ตอบจากเจมินี่ค่ะ');
    } finally {
      if (prevGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGem;
    }

    // 4. Auth 401 fast-fail (must NOT waste retries on other models!)
    upstreamCalls.length = 0;
    const chatAuthFail = await realFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-e2e-1', message: 'hi', apiKey: 'gsk_invalid_key_0000' })
    });
    assert.equal(chatAuthFail.status, 502);
    const authJson = await chatAuthFail.json();
    assert.equal(authJson.code, 'provider_auth');
    assert.equal(upstreamCalls.length, 1);

    // 5. Gemini thinkingConfig 400 automatic retry
    upstreamCalls.length = 0;
    const chatGem = await realFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-e2e-1', message: 'ทดสอบ', apiKey: 'AIzaSyValidKey1234567890' })
    }).then(r => r.json());
    assert.equal(chatGem.ok, true);
    assert.equal(chatGem.text, 'ตอบจากเจมินี่ค่ะ');
    assert.equal(upstreamCalls.length, 2);
    assert.equal(upstreamCalls[0].headers['x-goog-api-key'], 'AIzaSyValidKey1234567890');

    // 6. History GET returns ordered messages & DELETE clears
    const hist = await realFetch(`${baseUrl}/api/history?deviceId=dev-e2e-1`).then(r => r.json());
    assert.equal(hist.ok, true);
    assert.equal(hist.messages.length, 6);
    assert.equal(hist.messages[0].role, 'user');
    assert.equal(hist.messages[1].role, 'assistant');

    const del = await realFetch(`${baseUrl}/api/history?deviceId=dev-e2e-1`, { method: 'DELETE' }).then(r => r.json());
    assert.equal(del.cleared, true);

    // 7. Settings POST with legacy Supabase schema (missing smart_mode column) automatically falls back!
    supabaseMockMode = 'legacy_schema';
    const setRes = await realFetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-e2e-1', userName: 'คุณอุดมศักดิ์', smartMode: 'smart', memoryNotes: 'note' })
    }).then(r => r.json());
    assert.equal(setRes.ok, true);
    assert.equal(setRes.settings.user_name, 'คุณอุดมศักดิ์');
    supabaseMockMode = 'ok';
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }
});

test('E2E Frontend Runtime: executes public/index.html JS against live API + mocked AndroidNative bridge', async () => {
  const { server, baseUrl } = await startTestServer();
  const realFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith(baseUrl)) return realFetch(url, init);
    if (s.includes('api.groq.com')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'สวัสดีค่ะคุณอุดมศักดิ์\n--------------\nวันนี้มีอะไรให้ช่วยคะ [[MEM:ชอบดื่มกาแฟดำ]]' } }]
      }), { status: 200 });
    }
    if (s.includes('api.open-meteo.com')) {
      return new Response(JSON.stringify({
        current: { temperature_2m: 32, apparent_temperature: 35, relative_humidity_2m: 65, precipitation_probability: 20, weather_code: 1, wind_speed_10m: 10 },
        daily: { temperature_2m_max: [34], temperature_2m_min: [26], precipitation_probability_max: [20], weather_code: [1] }
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  // Build minimal DOM & AndroidNative bridge harness
  const elements = new Map();
  function makeEl(id = '') {
    const classes = new Set();
    const attrs = {};
    return {
      id,
      value: '',
      textContent: '',
      type: 'text',
      hidden: false,
      disabled: false,
      options: [],
      scrollTop: 0,
      scrollHeight: 0,
      style: {},
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        toggle: (c, f) => { const on = f === undefined ? !classes.has(c) : !!f; if (on) classes.add(c); else classes.delete(c); },
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => attrs[k] ?? null,
      addEventListener: () => {},
      appendChild: (opt) => { if (opt && 'value' in opt) elements.get(id)?.options?.push(opt); },
      focus: () => {},
      blur: () => {},
      click: () => {},
      getBoundingClientRect: () => ({ width: 264, height: 264 }),
      getContext: () => ({
        setTransform: () => {}, clearRect: () => {}, beginPath: () => {}, arc: () => {},
        fill: () => {}, stroke: () => {}, moveTo: () => {}, lineTo: () => {}, closePath: () => {},
        createRadialGradient: () => ({ addColorStop: () => {} })
      })
    };
  }

  // Register all element IDs present in public/index.html
  for (const m of pubHtml.matchAll(/id="([^"]+)"/g)) {
    const el = makeEl(m[1]);
    if (m[1] === 'textBar' || m[1] === 'captionCard') el.hidden = true;
    elements.set(m[1], el);
  }
  const storage = new Map();
  const bridgeCalls = [];

  const AndroidNative = {
    saveNativeConfig(s) { bridgeCalls.push(['saveNativeConfig', s]); },
    getNativeConfig() { return ''; },
    getDefaultApiBase() { return baseUrl; },
    getAppVersion() { return '4.0.1'; },
    getTtsStatus() { return 'ready'; },
    getSavedApiKey() { return ''; },
    hasMicPermission() { return true; },
    getMediaVolume() { return 65; },
    setMediaVolume(p) { bridgeCalls.push(['setMediaVolume', p]); return p; },
    getDeviceStatus() { return JSON.stringify({ battery: 88, availRamMb: 2048, volume: 65, wakeWord: false }); },
    openApp(q) { bridgeCalls.push(['openApp', q]); return JSON.stringify({ ok: true, app: q }); },
    navigateMaps(dest, mode) { bridgeCalls.push(['navigateMaps', dest, mode]); return JSON.stringify({ ok: true, destination: dest, mode }); },
    callContact(q) { bridgeCalls.push(['callContact', q]); return JSON.stringify({ ok: true, name: q, number: '0812345678' }); },
    getDeviceLocation() { bridgeCalls.push(['getDeviceLocation']); return JSON.stringify({ ok: true, lat: 13.7563, lon: 100.5018, city: 'กรุงเทพ' }); },
    getCachedLocationSilent() { return JSON.stringify({ ok: true, lat: 13.7563, lon: 100.5018, city: 'กรุงเทพ' }); },
    setAlarm(h, m, l) { bridgeCalls.push(['setAlarm', h, m, l]); return JSON.stringify({ ok: true, hour: h, minute: m }); },
    toggleFlashlight(on) { bridgeCalls.push(['toggleFlashlight', on]); return JSON.stringify({ ok: true, on }); },
    openUrl(u) { bridgeCalls.push(['openUrl', u]); return JSON.stringify({ ok: true }); },
    setWakeWordEnabled(en) { bridgeCalls.push(['setWakeWordEnabled', en]); return en; },
    isWakeWordEnabled() { return false; },
    openBatterySettings() { return true; },
    requestAssistantPermissions() { bridgeCalls.push(['requestAssistantPermissions']); },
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
    fetch: (url, init) => {
      const target = String(url).startsWith('/') ? baseUrl + url : url;
      return globalThis.fetch(target, init);
    },
    crypto: globalThis.crypto,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms, 20)); timers.push(t); return t; },
    clearTimeout: (t) => clearTimeout(t),
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    localStorage: {
      getItem: (k) => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v))
    },
    navigator: { onLine: true },
    location: { protocol: 'https:', hostname: 'appassets.androidplatform.net' },
    document: {
      hidden: false,
      head: { appendChild: () => {} },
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

    // Wait for init() hydration
    await new Promise(r => setTimeout(r, 80));

    // 1. Check initial UI state: Smart 8/8, battery 88%, volume synced to 65% without overriding it!
    assert.equal(elements.get('stBrain').textContent, 'ฉลาด 8/8');
    assert.equal(elements.get('stBat').textContent, '88%');
    assert.equal(elements.get('volVal').textContent, '65');
    assert.equal(bridgeCalls.filter(c => c[0] === 'setMediaVolume').length, 0, 'Must NEVER override device volume on startup');

    // 2. First mic tap: mode=1 + greeting "มีอะไรให้ช่วยไหมคะ" + NEVER calls setMediaVolume
    ctx.toggleContinuousMic();
    const micCall = bridgeCalls.find(c => c[0] === 'startContinuousMicSession');
    const greetCall = bridgeCalls.find(c => c[0] === 'speak');
    assert.deepEqual(micCall, ['startContinuousMicSession', 1]);
    assert.equal(greetCall[1], 'มีอะไรให้ช่วยไหมคะ');
    assert.equal(bridgeCalls.filter(c => c[0] === 'setMediaVolume').length, 0, 'Greeting must follow device physical volume');

    // 3. Echo Guard test: speech arriving while speaking must be ignored
    ctx.onNativeSpeakingState(true);
    ctx.onNativeFinalSpeech('มีอะไรให้ช่วยไหมคะ');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(elements.get('stMem').textContent, '0/12');

    // 4. Finish speaking + set Groq key + speak a real question -> live HTTP /api/chat -> reply spoken & saved
    ctx.onNativeSpeakingState(false);
    // Bypass cooldown for fast unit test
    vm.runInContext('speakEndCooldownUntil = 0; pendingSpeakUntil = 0; lastSpeechEndedAt = 0; cfg.apiKey = "gsk_valid_key_1234567890";', ctx);
    ctx.onNativeFinalSpeech('สวัสดีอลิส');
    await new Promise(r => setTimeout(r, 120));

    assert.equal(elements.get('capUser').textContent, 'สวัสดีอลิส');
    assert.ok(!elements.get('capAi').textContent.includes('---'));
    assert.ok(elements.get('capAi').textContent.includes('สวัสดีค่ะคุณอุดมศักดิ์'));
    assert.ok(elements.get('capAi').textContent.includes('วันนี้มีอะไรให้ช่วยคะ'));
    assert.equal(elements.get('stMem').textContent, '1/12');
    const lastSpeak = bridgeCalls.filter(c => c[0] === 'speak').at(-1);
    assert.ok(!lastSpeak[1].includes('---'), 'spoken text must never contain dashed lines');
    assert.ok(lastSpeak[1].includes('วันนี้มีอะไรให้ช่วยคะ'));

    // 5. Auto-learned memory from [[MEM:...]] was saved silently!
    assert.ok(vm.runInContext('cfg.memoryNotes', ctx).includes('ชอบดื่มกาแฟดำ'));

    // 6. Instant device commands (0ms AI latency): Open App, Maps Navigation, Call Friend, GPS Weather
    vm.runInContext('speakEndCooldownUntil = 0; pendingSpeakUntil = 0; lastSpeechEndedAt = 0; isSpeakingNow = false;', ctx);
    ctx.onNativeFinalSpeech('เปิดเฟซบุ๊ก');
    await new Promise(r => setTimeout(r, 40));
    assert.ok(bridgeCalls.some(c => c[0] === 'openApp' && /เฟซบุ๊ก/.test(c[1])));

    vm.runInContext('isSpeakingNow = false; pendingSpeakUntil = 0;', ctx);
    ctx.onNativeFinalSpeech('นำทางไปสยามพารากอน');
    await new Promise(r => setTimeout(r, 40));
    assert.ok(bridgeCalls.some(c => c[0] === 'navigateMaps' && c[1] === 'สยามพารากอน' && c[2] === 'd'));

    vm.runInContext('isSpeakingNow = false; pendingSpeakUntil = 0;', ctx);
    ctx.onNativeFinalSpeech('โทรหาแม่');
    await new Promise(r => setTimeout(r, 40));
    assert.ok(bridgeCalls.some(c => c[0] === 'callContact' && c[1] === 'แม่'));

    vm.runInContext('isSpeakingNow = false; pendingSpeakUntil = 0;', ctx);
    ctx.onNativeFinalSpeech('วันนี้อากาศเป็นยังไงบ้าง');
    await new Promise(r => setTimeout(r, 120));
    assert.ok(bridgeCalls.some(c => c[0] === 'getDeviceLocation'));
    assert.ok(elements.get('capAi').textContent.includes('32 องศา'));

    // 7. Lock-screen wake word callback ("สวัสดี อลิส")
    ctx.onNativeWakeTriggered('เปิดไฟฉาย');
    await new Promise(r => setTimeout(r, 40));
    assert.ok(bridgeCalls.some(c => c[0] === 'toggleFlashlight' && c[1] === true));

    // 8. Saving settings must NOT override device physical volume!
    await ctx.saveSettings();
    assert.equal(bridgeCalls.filter(c => c[0] === 'setMediaVolume').length, 0, 'saveSettings must NOT override physical volume');

    // 9. Clear context resets memory to 0/12
    await ctx.clearContext(true);
    assert.equal(elements.get('stMem').textContent, '0/12');
    assert.equal(elements.get('captionCard').hidden, true);
  } finally {
    timers.forEach(t => clearTimeout(t));
    globalThis.fetch = realFetch;
    server.close();
  }
});
