import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const { setup } = require('../server/src/db/setup');
const { getDb, closeDb } = require('../server/src/db/mongo');

beforeAll(async () => {
  await setup();
}, 30000);

afterAll(async () => {
  await closeDb();
});

describe('P0-2 Cosmos DB Indexes (setup.js)', () => {
  it('creates unique { grid_id: 1 } index on danger_grid_cache', async () => {
    const indexes = await getDb().collection('danger_grid_cache').indexes();
    const gridIdIdx = indexes.find((idx) => idx.key && idx.key.grid_id === 1);
    expect(gridIdIdx).toBeDefined();
    expect(gridIdIdx.unique).toBe(true);
  });

  it('creates descending { risk_score: -1 } index on tsp_inferred_states', async () => {
    const indexes = await getDb().collection('tsp_inferred_states').indexes();
    const riskIdx = indexes.find((idx) => idx.key && idx.key.risk_score === -1);
    expect(riskIdx).toBeDefined();
  });

  it('is idempotent on repeated setup() calls and creates no Cosmos-incompatible indexes', async () => {
    await expect(setup()).resolves.toBeUndefined();

    const db = getDb();
    for (const colName of ['danger_grid_cache', 'tsp_inferred_states']) {
      const indexes = await db.collection(colName).indexes();
      for (const idx of indexes) {
        const vals = Object.values(idx.key || {});
        expect(vals).not.toContain('2dsphere');
        expect(vals).not.toContain('text');
        expect(Object.keys(idx.key || {})).not.toContain('$**');
      }
    }
  });
});
