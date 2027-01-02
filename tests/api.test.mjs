import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@supabase/supabase-js') {
      try {
        return nextResolve(specifier, context);
      } catch {
        return { shortCircuit: true, url: 'data:text/javascript,export function createClient(){return {};}' };
      }
    }
    return nextResolve(specifier, context);
  }
});

const {
  setCorsHeaders, verifyAppToken, checkAppToken, readJsonBody, cleanDeviceId, clampNumber
} = await import('../api/_supabase.js');
const {
  detectProvider, modelFamily, sanitizeModel, resolveKeyAndProvider, resolveProviderChain, pickModels,
  stripThinking, cleanVoiceArtifacts, parseDirectives, buildSystemPrompt, normalizeHistory, default: chatHandler
} = await import('../api/chat.js');
const { describeWmoThai } = await import('../api/weather.js');
const { orderMessages, default: historyHandler } = await import('../api/history.js');
const { default: healthHandler } = await import('../api/health.js');
const { default: settingsHandler } = await import('../api/settings.js');

function createMockRes() {
  const headers = {};
  let statusCode = 200;
  let body = null;
  let ended = false;
  return {
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    status(c) { statusCode = c; return this; },
    json(data) { body = data; ended = true; return this; },
    end() { ended = true; return this; },
    get result() { return { statusCode, headers, body, ended }; }
  };
}

test('detectProvider and modelFamily classify keys and models correctly', () => {
  assert.equal(detectProvider('gsk_1234567890abcdef'), 'groq');
  assert.equal(detectProvider('sk-or-v1-1234567890'), 'openrouter');
  assert.equal(detectProvider('AIzaSyABCDEF1234567890'), 'gemini');
  assert.equal(detectProvider('short'), 'none');

  assert.equal(modelFamily('auto'), 'auto');
  assert.equal(modelFamily('gemini-flash-latest'), 'gemini');
  assert.equal(modelFamily('models/gemini-2.5-flash'), 'gemini');
  assert.equal(modelFamily('openrouter/free'), 'openrouter');
  assert.equal(modelFamily('meta-llama/llama-3:free'), 'openrouter');
  assert.equal(modelFamily('openai/gpt-oss-120b'), 'groq');
});

test('resolveKeyAndProvider prefers client key, then matching env key', () => {
  const saved = {
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY
  };
  try {
    process.env.GROQ_API_KEY = 'gsk_env_key_12345';
    process.env.GEMINI_API_KEY = 'AIzaEnvKey12345678';
    process.env.OPENROUTER_API_KEY = 'sk-or-env-12345678';

    assert.equal(resolveKeyAndProvider('AIzaClientKey12345', 'auto').provider, 'gemini');
    assert.equal(resolveKeyAndProvider('', 'gemini-flash-latest').provider, 'gemini');
    assert.equal(resolveKeyAndProvider('', 'openrouter/free').provider, 'openrouter');
    assert.equal(resolveKeyAndProvider('', 'auto').provider, 'groq');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('pickModels respects smartMode (8/8 vs fast), strips deprecated llama-3.3, and deduplicates fallback chain', () => {
  assert.equal(sanitizeModel('llama-3.3-70b-versatile'), 'auto');
  assert.equal(sanitizeModel('llama-3.1-8b-instant'), 'auto');

  const groqSmart = pickModels('groq', 'llama-3.3-70b-versatile', 'smart');
  assert.equal(groqSmart[0], 'openai/gpt-oss-120b');
  assert.equal(new Set(groqSmart).size, groqSmart.length);
  assert.ok(groqSmart.includes('openai/gpt-oss-20b'));
  assert.ok(groqSmart.includes('qwen/qwen3.8-27b'));
  assert.ok(!groqSmart.includes('llama-3.3-70b-versatile'));

  const groqFast = pickModels('groq', 'auto', 'fast');
  assert.equal(groqFast[0], 'openai/gpt-oss-20b');
  assert.ok(groqFast.includes('qwen/qwen3.8-27b'));

  const gem = pickModels('gemini', 'models/gemini-2.5-flash', 'smart');
  assert.equal(gem[0], 'gemini-2.5-flash');
  assert.ok(!gem[0].startsWith('models/'));
});

test('cleanVoiceArtifacts removes dashes/separators (----, ====, ────, |---|) without breaking normal words', () => {
  const input = 'ส่วนที่หนึ่ง\n--------------\n|---|---|\nเนื้อหา --- ถัดไป ──── ใช้ Wi-Fi 3.5 และจบ====';
  const out = cleanVoiceArtifacts(input);
  assert.ok(!out.includes('--'));
  assert.ok(!out.includes('==='));
  assert.ok(!out.includes('──'));
  assert.ok(!out.includes('|'));
  assert.ok(out.includes('Wi-Fi'));
  assert.ok(out.includes('3.5'));
  assert.ok(out.includes('ส่วนที่หนึ่ง'));
  assert.ok(out.includes('เนื้อหา'));
});

test('stripThinking removes <think> blocks cleanly', () => {
  assert.equal(stripThinking('<think>internal reasoning</think>\nสวัสดีค่ะ'), 'สวัสดีค่ะ');
  assert.equal(stripThinking('orphan reasoning</think>คำตอบจริง'), 'คำตอบจริง');
  assert.equal(stripThinking('ปกติเลยค่ะ'), 'ปกติเลยค่ะ');
});

test('parseDirectives extracts [[ACTION:...]] and [[MEM:...]] and cleans spoken text', () => {
  const raw = 'กำลังเปิดแผนที่ไปสยามให้แล้วค่ะ [[ACTION:navigate|สยามพารากอน|d]] [[MEM:ชอบไปสยามพารากอน]]';
  const parsed = parseDirectives(raw);
  assert.equal(parsed.text, 'กำลังเปิดแผนที่ไปสยามให้แล้วค่ะ');
  assert.deepEqual(parsed.actions, [{ type: 'navigate', args: ['สยามพารากอน', 'd'] }]);
  assert.deepEqual(parsed.memories, ['ชอบไปสยามพารากอน']);
  assert.equal(describeWmoThai(0), 'ท้องฟ้าแจ่มใส');
  assert.equal(describeWmoThai(63), 'มีฝนตกปานกลาง');
});

test('buildSystemPrompt injects long-term memory and mode instructions safely', () => {
  const pSmart = buildSystemPrompt('คุณอุดมศักดิ์\n"test"', 'ชอบกาแฟอเมริกาโน่ไม่หวาน', 'smart');
  assert.ok(pSmart.includes('คุณอุดมศักดิ์'));
  assert.ok(pSmart.includes('ชอบกาแฟอเมริกาโน่ไม่หวาน'));
  assert.ok(pSmart.includes('8/8'));

  const pFast = buildSystemPrompt('คุณอุดมศักดิ์', '', 'fast');
  assert.ok(pFast.includes('โหมดตอบไว'));
});

test('normalizeHistory enforces alternating roles, up to 24 messages (12 turns)', () => {
  const hist = [
    { role: 'assistant', content: 'orphan' },
    { role: 'user', content: 'คำถาม 1' },
    { role: 'user', content: 'คำถาม 1 เพิ่มเติม' },
    { role: 'assistant', content: 'คำตอบ 1' },
    { role: 'user', content: 'ข้อความเก่าที่ซ้ำ' }
  ];
  const out = normalizeHistory(hist, 'ข้อความล่าสุด');
  assert.equal(out[0].role, 'user');
  assert.equal(out[out.length - 1].role, 'user');
  assert.equal(out[out.length - 1].content, 'ข้อความล่าสุด');
  for (let i = 1; i < out.length; i++) {
    assert.notEqual(out[i].role, out[i - 1].role);
  }
});

test('orderMessages sorts chronologically and puts user before assistant on ties', () => {
  const rows = [
    { role: 'assistant', content: 'A1', created_at: '2026-12-30T10:00:00.000Z' },
    { role: 'user', content: 'U1', created_at: '2026-12-30T10:00:00.000Z' },
    { role: 'user', content: 'U2', created_at: '2026-12-30T10:01:00.000Z' }
  ];
  const ordered = orderMessages(rows);
  assert.deepEqual(ordered, [
    { role: 'user', content: 'U1' },
    { role: 'assistant', content: 'A1' },
    { role: 'user', content: 'U2' }
  ]);
});

test('setCorsHeaders blocks disallowed origin when ALLOWED_ORIGIN is configured', () => {
  const prev = process.env.ALLOWED_ORIGIN;
  try {
    process.env.ALLOWED_ORIGIN = 'https://good.vercel.app,https://appassets.androidplatform.net';

    const r1 = createMockRes();
    setCorsHeaders({ headers: { origin: 'https://good.vercel.app' } }, r1);
    assert.equal(r1.result.headers['access-control-allow-origin'], 'https://good.vercel.app');

    const r2 = createMockRes();
    setCorsHeaders({ headers: { origin: 'https://evil.example' } }, r2);
    assert.equal(r2.result.headers['access-control-allow-origin'], undefined);
  } finally {
    if (prev === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = prev;
  }
});

test('verifyAppToken enforces timing-safe token check when APP_SECRET_TOKEN is set', () => {
  const prev = process.env.APP_SECRET_TOKEN;
  try {
    process.env.APP_SECRET_TOKEN = 'super-secret-123';
    assert.equal(checkAppToken({ headers: { 'x-alice-token': 'super-secret-123' } }), true);
    assert.equal(checkAppToken({ headers: { 'x-alice-token': 'wrong' } }), false);

    const res = createMockRes();
    const ok = verifyAppToken({ headers: { 'x-alice-token': 'wrong' } }, res);
    assert.equal(ok, false);
    assert.equal(res.result.statusCode, 401);
  } finally {
    if (prev === undefined) delete process.env.APP_SECRET_TOKEN;
    else process.env.APP_SECRET_TOKEN = prev;
  }
});

test('helpers sanitize inputs safely', () => {
  assert.equal(cleanDeviceId('  alis\u0000-01\n '), 'alis-01');
  assert.equal(clampNumber('99', 0.5, 2, 1), 2);
  assert.equal(clampNumber('abc', 0.5, 2, 1), 1);
  assert.deepEqual(readJsonBody({ body: '{"a":1}' }), { a: 1 });
  assert.deepEqual(readJsonBody({ body: 'invalid' }), {});
});

test('API handlers validate methods, OPTIONS, and missing inputs', async () => {
  const rOpt = createMockRes();
  await chatHandler({ method: 'OPTIONS', headers: {} }, rOpt);
  assert.equal(rOpt.result.statusCode, 204);

  const rHealth = createMockRes();
  await healthHandler({ method: 'GET', headers: {} }, rHealth);
  assert.equal(rHealth.result.statusCode, 200);
  assert.equal(rHealth.result.body.ok, true);
  assert.equal(rHealth.result.body.version, '4.0.1');

  const rEmpty = createMockRes();
  await chatHandler({ method: 'POST', headers: {}, body: { message: '   ' } }, rEmpty);
  assert.equal(rEmpty.result.statusCode, 400);

  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const rSet = createMockRes();
    await settingsHandler({ method: 'GET', headers: {}, query: { deviceId: 'test' } }, rSet);
    assert.equal(rSet.result.statusCode, 200);
    assert.equal(rSet.result.body.configured, false);

    const rHist = createMockRes();
    await historyHandler({ method: 'GET', headers: {}, query: { deviceId: 'test' } }, rHist);
    assert.equal(rHist.result.statusCode, 200);
    assert.equal(rHist.result.body.configured, false);
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('public/index.html inline script parses cleanly, matches android asset, and matches Kotlin bridge & loudness fixes', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const pubHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const andHtml = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'assets', 'index.html'), 'utf8');
  const kt = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'alice', 'voiceai', 'MainActivity.kt'), 'utf8');

  const pubIcon = fs.readFileSync(path.join(root, 'public', 'icon.png'));
  const andIcon = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'assets', 'icon.png'));
  assert.ok(pubIcon.equals(andIcon), 'public/icon.png and android assets/icon.png must be identical');
  assert.equal(pubIcon.subarray(0, 4).toString('hex'), '89504e47', 'icon.png must be valid PNG');

  assert.equal(pubHtml, andHtml, 'public/index.html and android assets/index.html must be identical');

  const match = pubHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline <script> not found in public/index.html');
  new vm.Script(match[1], { filename: 'public/index.html' });

  // Verify every native bridge method exists in MainActivity.kt
  const bridgeMethods = [
    'saveNativeConfig', 'getNativeConfig', 'getDefaultApiBase', 'getAppVersion',
    'getTtsStatus', 'getDeviceStatus', 'hasMicPermission', 'getMediaVolume', 'setMediaVolume',
    'openApp', 'navigateMaps', 'callContact', 'getDeviceLocation', 'getCachedLocationSilent',
    'setAlarm', 'toggleFlashlight', 'openUrl', 'setWakeWordEnabled', 'isWakeWordEnabled',
    'openBatterySettings', 'requestAssistantPermissions',
    'startContinuousMicSession', 'stopContinuousMicSession', 'speak', 'stopSpeaking', 'cancelSpeakingSilently'
  ];
  for (const fn of bridgeMethods) {
    assert.ok(kt.includes(`fun ${fn}(`), `MainActivity.kt missing @JavascriptInterface fun ${fn}`);
  }

  // Verify loudness & routing fixes exist in MainActivity.kt
  assert.ok(kt.includes('AudioAttributes.USAGE_MEDIA'), 'MainActivity.kt must use USAGE_MEDIA for loud speaker routing');
  assert.ok(kt.includes('KEY_PARAM_VOLUME'), 'MainActivity.kt must set KEY_PARAM_VOLUME');
  assert.ok(kt.includes('KEY_PARAM_STREAM'), 'MainActivity.kt must set KEY_PARAM_STREAM');
  assert.ok(kt.includes('LoudnessEnhancer'), 'MainActivity.kt must include LoudnessEnhancer boost');
  assert.ok(kt.includes('volumeControlStream = AudioManager.STREAM_MUSIC'), 'MainActivity.kt must bind hardware volume rocker to STREAM_MUSIC');
  assert.ok(kt.includes('muteMicBeepStreams'), 'MainActivity.kt must suppress mic beep chimes during continuous listening');
  assert.ok(kt.includes('unmuteMicBeepStreams'), 'MainActivity.kt must always restore muted streams');
  assert.ok(kt.includes('dispatchKeyEvent'), 'MainActivity.kt must intercept physical volume buttons before WebView');
  assert.ok(kt.includes('pendingSpeakWhenReady'), 'MainActivity.kt must queue speak calls while TTS is initializing');
  assert.ok(!kt.includes('didAutoRaiseVolume'), 'MainActivity.kt must NOT override user physical volume level');
  assert.ok(kt.includes('onRenderProcessGone'), 'MainActivity.kt must recover cleanly from WebView renderer crash');
  assert.ok(kt.includes('micReadyWatchdogRunnable'), 'MainActivity.kt must include SpeechRecognizer hang watchdog');
  assert.ok(kt.includes('pageLoadWatchdogRunnable'), 'MainActivity.kt must include Vercel page load timeout fallback');
  assert.ok(kt.includes('getCachedLocationInstant'), 'MainActivity.kt must use non-blocking cached location lookup');
  assert.ok(kt.includes('isRequestingRuntimePermission'), 'MainActivity.kt must preserve continuous mic across permission dialogs');

  const wakeKt = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'alice', 'voiceai', 'WakeWordService.kt'), 'utf8');
  assert.ok(wakeKt.includes('ACTION_SCREEN_OFF'), 'WakeWordService.kt must listen only when screen off/locked');
  assert.ok(wakeKt.includes('ACTION_USER_PRESENT'), 'WakeWordService.kt must stop immediately on screen unlock');
  assert.ok(wakeKt.includes('isInPhoneCall'), 'WakeWordService.kt must avoid microphone conflict during phone calls');

  const devKt = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'alice', 'voiceai', 'DeviceController.kt'), 'utf8');
  assert.ok(devKt.includes('getCachedLocationInstant'), 'DeviceController.kt must provide instant non-blocking location cache');
  assert.ok(devKt.includes('fun shutdown('), 'DeviceController.kt must shut down background executor on destroy');

  // Verify every callback invoked by MainActivity.kt is defined on window in public/index.html
  const jsCallbacks = [
    'onNativeBackPress', 'onNativeMicLevel', 'onNativePartialSpeech',
    'onNativeFinalSpeech', 'onNativeMicSessionEnded', 'onNativeSpeakingState',
    'onNativeTtsStatus', 'onNativeWakeTriggered', 'onNativePermissionResult'
  ];
  for (const cb of jsCallbacks) {
    assert.ok(pubHtml.includes(`window.${cb}`), `public/index.html missing window.${cb}`);
  }
});
