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
  stripThinking, cleanVoiceArtifacts, cleanDisplayText, parseDirectives, sanitizeAttachments,
  buildSystemPrompt, normalizeHistory, default: chatHandler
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

test('resolveProviderChain prioritizes client key, matching family, and Gemini for multimodal files', () => {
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
    assert.equal(resolveProviderChain('', 'auto', false, true)[0].provider, 'gemini');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('pickModels respects smartMode, vision mode, strips deprecated models, and deduplicates', () => {
  assert.equal(sanitizeModel('llama-3.3-70b-versatile'), 'auto');
  assert.equal(sanitizeModel('llama-3.1-8b-instant'), 'auto');

  const groqSmart = pickModels('groq', 'llama-3.3-70b-versatile', 'smart');
  assert.equal(groqSmart[0], 'openai/gpt-oss-120b');
  assert.equal(new Set(groqSmart).size, groqSmart.length);
  assert.ok(groqSmart.includes('openai/gpt-oss-20b'));
  assert.ok(groqSmart.includes('qwen/qwen3.8-27b'));

  const groqVision = pickModels('groq', 'auto', 'smart', true);
  assert.equal(groqVision[0], 'meta-llama/llama-4-scout-17b-16e-instruct');

  const groqFast = pickModels('groq', 'auto', 'fast');
  assert.equal(groqFast[0], 'openai/gpt-oss-20b');

  const gem = pickModels('gemini', 'models/gemini-2.5-flash', 'smart');
  assert.equal(gem[0], 'gemini-2.5-flash');
});

test('cleanVoiceArtifacts & cleanDisplayText strip dashed lines while preserving code blocks for Export', () => {
  const input = 'ตัวอย่างโค้ดค่ะ\n--------------\n```python\nprint("hello")\n```\n|---|---|\nจบ====';
  const display = cleanDisplayText(input);
  assert.ok(display.includes('```python\nprint("hello")\n```'), 'Display text must keep fenced code blocks for copy/export');
  assert.ok(!display.includes('--------------'), 'Display text must remove dashed separator lines');

  const voice = cleanVoiceArtifacts(input);
  assert.ok(!voice.includes('```'), 'Voice text must not read raw code syntax');
  assert.ok(!voice.includes('--'), 'Voice text must not read dashes');
  assert.ok(voice.includes('โค้ดแสดงอยู่บนหน้าจอแล้วค่ะ'));
});

test('sanitizeAttachments validates image, pdf, and text files safely', () => {
  const validB64 = 'A'.repeat(64);
  const out = sanitizeAttachments([
    { kind: 'image', name: 'photo.jpg', mimeType: 'image/jpg', dataBase64: `data:image/jpeg;base64,${validB64}` },
    { kind: 'pdf', name: 'doc.pdf', mimeType: 'application/pdf', dataBase64: validB64 },
    { kind: 'text', name: 'app.js', mimeType: 'text/javascript', textContent: 'console.log(1);' },
    { kind: 'image', name: 'bad.exe', mimeType: 'application/x-msdownload', dataBase64: validB64 }
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].mimeType, 'image/jpeg');
  assert.equal(out[1].kind, 'pdf');
  assert.equal(out[2].textContent, 'console.log(1);');
});

test('stripThinking and parseDirectives handle [[ACTION:nearby|...]] and [[MEM:...]] cleanly', () => {
  assert.equal(stripThinking('<think>internal reasoning</think>\nสวัสดีค่ะ'), 'สวัสดีค่ะ');
  const raw = 'กำลังหาปั๊มน้ำมันใกล้คุณให้แล้วค่ะ [[ACTION:nearby|ปั๊มน้ำมัน|nav]] [[MEM:ขับรถเบนซิน]]';
  const parsed = parseDirectives(raw);
  assert.equal(parsed.text, 'กำลังหาปั๊มน้ำมันใกล้คุณให้แล้วค่ะ');
  assert.deepEqual(parsed.actions, [{ type: 'nearby', args: ['ปั๊มน้ำมัน', 'nav'] }]);
  assert.deepEqual(parsed.memories, ['ขับรถเบนซิน']);
  assert.equal(describeWmoThai(0), 'ท้องฟ้าแจ่มใส');
});

test('buildSystemPrompt injects memory, code formatting, and nearby Maps action', () => {
  const pSmart = buildSystemPrompt('คุณอุดมศักดิ์', 'ชอบกาแฟดำ', 'smart');
  assert.ok(pSmart.includes('คุณอุดมศักดิ์'));
  assert.ok(pSmart.includes('ชอบกาแฟดำ'));
  assert.ok(pSmart.includes('[[ACTION:nearby|'));
  assert.ok(pSmart.includes('Samsung S24 Ultra'));
});

test('normalizeHistory enforces alternating roles up to 24 messages', () => {
  const hist = [
    { role: 'assistant', content: 'orphan' },
    { role: 'user', content: 'คำถาม 1' },
    { role: 'assistant', content: 'คำตอบ 1' }
  ];
  const out = normalizeHistory(hist, 'ข้อความล่าสุด');
  assert.equal(out[0].role, 'user');
  assert.equal(out[out.length - 1].content, 'ข้อความล่าสุด');
});

test('orderMessages sorts chronologically with user before assistant on ties', () => {
  const rows = [
    { role: 'assistant', content: 'A1', created_at: '2026-12-30T10:00:00.000Z' },
    { role: 'user', content: 'U1', created_at: '2026-12-30T10:00:00.000Z' }
  ];
  assert.deepEqual(orderMessages(rows), [
    { role: 'user', content: 'U1' },
    { role: 'assistant', content: 'A1' }
  ]);
});

test('CORS, timing-safe token, and helpers work safely', () => {
  const prevOrigin = process.env.ALLOWED_ORIGIN;
  const prevToken = process.env.APP_SECRET_TOKEN;
  try {
    process.env.ALLOWED_ORIGIN = 'https://good.vercel.app';
    const r1 = createMockRes();
    setCorsHeaders({ headers: { origin: 'https://good.vercel.app' } }, r1);
    assert.equal(r1.result.headers['access-control-allow-origin'], 'https://good.vercel.app');
    const r2 = createMockRes();
    setCorsHeaders({ headers: { origin: 'https://evil.example' } }, r2);
    assert.equal(r2.result.headers['access-control-allow-origin'], undefined);
    // APK โหลด UI จาก Local Assets จึงต้องถูกอนุญาตเสมอแม้ ALLOWED_ORIGIN ไม่ได้ใส่ไว้
    const r3 = createMockRes();
    setCorsHeaders({ headers: { origin: 'https://appassets.androidplatform.net' } }, r3);
    assert.equal(r3.result.headers['access-control-allow-origin'], 'https://appassets.androidplatform.net');

    process.env.APP_SECRET_TOKEN = 'secret-500';
    assert.equal(checkAppToken({ headers: { 'x-alice-token': 'secret-500' } }), true);
    assert.equal(checkAppToken({ headers: { 'x-alice-token': 'wrong' } }), false);
    const rTok = createMockRes();
    assert.equal(verifyAppToken({ headers: { 'x-alice-token': 'wrong' } }, rTok), false);
    assert.equal(rTok.result.statusCode, 401);

    assert.equal(cleanDeviceId('  alis\u0000-01\n '), 'alis-01');
    assert.equal(clampNumber('99', 0.5, 2, 1), 2);
    assert.deepEqual(readJsonBody({ body: '{"a":1}' }), { a: 1 });
  } finally {
    if (prevOrigin === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = prevOrigin;
    if (prevToken === undefined) delete process.env.APP_SECRET_TOKEN;
    else process.env.APP_SECRET_TOKEN = prevToken;
  }
});

test('API handlers validate methods, version 5.0.0, and empty inputs', async () => {
  const rOpt = createMockRes();
  await chatHandler({ method: 'OPTIONS', headers: {} }, rOpt);
  assert.equal(rOpt.result.statusCode, 204);

  const rHealth = createMockRes();
  await healthHandler({ method: 'GET', headers: {} }, rHealth);
  assert.equal(rHealth.result.statusCode, 200);
  assert.equal(rHealth.result.body.version, '5.0.5');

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
    assert.equal(rSet.result.body.configured, false);
    const rHist = createMockRes();
    await historyHandler({ method: 'GET', headers: {}, query: { deviceId: 'test' } }, rHist);
    assert.equal(rHist.result.body.configured, false);
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('v5.0.0 Architecture Check: WakeWord 100% removed, S24 Ultra all-app access, nearby Maps, upload & export bridge verified', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const pubHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const andHtml = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'assets', 'index.html'), 'utf8');
  const kt = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'alice', 'voiceai', 'MainActivity.kt'), 'utf8');
  const devKt = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'alice', 'voiceai', 'DeviceController.kt'), 'utf8');
  const manifest = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');

  // 1. WakeWordService 100% removed!
  assert.equal(fs.existsSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'alice', 'voiceai', 'WakeWordService.kt')), false, 'WakeWordService.kt must be deleted');
  assert.ok(!manifest.includes('WakeWordService'), 'Manifest must not declare WakeWordService');
  assert.ok(!manifest.includes('FOREGROUND_SERVICE_MICROPHONE'), 'Manifest must not request unused FGS microphone permission');
  assert.ok(!kt.includes('WakeWordService'), 'MainActivity.kt must not reference WakeWordService');
  assert.ok(!pubHtml.includes('toggleWakeWord'), 'public/index.html must not contain wake word UI');

  // 2. Icons & Assets synchronized
  const pubIcon = fs.readFileSync(path.join(root, 'public', 'icon.png'));
  const andIcon = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'assets', 'icon.png'));
  assert.ok(pubIcon.equals(andIcon), 'public/icon.png and android assets/icon.png must be identical');
  assert.equal(pubIcon.subarray(0, 4).toString('hex'), '89504e47', 'icon.png must be valid PNG');
  assert.equal(pubHtml, andHtml, 'public/index.html and android assets/index.html must be identical');

  // 3. Inline JS syntax valid
  const match = pubHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline <script> not found');
  new vm.Script(match[1], { filename: 'public/index.html' });

  // 4. Bridge methods & S24 Ultra features
  const bridgeMethods = [
    'saveNativeConfig', 'getNativeConfig', 'getDefaultApiBase', 'getAppVersion',
    'getTtsStatus', 'getDeviceStatus', 'hasMicPermission', 'getMediaVolume', 'setMediaVolume',
    'listInstalledApps', 'openApp', 'searchNearbyMaps', 'navigateMaps', 'callContact',
    'getDeviceLocation', 'getCachedLocationSilent', 'setAlarm', 'toggleFlashlight', 'openUrl',
    'copyToClipboard', 'shareText', 'requestAssistantPermissions', 'setThinkingState',
    'startContinuousMicSession', 'stopContinuousMicSession', 'speak', 'stopSpeaking', 'cancelSpeakingSilently'
  ];
  for (const fn of bridgeMethods) {
    assert.ok(kt.includes(`fun ${fn}(`), `MainActivity.kt missing @JavascriptInterface fun ${fn}`);
  }

  // 5. Stability & S24 Ultra checks
  assert.ok(manifest.includes('QUERY_ALL_PACKAGES'), 'Manifest must declare QUERY_ALL_PACKAGES');
  assert.ok(manifest.includes('android:scheme="geo"'), 'Manifest must declare geo: scheme query for nearby Google Maps');
  assert.ok(devKt.includes('com.samsung.android.app.notes'), 'DeviceController.kt must include Samsung One UI aliases');
  assert.ok(devKt.includes('getInstalledApplications'), 'DeviceController.kt must scan all launchable installed apps');
  assert.ok(devKt.includes('fun searchNearbyMaps('), 'DeviceController.kt must support nearby Maps search');
  assert.ok(kt.includes('onRenderProcessGone'), 'MainActivity.kt must recover from WebView renderer crash');
  assert.ok(kt.includes('micReadyWatchdogRunnable'), 'MainActivity.kt must include mic hang watchdog');
  assert.ok(kt.includes('MUTE_SETTLE_BEFORE_START_MS'), 'MainActivity.kt must settle AudioFlinger mute before starting recognizer');
  assert.ok(kt.includes('UNMUTE_AFTER_CANCEL_MS'), 'MainActivity.kt must keep beep silenced across cancel/stop chime');
  assert.ok(kt.includes('canSafelyMuteNotificationStream'), 'MainActivity.kt must safely mute notification chime on Samsung One UI');
  assert.ok(!kt.includes('BEEP_MUTE_WINDOW_MS'), 'MainActivity.kt must NOT prematurely unmute mid-listening (causes repeated beeps)');
  assert.ok(kt.includes('override fun onStop()'), 'MainActivity.kt must unmute cleanly in onStop');
  assert.ok(!kt.includes('EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS'), 'Must NOT set EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS (forces 15s wait before responding!)');
  assert.ok(kt.includes('EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1500)'), 'Complete silence timeout must be 1500 Int for fast voice response');
  assert.ok(kt.includes('lastPartialSpeech'), 'MainActivity.kt must promote partial speech on timeout/empty final results');
  assert.ok(!kt.includes('READ_MEDIA_IMAGES'), 'MainActivity.kt must not request READ_MEDIA_IMAGES');
  assert.ok(kt.includes('THINKING_WATCHDOG_MS'), 'MainActivity.kt must auto-release a stuck thinking state');
  assert.ok(!manifest.includes('READ_MEDIA_IMAGES'), 'Manifest must not request broad media permission (document picker needs none)');
  assert.ok(kt.includes('isOpeningFileChooser'), 'MainActivity.kt must preserve mic across file chooser sheet');
  assert.ok(kt.includes('webView.loadUrl(LOCAL_ASSET_URL)'), 'MainActivity.kt must boot instantaneously from local assets');
  assert.ok(devKt.includes('appsCacheLock'), 'DeviceController.kt must synchronize app cache scans');
  assert.ok(pubHtml.includes('function readFileAsBase64('), 'public/index.html must include readFileAsBase64 for PDF uploads');
  assert.ok(pubHtml.includes('URL.createObjectURL'), 'public/index.html must use ObjectURL for low-RAM 200MP image compression');
  assert.ok(kt.includes('allowContentAccess = true'), 'MainActivity.kt must allow content:// URIs for file attachments');
  assert.ok(!kt.includes('didAutoRaiseVolume'), 'MainActivity.kt must NOT override physical volume');

  const jsCallbacks = [
    'onNativeBackPress', 'onNativeMicLevel', 'onNativePartialSpeech',
    'onNativeFinalSpeech', 'onNativeMicSessionEnded', 'onNativeSpeakingState',
    'onNativeTtsStatus', 'onNativePermissionResult'
  ];
  for (const cb of jsCallbacks) {
    assert.ok(pubHtml.includes(`window.${cb}`), `public/index.html missing window.${cb}`);
  }
});
