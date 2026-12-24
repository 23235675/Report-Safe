import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const express = require('express');
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const createTspRouter = require('../server/src/routes/tsp');

let server, base;

beforeAll(async () => {
  await setup();
  const app = express();
  app.use(express.json());
  app.use('/api/tsp', createTspRouter());
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
}, 30000);

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await closeDb();
});

describe('TSP API Engine', () => {
  it('should accept valid telemetry and not leak PII (PDPO compliant)', async () => {
    const res = await fetch(`${base}/api/tsp/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        records: [
          {
            subscriber_token: 'sub123',
            timestamp: new Date().toISOString(),
            lat: 22.3,
            lng: 114.2,
            tower_id: 'tower_A',
            pii_name: 'John Doe' // This should be ignored or cause error
          }
        ]
      })
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.ingested).toBe(1);

    const docs = await collection('tsp_telemetry').find({ subscriber_token: 'sub123' }).toArray();
    expect(docs.length).toBe(1);
    expect(docs[0].lat).toBe(22.3);
    // PDPO Privacy check: PII should not be stored
    expect(docs[0].pii_name).toBeUndefined();
  });

  it('should accept tower status updates', async () => {
    const res = await fetch(`${base}/api/tsp/towers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tower_id: 'tower_A',
        status: 'DOWN',
        timestamp: new Date().toISOString()
      })
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.updated).toBe(true);

    const doc = await collection('tsp_towers').findOne({ tower_id: 'tower_A' });
    expect(doc.status).toBe('DOWN');
  });

  it('should return 400 (not 500) on invalid telemetry or tower payload', async () => {
    const res1 = await fetch(`${base}/api/tsp/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ records: [{ subscriber_token: '', lat: 999 }] }),
    });
    expect(res1.status).toBe(400);

    const res2 = await fetch(`${base}/api/tsp/towers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tower_id: 't1', status: 'EXPLODED' }),
    });
    expect(res2.status).toBe(400);
  });
});
