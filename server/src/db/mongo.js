'use strict';

const { MongoClient } = require('mongodb');

/*
 * MongoDB connection module — the shared MongoClient for the whole application.
 * Target: Azure Cosmos DB for MongoDB (RU-based, API v7.0), while local and test
 * environments use MongoDB 7 directly.
 *
 * Configuration:
 *   MONGODB_URI — MongoDB or Cosmos DB for MongoDB connection string.
 *   MONGODB_DB  — database name; defaults to 'reportsafe'.
 */

/** @type {import('mongodb').MongoClient | null} */
let client = null;
/** @type {import('mongodb').Db | null} */
let db = null;

function buildUri() {
  return process.env.MONGODB_URI || 'mongodb://localhost:27017';
}

function dbName() {
  return process.env.MONGODB_DB || 'reportsafe';
}

/**
 * Connect once and cache the Db handle. Called at boot (db/setup.js → setup()).
 * @returns {Promise<import('mongodb').Db>}
 */
async function connect() {
  if (db) return db;
  client = new MongoClient(buildUri(), {
    // Cosmos RU-based does not support retryable writes — must be off.
    retryWrites: false,
    maxPoolSize: Number(process.env.MONGO_POOL_MAX) || 10,
    serverSelectionTimeoutMS: Number(process.env.MONGO_CONN_TIMEOUT_MS) || 20000,
    connectTimeoutMS: Number(process.env.MONGO_CONN_TIMEOUT_MS) || 20000,
  });
  await client.connect();
  db = client.db(dbName());
  return db;
}

/**
 * Return the connected Db. Throws if connect() hasn't run — callers at request
 * time can assume boot already connected (index.js awaits setup()).
 * @returns {import('mongodb').Db}
 */
function getDb() {
  if (!db) {
    throw new Error('[db/mongo] not connected — connect() must run at boot before queries');
  }
  return db;
}

/**
 * Convenience accessor for a collection on the shared Db.
 * @param {string} name
 * @returns {import('mongodb').Collection}
 */
function collection(name) {
  return getDb().collection(name);
}

/**
 * Close the client (graceful shutdown / test teardown).
 * @returns {Promise<void>}
 */
async function closeDb() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

module.exports = { connect, getDb, collection, closeDb };
