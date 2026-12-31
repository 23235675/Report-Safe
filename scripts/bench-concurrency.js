'use strict';

/**
 * Reproducible local HTTP concurrency & rate-limit isolation benchmark (Table 5.8).
 *
 * Strictly targets local development/isolated test servers unless BENCH_ALLOW_REMOTE=true.
 * Supports `--dry-run` / `--help` to validate configuration without hitting a live server.
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const crypto = require('crypto');

const API_BASE = process.env.BENCH_API_URL || 'http://127.0.0.1:3001/api';
const GOV_TOKEN = process.env.GOV_TOKEN || '12345678';
const DRY_RUN = process.argv.includes('--dry-run');
const HELP = process.argv.includes('--help') || process.argv.includes('-h');

function assertLocalTarget(rawUrl) {
  const parsed = new URL(rawUrl);
  const localHosts = new Set(['127.0.0.1', 'localhost', '::1']);
  if (!localHosts.has(parsed.hostname) && process.env.BENCH_ALLOW_REMOTE !== 'true') {
    throw new Error(`Refusing remote target "${parsed.hostname}" without BENCH_ALLOW_REMOTE=true`);
  }
  return parsed;
}

function requestOnce(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  const parsed = new URL(urlStr);
  const transport = parsed.protocol === 'https:' ? https : http;
  const start = performance.now();
  return new Promise((resolve) => {
    const req = transport.request(
      parsed,
      { method, headers },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, ms: performance.now() - start, err: null });
        });
      }
    );
    req.on('error', (err) => {
      resolve({ status: 0, ms: performance.now() - start, err: err.message });
    });
    if (body) req.write(body);
    req.end();
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function runStage({ name, url, method = 'GET', concurrency = 20, total = 100, headers = {}, makeBody = null }) {
  const results = [];
  let cursor = 0;
  const wallStart = performance.now();

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= total) return;
      const body = makeBody ? makeBody(idx) : null;
      const reqHeaders = { ...headers };
      if (body && !reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      if (body) {
        reqHeaders['Content-Length'] = String(Buffer.byteLength(body));
      }
      results.push(await requestOnce(url, { method, headers: reqHeaders, body }));
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const wallSec = Math.max((performance.now() - wallStart) / 1000, 0.001);
  const ok2xx = results.filter((r) => r.status >= 200 && r.status < 300).length;
  const limited429 = results.filter((r) => r.status === 429).length;
  const errors = results.filter((r) => r.status === 0 || (r.status >= 500)).length;
  const latencies = results.map((r) => r.ms).sort((a, b) => a - b);

  return {
    Endpoint: name,
    Concurrency: concurrency,
    Requests: total,
    OK_2xx: ok2xx,
    Ltd_429: limited429,
    Errors: errors,
    Throughput_rps: Number((total / wallSec).toFixed(1)),
    p50_ms: Number(percentile(latencies, 50).toFixed(1)),
    p95_ms: Number(percentile(latencies, 95).toFixed(1)),
    Max_ms: Number((latencies[latencies.length - 1] || 0).toFixed(1)),
  };
}

async function registerBenchmarkUser() {
  const suffix = String(Math.floor(10000000 + Math.random() * 89999999));
  const payload = JSON.stringify({
    phone: `+852${suffix}`,
    name: 'Bench Citizen',
    gender: 'other',
    personal_id: `B${suffix.slice(0, 6)}1`,
    privacy_consent: true,
  });
  const parsed = new URL(`${API_BASE}/users/register`);
  const transport = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      parsed,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          try {
            const json = JSON.parse(raw || '{}');
            if (res.statusCode >= 200 && res.statusCode < 300 && json.access_token) {
              resolve(json.access_token);
            } else {
              reject(new Error(`Register failed (${res.statusCode}): ${raw}`));
            }
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function main() {
  assertLocalTarget(API_BASE);
  const stages = [
    { name: 'GET /api/zones/heatmap', url: `${API_BASE}/zones/heatmap`, concurrency: 20, total: 100 },
    { name: 'GET /api/reports/stats', url: `${API_BASE}/reports/stats`, concurrency: 20, total: 100 },
    { name: 'GET /api/reports/search?q=Chan', url: `${API_BASE}/reports/search?q=Chan`, concurrency: 20, total: 100 },
    {
      name: 'GET /api/reports/rescue (post-cap)',
      url: `${API_BASE}/reports/rescue`,
      concurrency: 20,
      total: 100,
      headers: { Authorization: `Bearer ${GOV_TOKEN}` },
    },
  ];

  if (HELP || DRY_RUN) {
    console.log('Report Safe Concurrency Benchmark Plan (Table 5.8)');
    console.log(`Target API: ${API_BASE}`);
    console.table([
      ...stages.map((s) => ({ Stage: s.name, Concurrency: s.concurrency, Requests: s.total })),
      { Stage: 'POST /api/reports (isolated write)', Concurrency: 10, Requests: 50 },
    ]);
    return;
  }

  const userToken = process.env.BENCH_USER_TOKEN || (await registerBenchmarkUser());
  const rows = [];
  for (const s of stages) {
    rows.push(await runStage(s));
  }
  rows.push(
    await runStage({
      name: 'POST /api/reports (isolated write)',
      url: `${API_BASE}/reports`,
      method: 'POST',
      concurrency: 10,
      total: 50,
      headers: { Authorization: `Bearer ${userToken}` },
      makeBody: () => JSON.stringify({
        id: crypto.randomUUID(),
        name: 'Bench Citizen',
        status: 'need_help',
        lat: 22.3027,
        lng: 114.1694,
        floor_num: 12,
        user_type: 'mobile',
        reported_by: 'self',
      }),
    })
  );
  console.table(rows);
}

main().catch((err) => {
  console.error('[bench-concurrency] failed:', err.message);
  process.exit(1);
});
