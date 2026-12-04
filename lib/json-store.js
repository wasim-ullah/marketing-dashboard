/**
 * Small JSON documents in the project's Vercel Blob store (same store as ads-store.js).
 * The file name carries a hash of the ingest secret so it can't be guessed if the store is public.
 */
const crypto = require('crypto');
const { put, get } = require('@vercel/blob');
const { ingestSecret } = require('./ads-store');

let knownAccess = null;

function pathFor(name) {
  const hash = crypto.createHash('sha256').update(`${name}:${ingestSecret()}`).digest('hex').slice(0, 32);
  return `${name}/${hash}.json`;
}

async function readJson(name) {
  const order = knownAccess ? [knownAccess] : ['private', 'public'];
  for (const access of order) {
    try {
      const result = await get(pathFor(name), { access, useCache: false });
      if (!result || result.statusCode !== 200) continue;
      knownAccess = access;
      return JSON.parse(await new Response(result.stream).text());
    } catch (error) {
      // try the other access mode
    }
  }
  return null;
}

async function writeJson(name, data) {
  const order = knownAccess ? [knownAccess] : ['private', 'public'];
  let lastError = null;
  for (const access of order) {
    try {
      await put(pathFor(name), JSON.stringify(data), {
        access, contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60,
      });
      knownAccess = access;
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

module.exports = { readJson, writeJson };
