'use strict';
/**
 * SmartEXAM AI proxy — all LLM calls live here, keys stay in environment variables.
 * Primary: Groq OpenAI-compatible /chat/completions (SCAN_GROQ_KEY, SCAN_GROQ_MODEL).
 * Fallback: NVIDIA NIM (FALLBACK_NIM_KEY, FALLBACK_NIM_BASE_URL, FALLBACK_NIM_MODEL).
 * AI test generation (task 'generate'): NVIDIA NIM with its own key (TESTGEN_NIM_KEY,
 * TESTGEN_NIM_BASE_URL, TESTGEN_NIM_MODEL), then the normal Groq -> NIM chain as fallback.
 * Includes: import job queue (concurrency configurable), Retry-After handling,
 * exponential backoff with jitter, x-ratelimit-* logging + proactive throttling,
 * clean client errors (no raw provider message / key leakage), providerUsed / fallbackTriggered metadata.
 */
const zlib = require('zlib');
const path = require('path');
const fs = require('fs');

/* ---------- tiny .env loader (no dependencies) ---------- */
function loadEnv(file) {
  try {
    const txt = fs.readFileSync(file || path.join(__dirname, '.env'), 'utf8');
    txt.split(/\r?\n/).forEach((line) => {
      const s = line.trim();
      if (!s || s.charAt(0) === '#') return;
      const i = s.indexOf('=');
      if (i < 1) return;
      const k = s.slice(0, i).trim();
      let v = s.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[k] == null || process.env[k] === '') process.env[k] = v;
    });
  } catch (_) { /* no .env file: use real environment */ }
}
loadEnv();

const CFG = {
  GROQ_BASE_URL: (process.env.SCAN_GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
  GROQ_MODEL: process.env.SCAN_GROQ_MODEL || 'qwen/qwen3.8-27b',
  GROQ_KEY: process.env.SCAN_GROQ_KEY || '',
  NIM_BASE_URL: (process.env.FALLBACK_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, ''),
  NIM_MODEL: process.env.FALLBACK_NIM_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  NIM_KEY: process.env.FALLBACK_NIM_KEY || '',
  TESTGEN_BASE_URL: (process.env.TESTGEN_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, ''),
  TESTGEN_MODEL: process.env.TESTGEN_NIM_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  TESTGEN_KEY: process.env.TESTGEN_NIM_KEY || '',
  CONCURRENCY: Math.max(1, Math.min(8, parseInt(process.env.AI_QUEUE_CONCURRENCY || '1', 10) || 1)),
  TIMEOUT_MS: Math.max(5000, parseInt(process.env.AI_REQUEST_TIMEOUT_MS || '120000', 10) || 120000),
  RETRY_AFTER_FALLBACK_MS: Math.max(1000, parseInt(process.env.AI_RETRY_AFTER_FALLBACK_MS || '10000', 10) || 10000)
};
function cfg() {
  // re-read env each time so tests / restarts with new env values work
  return {
    GROQ_BASE_URL: (process.env.SCAN_GROQ_BASE_URL || CFG.GROQ_BASE_URL).replace(/\/$/, ''),
    GROQ_MODEL: process.env.SCAN_GROQ_MODEL || CFG.GROQ_MODEL,
    GROQ_KEY: process.env.SCAN_GROQ_KEY || CFG.GROQ_KEY,
    NIM_BASE_URL: (process.env.FALLBACK_NIM_BASE_URL || CFG.NIM_BASE_URL).replace(/\/$/, ''),
    NIM_MODEL: process.env.FALLBACK_NIM_MODEL || CFG.NIM_MODEL,
    NIM_KEY: process.env.FALLBACK_NIM_KEY || CFG.NIM_KEY,
    TESTGEN_BASE_URL: (process.env.TESTGEN_NIM_BASE_URL || CFG.TESTGEN_BASE_URL).replace(/\/$/, ''),
    TESTGEN_MODEL: process.env.TESTGEN_NIM_MODEL || CFG.TESTGEN_MODEL,
    TESTGEN_KEY: process.env.TESTGEN_NIM_KEY || CFG.TESTGEN_KEY,
    CONCURRENCY: Math.max(1, Math.min(8, parseInt(process.env.AI_QUEUE_CONCURRENCY || String(CFG.CONCURRENCY), 10) || 1)),
    TIMEOUT_MS: CFG.TIMEOUT_MS,
    RETRY_AFTER_FALLBACK_MS: CFG.RETRY_AFTER_FALLBACK_MS
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt) => {
  const base = 800 * Math.pow(2, Math.max(0, attempt));
  return Math.min(12000, base + Math.floor(Math.random() * 400));
};

/* ---------- clean client-facing errors ---------- */
const CLIENT_MSG = {
  400: 'AI хүсэлт буруу байна. Хуудсыг дахин ачаалаад оролдоно уу.',
  429: 'AI үйлчилгээ түр хязгаарт хүрлээ. Хэсэг хүлээгээд дахин оролдоно уу.',
  502: 'AI үйлчилгээ хариу өгсөнгүй. Дахин оролдоно уу.',
  503: 'AI үйлчилгээ тохируулагдаагүй байна. Серверийн тохиргоог шалгана уу.',
  504: 'AI хариу өгөх хугацаа хэтэрлээ. Дахин оролдоно уу.'
};
class AiError extends Error {
  constructor(status, code, meta, customMessage) {
    super(customMessage || CLIENT_MSG[status] || 'AI алдаа гарлаа. Дахин оролдоно уу.');
    this.status = status || 502;
    this.code = code || 'AI_ERROR';
    this.meta = meta || {};
  }
}
const fail = (status, code, meta, msg) => { throw new AiError(status, code, meta, msg); };

/* ---------- import job queue (concurrency 1..N) ---------- */
const queue = [];
let active = 0;
function pump() {
  const c = cfg().CONCURRENCY;
  while (active < c && queue.length) {
    const job = queue.shift();
    active++;
    Promise.resolve().then(job.task).then(job.resolve, job.reject).finally(() => { active--; pump(); });
  }
}
function enqueue(task) {
  return new Promise((resolve, reject) => { queue.push({ task, resolve, reject }); pump(); });
}
function queueStats() { return { active, waiting: queue.length, concurrency: cfg().CONCURRENCY }; }

/* ---------- retry-after / rate-limit headers ---------- */
function parseRetryAfter(v) {
  if (v == null) return 0;
  const s = String(v).trim();
  if (!s) return 0;
  const n = parseFloat(s);
  if (isFinite(n) && n >= 0) return n * 1000;
  const d = Date.parse(s);
  if (isFinite(d)) return Math.max(0, d - Date.now());
  return 0;
}
function parseDurationToMs(v) { // Groq reset headers like "6.4s", "1m5s", "120ms"
  if (v == null) return 0;
  let t = String(v), ms = 0, x;
  if ((x = /(\d+)m(?!s)/.exec(t))) ms += +x[1] * 60000;
  if ((x = /(\d+(?:\.\d+)?)ms/.exec(t))) ms += parseFloat(x[1]);
  t = t.replace(/\d+(?:\.\d+)?ms/g, '');
  if ((x = /(\d+(?:\.\d+)?)s/.exec(t))) ms += parseFloat(x[1]) * 1000;
  return ms;
}
function logRateLimit(provider, res, log) {
  const h = res && res.headers;
  if (!h || !h.get) return;
  const num = (k) => { const v = h.get(k); return v == null || v === '' ? null : v; };
  const info = {
    remainingRequests: num('x-ratelimit-remaining-requests'),
    limitRequests: num('x-ratelimit-limit-requests'),
    remainingTokens: num('x-ratelimit-remaining-tokens'),
    limitTokens: num('x-ratelimit-limit-tokens'),
    resetRequests: num('x-ratelimit-reset-requests'),
    resetTokens: num('x-ratelimit-reset-tokens')
  };
  if (Object.values(info).every((v) => v == null)) return;
  log.log('[ai] ' + provider + ' rate-limit', JSON.stringify(info));
  if (provider === 'groq') {
    const remReq = info.remainingRequests != null ? parseFloat(info.remainingRequests) : null;
    const remTok = info.remainingTokens != null ? parseFloat(info.remainingTokens) : null;
    const limTok = info.limitTokens != null ? parseFloat(info.limitTokens) : null;
    const lowReq = remReq != null && remReq <= 1;
    const lowTok = remTok != null && (remTok <= 500 || (limTok && remTok < limTok * 0.1));
    if (lowReq || lowTok) {
      const wait = Math.min(20000, Math.max(1000, parseDurationToMs(info.resetRequests) || parseDurationToMs(info.resetTokens) || 3000));
      groqThrottleUntil = Math.max(groqThrottleUntil, Date.now() + wait);
      log.warn('[ai] groq quota low — proactive throttle ' + wait + 'ms');
    }
  }
}
let groqThrottleUntil = 0;

/* ---------- fetch with timeout ---------- */
async function postJson(url, headers, bodyObj, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(bodyObj), signal: ctrl.signal });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (_) { parsed = null; }
    return { res, text, parsed };
  } finally { clearTimeout(timer); }
}

function firstText(messages) {
  try {
    const m = (messages || [])[0];
    if (!m) return '';
    if (typeof m.content === 'string') return m.content.slice(0, 400);
    const t = (m.content || []).find((p) => p && p.type === 'text');
    return t ? String(t.text || '').slice(0, 400) : '';
  } catch (_) { return ''; }
}
function nimReasoningEffort(body) {
  if (['none', 'low', 'high'].includes(body.reasoningEffort)) return body.reasoningEffort;
  const task = String(body.task || '').toLowerCase();
  const head = firstText(body.messages).toLowerCase();
  if (task === 'verify' || /strict proofreader|verify every|answer key/.test(head)) return 'high';
  if (task === 'crop' || task === 'refine' || task === 'cleanup' || /rough crop|tightest bounding box/.test(head)) return 'low';
  return 'low';
}

/* ---------- Groq call ---------- */
async function callGroq(body, log, meta) {
  const c = cfg();
  if (!c.GROQ_KEY) { const e = new Error('no groq key'); e.fallback = true; e.code = 'NO_GROQ_KEY'; throw e; }
  let maxTokens = body.maxTokens || 6000;
  let instruct = !body.noInstruct;
  let reasoningRetried = false;
  let lastReason = '';
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (Date.now() < groqThrottleUntil) {
      const w = Math.min(20000, groqThrottleUntil - Date.now());
      log.log('[ai] groq proactive wait ' + Math.round(w) + 'ms');
      await sleep(w);
    }
    const payload = {
      model: c.GROQ_MODEL,
      temperature: body.temperature == null ? 0.1 : body.temperature,
      top_p: 0.9,
      max_completion_tokens: maxTokens,
      messages: body.messages
    };
    if (instruct) payload.reasoning_effort = 'none';
    if (body.useJsonMode) payload.response_format = { type: 'json_object' };

    let out;
    try {
      out = await postJson(c.GROQ_BASE_URL + '/chat/completions',
        { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.GROQ_KEY }, payload, c.TIMEOUT_MS);
    } catch (netErr) {
      lastReason = netErr && netErr.name === 'AbortError' ? 'timeout' : 'network';
      log.warn('[ai] groq ' + lastReason);
      if (attempt < maxAttempts - 1) { await sleep(backoff(attempt)); continue; }
      const e = new Error(lastReason); e.fallback = true; e.code = lastReason === 'timeout' ? 'GROQ_TIMEOUT' : 'GROQ_NETWORK'; throw e;
    }
    logRateLimit('groq', out.res, log);
    if (out.res.ok && out.parsed && out.parsed.choices) {
      meta.attempts.push({ provider: 'groq', ok: true });
      return out.parsed;
    }
    const errMsg = (out.parsed && out.parsed.error && out.parsed.error.message) || '';
    const status = out.res.status;
    log.warn('[ai] groq http ' + status + (errMsg ? ' ' + errMsg.slice(0, 160) : ''));
    if (out.res.ok && (!out.parsed || !out.parsed.choices)) {
      lastReason = 'bad_response';
      if (attempt < maxAttempts - 1) { await sleep(backoff(attempt)); continue; }
      const e = new Error('bad_response'); e.fallback = true; e.code = 'GROQ_BAD_RESPONSE'; throw e;
    }
    // reasoning_effort not supported -> retry once without it
    if (status === 400 && instruct && /reasoning/i.test(errMsg) && !reasoningRetried) {
      reasoningRetried = true; instruct = false; attempt--; continue;
    }
    if (status === 429 || status === 413) {
      // single request bigger than per-minute token limit -> shrink output budget once
      const lm = /Limit\s+(\d+)(?:,\s*Used\s+\d+)?,\s*Requested\s+(\d+)/i.exec(errMsg);
      if (lm) {
        const lim = +lm[1], req = +lm[2];
        if (req > lim) {
          const room = lim - (req - maxTokens) - 200;
          if (room >= 1200 && room < maxTokens) { maxTokens = room; attempt--; continue; }
          const e = new Error('too_large'); e.fallback = true; e.code = 'GROQ_TOO_LARGE'; throw e;
        }
      } else if (status === 413) {
        const e = new Error('too_large'); e.fallback = true; e.code = 'GROQ_TOO_LARGE'; throw e;
      }
      const retryAfter = parseRetryAfter(out.res.headers.get('retry-after'));
      const daily = /per day|\bTPD\b|\bRPD\b/i.test(errMsg);
      if (daily || retryAfter > c.RETRY_AFTER_FALLBACK_MS) {
        const e = new Error(daily ? 'daily_quota' : 'retry_after');
        e.fallback = true; e.code = daily ? 'GROQ_DAILY_QUOTA' : 'GROQ_RATE_LIMIT'; throw e;
      }
      if (attempt < maxAttempts - 1) {
        const wait = Math.max(500, retryAfter || backoff(attempt));
        log.warn('[ai] groq 429 backoff ' + Math.round(wait) + 'ms');
        await sleep(Math.min(wait, 12000));
        continue;
      }
      const e = new Error('rate_limited'); e.fallback = true; e.code = 'GROQ_RATE_LIMIT'; throw e;
    }
    if (status >= 500) {
      lastReason = 'server';
      if (attempt < maxAttempts - 1) { await sleep(backoff(attempt)); continue; }
      const e = new Error('server'); e.fallback = true; e.code = 'GROQ_SERVER'; throw e;
    }
    if (status === 401 || status === 403) {
      const e = new Error('auth'); e.fallback = true; e.code = 'GROQ_AUTH'; throw e;
    }
    // other 4xx: request itself is wrong — do not fall back silently
    fail(400, 'AI_BAD_REQUEST', meta);
  }
  const e = new Error(lastReason || 'failed'); e.fallback = true; e.code = 'GROQ_FAILED'; throw e;
}

/* ---------- NVIDIA NIM call (fallback, or the test-generation primary with its own key) ---------- */
async function callNim(body, log, meta, creds) {
  const c = cfg();
  const cr = creds || { KEY: c.NIM_KEY, BASE_URL: c.NIM_BASE_URL, MODEL: c.NIM_MODEL, logName: 'nim', codePrefix: 'NIM' };
  const P = cr.codePrefix || 'NIM';
  if (!cr.KEY) fail(503, P + '_NOT_CONFIGURED', meta);
  const effort = nimReasoningEffort(body);
  let useReasoning = true;
  let useJson = !!body.useJsonMode;
  let useTopP = true;
  let lastStatus = 0;
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const payload = {
      model: cr.MODEL,
      messages: body.messages,
      temperature: body.temperature == null ? 0.1 : body.temperature,
      max_tokens: body.maxTokens || 6000
    };
    if (useTopP) payload.top_p = 0.9;
    if (useReasoning) payload.reasoning_effort = effort;
    if (useJson) payload.response_format = { type: 'json_object' };
    let out;
    try {
      out = await postJson(cr.BASE_URL + '/chat/completions',
        { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cr.KEY }, payload, c.TIMEOUT_MS);
    } catch (netErr) {
      const why = netErr && netErr.name === 'AbortError' ? 'timeout' : 'network';
      log.warn('[ai] ' + (cr.logName || 'nim') + ' ' + why);
      if (attempt < maxAttempts - 1) { await sleep(backoff(attempt)); continue; }
      fail(why === 'timeout' ? 504 : 502, P + '_' + why.toUpperCase(), meta);
    }
    logRateLimit(cr.logName || 'nim', out.res, log);
    if (out.res.ok && out.parsed && (out.parsed.choices || out.parsed.output)) {
      meta.attempts.push({ provider: cr.logName || 'nim', ok: true });
      if (!out.parsed.choices && out.parsed.output) {
        out.parsed = { choices: [{ message: { role: 'assistant', content: JSON.stringify(out.parsed.output) }, finish_reason: 'stop' }] };
      }
      return out.parsed;
    }
    const errMsg = (out.parsed && out.parsed.error && (out.parsed.error.message || out.parsed.error)) || (out.text || '');
    const errStr = typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg);
    const status = out.res.status;
    lastStatus = status;
    log.warn('[ai] ' + (cr.logName || 'nim') + ' http ' + status + (errStr ? ' ' + errStr.slice(0, 160) : ''));
    if (out.res.ok) {
      if (attempt < maxAttempts - 1) { await sleep(backoff(attempt)); continue; }
      fail(502, P + '_BAD_RESPONSE', meta);
    }
    if (status === 400) {
      let changed = false;
      if (useReasoning && /reasoning/i.test(errStr)) { useReasoning = false; changed = true; }
      if (useTopP && /top_p/i.test(errStr)) { useTopP = false; changed = true; }
      if (useJson && /response_format|json_object|json mode/i.test(errStr)) { useJson = false; changed = true; }
      if (changed) { attempt--; continue; }
      // other 400: try once without optional params
      if (useReasoning || useJson || useTopP) { useReasoning = false; useJson = false; useTopP = false; attempt = -1; continue; }
      fail(400, P + '_BAD_REQUEST', meta);
    }
    if (status === 429) {
      const ra = parseRetryAfter(out.res.headers.get('retry-after'));
      if (attempt < maxAttempts - 1) {
        const wait = Math.min(12000, Math.max(500, ra || backoff(attempt)));
        log.warn('[ai] ' + (cr.logName || 'nim') + ' 429 backoff ' + Math.round(wait) + 'ms');
        await sleep(wait); continue;
      }
      fail(429, P + '_RATE_LIMIT', meta);
    }
    if (status >= 500) {
      if (attempt < maxAttempts - 1) { await sleep(backoff(attempt)); continue; }
      fail(502, P + '_SERVER', meta);
    }
    if (status === 401 || status === 403) fail(503, P + '_AUTH', meta);
    fail(400, P + '_BAD_REQUEST', meta);
  }
  fail(lastStatus === 429 ? 429 : 502, P + '_FAILED', meta);
}

/* ---------- public chat entry ---------- */
async function chat(body, opts) {
  const log = (opts && opts.logger) || console;
  const meta = { providerUsed: null, fallbackTriggered: false, attempts: [] };
  const started = Date.now();
  const run = async () => {
    const b = {
      messages: Array.isArray(body.messages) ? body.messages : [{ role: 'user', content: body.content || '' }],
      useJsonMode: !!body.useJsonMode,
      temperature: body.temperature,
      noInstruct: !!body.noInstruct,
      maxTokens: body.maxTokens,
      task: body.task || '',
      reasoningEffort: body.reasoningEffort
    };
    if (!b.messages.length) fail(400, 'EMPTY_REQUEST', meta);
    if (body.forceProvider === 'nim' || body.forceFallback) {
      meta.fallbackTriggered = true;
      try {
        const r = await callNim(b, log, meta);
        meta.providerUsed = 'nim';
        r._meta = Object.assign({}, meta, { elapsedMs: Date.now() - started });
        return r;
      } catch (e) {
        if (e instanceof AiError) { e.meta = Object.assign({}, meta); throw e; }
        throw new AiError(502, 'AI_FAILED', meta);
      }
    }
    // AI test generation: try the dedicated NIM key first (TESTGEN_NIM_KEY), then the normal chain
    if (String(b.task || '').toLowerCase() === 'generate') {
      const c = cfg();
      if (c.TESTGEN_KEY) {
        const tg = { KEY: c.TESTGEN_KEY, BASE_URL: c.TESTGEN_BASE_URL, MODEL: c.TESTGEN_MODEL, logName: 'nim-testgen', codePrefix: 'TESTGEN' };
        try {
          const r = await callNim(b, log, meta, tg);
          meta.providerUsed = 'nim-testgen';
          r._meta = Object.assign({}, meta, { elapsedMs: Date.now() - started });
          return r;
        } catch (e) {
          log.warn('[ai] testgen failed, fallback: ' + (e && (e.code || e.message)));
          meta.fallbackTriggered = true;
          meta.fallbackReason = (e && e.code) || 'testgen_failed';
        }
      }
    }
    // primary: Groq
    try {
      const r = await callGroq(b, log, meta);
      meta.providerUsed = 'groq';
      r._meta = Object.assign({}, meta, { elapsedMs: Date.now() - started });
      return r;
    } catch (e) {
      if (!e.fallback) {
        if (e instanceof AiError) { e.meta = Object.assign({}, meta); throw e; }
        throw new AiError(400, 'AI_BAD_REQUEST', meta);
      }
      // fallback to NVIDIA NIM on 429 / long retry-after / daily quota / 5xx / network / auth
      meta.fallbackTriggered = true;
      meta.fallbackReason = e.code || 'primary_failed';
      log.warn('[ai] fallback to NIM: ' + (e.code || e.message));
      try {
        const r = await callNim(b, log, meta);
        meta.providerUsed = 'nim';
        r._meta = Object.assign({}, meta, { elapsedMs: Date.now() - started });
        return r;
      } catch (e2) {
        if (e2 instanceof AiError) { e2.meta = Object.assign({}, meta); throw e2; }
        throw new AiError(502, 'AI_FAILED', meta);
      }
    }
  };
  return enqueue(run);
}

/* ---------- server-side digital text extraction (DOCX / selectable PDF) ---------- */
function unzip(buf) {
  const out = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lName = buf.readUInt16LE(localOff + 26);
    const lExtra = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lName + lExtra;
    const comp = buf.slice(start, start + compSize);
    try {
      out[name] = method === 0 ? comp : (method === 8 ? zlib.inflateRawSync(comp) : null);
    } catch (_) { /* skip broken entry */ }
  }
  return out;
}
function decodeXmlEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}
function extractDocx(buf) {
  const files = unzip(buf);
  const xml = files['word/document.xml'];
  if (!xml) return '';
  let s = xml.toString('utf8');
  s = s.replace(/<w:tab\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n').replace(/<\/w:p>/g, '\n');
  s = s.replace(/<[^>]+>/g, '');
  return decodeXmlEntities(s).replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function pdfStrings(s) {
  const out = [];
  // character-level PDF text operators: (str) Tj and [ ... ] TJ
  const re = /\((?:\\.|[^\\()])*\)\s*Tj|\[(?:[^\[\]\\]|\\.)*\]\s*TJ|T\*|TD|Td|ET/g;
  let m;
  const dec = (raw) => raw
    .replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[c]))
    .replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  while ((m = re.exec(s))) {
    const tok = m[0];
    if (tok === 'T*' || tok === 'TD' || tok === 'Td' || tok === 'ET') { out.push('\n'); continue; }
    if (/Tj$/.test(tok)) {
      const p = tok.match(/^\(((?:\\.|[^\\()])*)\)/);
      if (p) out.push(dec(p[1]));
    } else if (/TJ$/.test(tok)) {
      const parts = tok.match(/\(((?:\\.|[^\\()])*)\)/g) || [];
      parts.forEach((q) => out.push(dec(q.slice(1, -1))));
    }
  }
  return out.join('').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
}
function extractPdf(buf) {
  const chunks = [];
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(buf.toString('latin1')))) {
    // use latin1 index for byte slicing
    const start = m.index + m[0].length;
    const end = buf.indexOf(Buffer.from('endstream'), start, 'latin1');
    if (end < 0) break;
    let data = buf.slice(start, end);
    let inflated = null;
    try { inflated = zlib.inflateSync(data).toString('latin1'); }
    catch (_) { try { inflated = zlib.inflateRawSync(data).toString('latin1'); } catch (_) { inflated = null; } }
    if (!inflated) inflated = data.toString('latin1');
    if (/BT\b/.test(inflated) && /(Tj|TJ)\b/.test(inflated)) {
      const t = pdfStrings(inflated);
      if (t) chunks.push(t);
    }
  }
  return chunks.join('\n').trim();
}
function extractText(payload) {
  const name = String((payload && payload.name) || '').toLowerCase();
  let raw = String((payload && (payload.data || payload.dataUrl || payload.base64)) || '');
  const comma = raw.indexOf(',');
  if (comma >= 0 && /^data:/i.test(raw)) raw = raw.slice(comma + 1);
  if (!raw) return { ok: false, error: 'empty' };
  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch (_) { return { ok: false, error: 'bad_base64' }; }
  if (buf.length > 25e6) return { ok: false, error: 'too_large' };
  try {
    if (/\.docx$/.test(name) || (buf[0] === 0x50 && buf[1] === 0x4b)) {
      const text = extractDocx(buf);
      return { ok: !!text, type: 'docx', text };
    }
    if (/\.pdf$/.test(name) || buf.slice(0, 5).toString('latin1') === '%PDF-') {
      const text = extractPdf(buf);
      const meaningful = text.replace(/\s/g, '').length;
      // scanned PDF -> almost no selectable text; caller renders pages to images for vision
      return { ok: meaningful >= 20, type: 'pdf', text, selectable: meaningful >= 20 };
    }
  } catch (e) { return { ok: false, error: 'extract_failed' }; }
  return { ok: false, error: 'unsupported' };
}

function health() {
  const c = cfg();
  return {
    ok: true,
    primary: { provider: 'groq', configured: !!c.GROQ_KEY, model: c.GROQ_MODEL },
    fallback: { provider: 'nim', configured: !!c.NIM_KEY, model: c.NIM_MODEL, baseUrl: c.NIM_BASE_URL },
    testgen: { provider: 'nim', configured: !!c.TESTGEN_KEY, model: c.TESTGEN_MODEL, baseUrl: c.TESTGEN_BASE_URL },
    queue: queueStats()
  };
}

module.exports = { chat, extractText, health, queueStats, parseRetryAfter, loadEnv, cfg, AiError };
