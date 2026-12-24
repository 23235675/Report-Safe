import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const express = require('express');
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const createQuickReplyRouter = require('../server/src/routes/quickReply');

let server, base;

beforeAll(async () => {
  await setup();
  const app = express();
  app.use(express.json());
  app.use('/api/quick-reply', createQuickReplyRouter());
  app.get('/r/:token', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body>
        <h2>1-Tap Reply</h2>
        <button onclick="send('SAFE')">I'm Safe</button>
        <button onclick="send('DISTRESS')">I Need Help</button>
        <script>
          function send(status) {
            fetch('/api/quick-reply/${req.params.token}', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status })
            }).then(() => alert('Thank you. Status updated.'));
          }
        </script>
      </body>
      </html>
    `);
  });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
}, 30000);

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await closeDb();
});

describe('Quick Reply API', () => {
  it('should serve HTML at GET /r/:token', async () => {
    const res = await fetch(`${base}/r/abc123token`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain('1-Tap Reply');
    expect(text).toContain('/api/quick-reply/abc123token');
  });

  it('should create a report on POST /api/quick-reply/:token', async () => {
    const res = await fetch(`${base}/api/quick-reply/abc123token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'DISTRESS',
        additional_info: 'stuck in debris',
        lat: 22.3,
        lng: 114.2
      })
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.ack).toBe('Received');

    const reports = await collection('reports').find({ user_id: 'abc123token', source: '1-tap-sms' }).toArray();
    expect(reports.length).toBe(1);
    expect(reports[0].status).toBe('need_help');
    expect(reports[0].medical_notes).toBe('stuck in debris');
  });

  it('should accept lowercase statuses with null lat/lng and return 400 on invalid input', async () => {
    const res = await fetch(`${base}/api/quick-reply/lowerToken1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'trapped', lat: null, lng: null })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.status).toBe('need_help');

    const bad = await fetch(`${base}/api/quick-reply/lowerToken1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'INVALID_STATUS' })
    });
    expect(bad.status).toBe(400);
  });
});
