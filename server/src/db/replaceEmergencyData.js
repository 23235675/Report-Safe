'use strict';

/**
 * CLI script to wipe ONLY emergency collections (preserving users,
 * account_links, device_push_tokens, system_settings) and replace with the
 * 3 real-world Hong Kong disaster test scenarios.
 *
 * Usage:
 *   node server/src/db/replaceEmergencyData.js [all|case1|case2|case3]
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { setup } = require('./setup');
const { getDb, closeDb } = require('./mongo');
const { replaceEmergencyData } = require('../services/hkScenarioBuilder');

async function main() {
  const scenario = process.argv[2] || 'all';
  if (!['all', 'case1', 'case2', 'case3'].includes(scenario)) {
    console.error(`Invalid scenario "${scenario}". Expected one of: all, case1, case2, case3.`);
    process.exit(1);
  }

  await setup();
  const summary = await replaceEmergencyData(getDb(), { scenario, io: null });
  console.log('\n[db/replaceEmergencyData] Replacement complete:');
  console.table([summary]);
  await closeDb();
}

main().catch(async (err) => {
  console.error('[db/replaceEmergencyData] failed:', err);
  await closeDb().catch(() => {});
  process.exit(1);
});
