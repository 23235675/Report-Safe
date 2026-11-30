'use strict';

const http = require('http');

const API_URL = 'http://localhost:3001/api';

async function postJSON(endpoint, data) {
  const body = JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const req = http.request(API_URL + endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let r = '';
      res.on('data', c => r += c);
      res.on('end', () => resolve(JSON.parse(r)));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function sim() {
  console.log('Simulating TSP Telemetry...');
  
  // 1. Post tower status
  console.log('Posting TSP Tower status...');
  await postJSON('/tsp/towers', {
    tower_id: 'TWR-101',
    status: 'DOWN',
    timestamp: new Date().toISOString()
  });

  // 2. Post telemetry
  console.log('Posting TSP Telemetry...');
  await postJSON('/tsp/telemetry', {
    records: [
      {
        subscriber_token: 'user_123',
        timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), // 2 hours ago
        lat: 22.3193,
        lng: 114.1694,
        tower_id: 'TWR-101' // DOWN
      },
      {
        subscriber_token: 'user_456',
        timestamp: new Date().toISOString(),
        lat: 22.3195,
        lng: 114.1695,
        tower_id: 'TWR-102' // UP (or unknown, assume UP)
      }
    ]
  });
  
  console.log('Simulating 1-Tap SMS reply for user_456...');
  await postJSON('/quick-reply/user_456', {
    status: 'SAFE',
    lat: 22.3195,
    lng: 114.1695
  });

  console.log('Simulation complete. Engines should compute statuses in 15 seconds.');
}

sim().catch(console.error);