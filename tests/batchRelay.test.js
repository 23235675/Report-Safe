import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
const express = require('express');
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { DEFAULT_GOV_TOKEN } = require('../server/src/lib/authGuard');
const crypto = require('crypto');

let server, base;

function uuid() {
  return crypto.randomUUID();
}

beforeAll(async () => {
  await setup();
  const app = express();
  app.use(express.json());
  
  // mock socket.io
  const io = {
    to: () => ({ emit: () => {} }),
    emit: () => {}
  };
  
  app.use('/api/reports', require('../server/src/routes/reports')(io));
  // error handler
  app.use((err, req, res, _next) => {
    res.status(500).json({ error: err.message });
  });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await closeDb();
});

beforeEach(async () => {
  await collection('reports').deleteMany({});
});

describe('Batch Relay (Sprint 3)', () => {
  it('should verify digital signature validation (reject bad signatures, expired timestamps) and idempotent inserts', async () => {
    const now = new Date();
    const expired = new Date(Date.now() - 80 * 60 * 60 * 1000);
    
    const id1 = uuid();
    const id2 = uuid();
    const id3 = uuid();

    const payloadValid = { reportId: id1, status: 'missing', lat: 22.1, lng: 114.1, timestamp: now.toISOString() };
    const payloadExpired = { reportId: id2, status: 'need_help', lat: 22.1, lng: 114.1, timestamp: expired.toISOString() };
    const payloadBadSig = { reportId: id3, status: 'safe', lat: 22.1, lng: 114.1, timestamp: now.toISOString() };

    const batch = {
      relayId: uuid(),
      reports: [
        {
          originalPayload: payloadValid,
          signature: 'valid_sig'
        },
        {
          originalPayload: payloadExpired,
          signature: 'valid_sig'
        },
        {
          originalPayload: payloadBadSig,
          signature: 'invalid_sig' // We expect this to be rejected
        }
      ]
    };

    const res = await fetch(`${base}/api/reports/batch-relay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${DEFAULT_GOV_TOKEN}`
      },
      body: JSON.stringify(batch)
    });

    const _body = await res.json();
    expect(res.status).toBe(201);
    
    // We expect only mesh1 (id1) to be inserted if bad signature is rejected and expired is rejected.
    const dbReports = await collection('reports').find({}).toArray();
    
    // Test idempotency: send again
    await fetch(`${base}/api/reports/batch-relay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${DEFAULT_GOV_TOKEN}`
      },
      body: JSON.stringify(batch)
    });
    
    const dbReportsAfter = await collection('reports').find({}).toArray();
    expect(dbReportsAfter.length).toBe(dbReports.length); // Idempotent

    const processedIds = dbReportsAfter.map(r => r._id);
    expect(processedIds).toContain(id1);
    expect(processedIds).not.toContain(id2); // expired
    expect(processedIds).not.toContain(id3); // bad sig - should fail if cryptoHelper is fixed
  });

  it('normalizes legacy uppercase mesh statuses (UNRESPONSIVE -> awaiting_response, MISSING -> missing, SAFE -> safe)', async () => {
    const now = new Date().toISOString();
    const idUnresp = uuid();
    const idMiss = uuid();
    const idSafe = uuid();

    const res = await fetch(`${base}/api/reports/batch-relay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${DEFAULT_GOV_TOKEN}`
      },
      body: JSON.stringify({
        relayId: uuid(),
        reports: [
          { originalPayload: { reportId: idUnresp, status: 'UNRESPONSIVE', lat: 22.28, lng: 114.16, timestamp: now }, signature: 'valid_sig' },
          { originalPayload: { reportId: idMiss, status: 'MISSING', lat: 22.28, lng: 114.16, timestamp: now }, signature: 'valid_sig' },
          { originalPayload: { reportId: idSafe, status: 'SAFE', lat: 22.28, lng: 114.16, timestamp: now }, signature: 'valid_sig' },
        ],
      }),
    });

    expect(res.status).toBe(201);
    const rUnresp = await collection('reports').findOne({ _id: idUnresp });
    const rMiss = await collection('reports').findOne({ _id: idMiss });
    const rSafe = await collection('reports').findOne({ _id: idSafe });
    expect(rUnresp.status).toBe('awaiting_response');
    expect(rMiss.status).toBe('missing');
    expect(rSafe.status).toBe('safe');
  });
});