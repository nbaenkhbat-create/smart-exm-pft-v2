// Smoke test for the SmartEXAM AI proxy (Groq primary + NVIDIA NIM fallback).
// Usage: node scripts/smoke-ai.mjs
//   Uses .env / environment variables. Tests the proxy module directly, then the
//   HTTP endpoint if a local server is running on SE_BASE_URL (default http://127.0.0.1:1771).
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const aiProxy = require(path.join(root, 'ai-proxy.js'));

function mask(v) { return v ? v.slice(0, 6) + '…' + v.slice(-4) : '(empty)'; }
const c = aiProxy.cfg();
console.log('Config:', JSON.stringify({
  groq: { key: mask(c.GROQ_KEY), model: c.GROQ_MODEL, base: c.GROQ_BASE_URL },
  nim: { key: mask(c.NIM_KEY), model: c.NIM_MODEL, base: c.NIM_BASE_URL },
  concurrency: c.CONCURRENCY
}, null, 2));
console.log('Health:', JSON.stringify(aiProxy.health()));

let failures = 0;
const prompt = 'Reply with ONLY this JSON: {"ok":true}';

async function testPrimary() {
  try {
    const r = await aiProxy.chat({
      messages: [{ role: 'user', content: prompt }],
      useJsonMode: true, temperature: 0, maxTokens: 64, task: 'smoke'
    });
    console.log('PRIMARY  providerUsed=' + r._meta.providerUsed + ' fallbackTriggered=' + r._meta.fallbackTriggered);
    console.log('  reply:', JSON.stringify((r.choices?.[0]?.message?.content || '').slice(0, 120)));
    if (r._meta.providerUsed !== 'groq') throw new Error('expected groq');
  } catch (e) {
    failures++;
    console.log('PRIMARY FAILED:', e.status || '', e.code || '', e.message);
  }
}
async function testFallback() {
  try {
    const r = await aiProxy.chat({
      messages: [{ role: 'user', content: prompt }],
      useJsonMode: true, temperature: 0, maxTokens: 200,
      task: 'verify', forceFallback: true
    });
    console.log('FALLBACK providerUsed=' + r._meta.providerUsed + ' fallbackTriggered=' + r._meta.fallbackTriggered);
    console.log('  reply:', JSON.stringify((r.choices?.[0]?.message?.content || '').slice(0, 160)));
    if (r._meta.providerUsed !== 'nim' || !r._meta.fallbackTriggered) throw new Error('expected nim fallback');
  } catch (e) {
    failures++;
    console.log('FALLBACK FAILED:', e.status || '', e.code || '', e.message);
  }
}
async function testHttp() {
  const base = (process.env.SE_BASE_URL || 'http://127.0.0.1:1771').replace(/\/$/, '');
  try {
    const h = await fetch(base + '/api/ai/health');
    if (!h.ok) throw new Error('health HTTP ' + h.status);
    console.log('HTTP /api/ai/health:', JSON.stringify(await h.json()));
    const r = await fetch(base + '/api/ai/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: prompt }], useJsonMode: true, temperature: 0, maxTokens: 64, task: 'smoke' })
    });
    const j = await r.json();
    if (!r.ok) throw new Error('chat HTTP ' + r.status + ' ' + JSON.stringify(j).slice(0, 200));
    console.log('HTTP /api/ai/chat: providerUsed=' + (j._meta && j._meta.providerUsed) + ' fallbackTriggered=' + (j._meta && j._meta.fallbackTriggered));
  } catch (e) {
    console.log('HTTP test skipped/failed:', e.message);
  }
}
function testNoFrontendKeys() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const hit = /(gsk_[A-Za-z0-9]{20,}|nvapi-[A-Za-z0-9_-]{20,})/.exec(html);
  if (hit) { failures++; console.log('FRONTEND KEY LEAK:', hit[0].slice(0, 10) + '…'); }
  else console.log('Frontend key check: OK (no gsk_/nvapi- keys in index.html)');
}

await testNoFrontendKeys();
await testPrimary();
await testFallback();
await testHttp();
console.log(failures ? ('FAILED checks: ' + failures) : 'ALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
