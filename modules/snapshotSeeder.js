// Seeds the listings table from backpack.tf's classifieds snapshot for items
// the websocket feed leaves thin.
//
// The feed only reports listings as they are created or changed. A bot listing
// that just sits there (bumped, never edited) never shows up, and
// deleteOldListings drops anything older than 5 days, so quiet items lose
// their whole book and can never reach minListingCount. This walks the item
// list one item at a time, slowly, and fetches the current book for every item
// with fewer buy listings than minListingCount.
//
// Rows pass through the same filter as the websocket (modules/listingFilter.js)
// and are stored under backpack.tf's spelling of the name, so they merge with
// feed rows on the (name, sku, intent, steamid) key instead of duplicating them.

const { clearTimeout, setTimeout } = require('timers');
const { altNameForm } = require('./listingFilter');

const SNAPSHOT_URL = 'https://backpack.tf/api/classifieds/listings/snapshot';

const SNAPSHOT_SEED_DEFAULTS = {
  enabled: false,
  // Seconds between two snapshot requests.
  intervalSec: 15,
  // An item is not fetched again sooner than this.
  reseedHours: 24,
  // Pause after a 429 or a run of failures.
  backoffSec: 600,
  // When no item needs seeding, look again after this long.
  idleSec: 1800,
};

function createSnapshotSeeder({
  db,
  config,
  getAllowedItemNames,
  getSkuFromName,
  snapshotNameForSku, // (sku, listName) => name backpack.tf uses, or null
  keepListing,
  Methods,
  insertListingsBatch,
  updateListingStatsBatch,
  onListingUpdate,
  fetchImpl = (...args) => globalThis.fetch(...args),
  nowMs = () => Date.now(),
  log = console,
}) {
  const settings = { ...SNAPSHOT_SEED_DEFAULTS, ...(config.snapshotSeed || {}) };
  const minListings = config.minListingCount || 3;

  const lastSeeded = new Map(); // sku -> ms
  let queue = [];
  let timer = null;
  let stopped = true;
  let consecutiveFailures = 0;
  const stats = {
    requests: 0,
    itemsSeeded: 0,
    listingsStored: 0,
    staleRemoved: 0,
    emptyBooks: 0,
    errors: 0,
    lastItem: null,
    lastError: null,
    lastPassStartedAt: null,
    queueLength: 0,
  };

  // Items whose buy side is under minListingCount and that were not seeded
  // within reseedHours. Never-seeded first, then the longest ago.
  async function buildQueue() {
    const names = Array.from(getAllowedItemNames() || []);
    const bySku = new Map();
    for (const name of names) {
      let sku = null;
      try {
        sku = getSkuFromName(name);
      } catch {
        sku = null;
      }
      if (!sku || bySku.has(sku)) {
        continue;
      }
      bySku.set(sku, name);
    }
    if (bySku.size === 0) {
      return [];
    }
    const rows = await db.any(
      'SELECT sku, current_buy_count FROM listing_stats WHERE sku IN ($1:csv)',
      [Array.from(bySku.keys())]
    );
    const buyCount = new Map(rows.map((r) => [r.sku, Number(r.current_buy_count) || 0]));
    const cutoff = nowMs() - settings.reseedHours * 3600 * 1000;
    const due = [];
    for (const [sku, name] of bySku) {
      if ((buyCount.get(sku) || 0) >= minListings) {
        continue;
      }
      const seededAt = lastSeeded.get(sku) || 0;
      if (seededAt > cutoff) {
        continue;
      }
      due.push({ sku, name, seededAt });
    }
    due.sort((a, b) => a.seededAt - b.seededAt);
    return due;
  }

  async function fetchSnapshot(queryName) {
    const url =
      `${SNAPSHOT_URL}?appid=440&sku=${encodeURIComponent(queryName)}` +
      `&token=${encodeURIComponent(config.bptfToken || '')}`;
    stats.requests++;
    const res = await fetchImpl(url);
    if (res.status === 429) {
      const err = new Error('rate limited (429)');
      err.rateLimited = true;
      throw err;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await res.json();
    return {
      listings: Array.isArray(body?.listings) ? body.listings : [],
      createdAt: Number(body?.createdAt) || Math.floor(nowMs() / 1000),
    };
  }

  // Fetch one item's book and store it. Returns the number of rows stored.
  async function seedOne({ sku, name }) {
    let queryName = snapshotNameForSku(sku, name) || name;
    let snap = await fetchSnapshot(queryName);
    // No schema spelling to go on: the other "The " form may be the right one.
    if (snap.listings.length === 0 && !snapshotNameForSku(sku, name)) {
      const other = altNameForm(queryName);
      const retry = await fetchSnapshot(other);
      if (retry.listings.length > 0) {
        queryName = other;
        snap = retry;
      }
    }

    const rows = [];
    const present = new Set();
    for (const listing of snap.listings) {
      if (!listing || !listing.steamid || !listing.intent) {
        continue;
      }
      present.add(`${listing.steamid}|${listing.intent}`);
      if (!keepListing(listing, queryName)) {
        continue;
      }
      rows.push([
        { name: queryName },
        sku,
        Methods.createCurrencyObject(listing.currencies),
        listing.intent,
        listing.steamid,
      ]);
    }

    // Rows for this item that backpack.tf no longer lists, older than the
    // snapshot itself (a feed row written after it is newer information).
    const removed = await db.result(
      `DELETE FROM listings
        WHERE sku = $1 AND name = $2 AND updated < $3
          AND (steamid || '|' || intent) <> ALL($4::text[])`,
      [sku, queryName, snap.createdAt, Array.from(present)]
    );
    stats.staleRemoved += removed.rowCount || 0;

    if (rows.length > 0) {
      await insertListingsBatch(rows);
      onListingUpdate(sku);
    } else {
      stats.emptyBooks++;
      if ((removed.rowCount || 0) > 0) {
        await updateListingStatsBatch([sku]);
      }
    }
    stats.listingsStored += rows.length;
    stats.itemsSeeded++;
    return rows.length;
  }

  function schedule(delaySec) {
    if (stopped) {
      return;
    }
    timer = setTimeout(tick, delaySec * 1000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  async function tick() {
    timer = null;
    let delay = settings.intervalSec;
    try {
      if (queue.length === 0) {
        queue = await buildQueue();
        stats.lastPassStartedAt = new Date(nowMs()).toISOString();
        if (queue.length === 0) {
          stats.queueLength = 0;
          schedule(settings.idleSec);
          return;
        }
        log.log(`[SNAPSHOT] ${queue.length} thin item(s) to seed from backpack.tf.`);
      }
      const next = queue.shift();
      stats.queueLength = queue.length;
      stats.lastItem = next.name;
      lastSeeded.set(next.sku, nowMs());
      await seedOne(next);
      consecutiveFailures = 0;
      if (stats.itemsSeeded % 50 === 0) {
        log.log(
          `[SNAPSHOT] seeded ${stats.itemsSeeded} item(s), stored ${stats.listingsStored} listing(s), ` +
            `${stats.emptyBooks} empty book(s); ${queue.length} left this pass.`
        );
      }
    } catch (err) {
      stats.errors++;
      stats.lastError = `${stats.lastItem}: ${err.message}`;
      consecutiveFailures++;
      if (err.rateLimited || consecutiveFailures >= 5) {
        log.warn(`[SNAPSHOT] ${stats.lastError}; pausing ${settings.backoffSec}s.`);
        delay = settings.backoffSec;
        consecutiveFailures = 0;
      } else {
        log.warn(`[SNAPSHOT] ${stats.lastError}`);
      }
    }
    schedule(delay);
  }

  return {
    start() {
      if (!settings.enabled) {
        log.log('[SNAPSHOT] seeding is off (config.snapshotSeed.enabled).');
        return false;
      }
      if (!config.bptfToken) {
        log.warn('[SNAPSHOT] seeding needs config.bptfToken; not started.');
        return false;
      }
      if (!stopped) {
        return true;
      }
      stopped = false;
      // Let the schema and the first pricing cycle settle first.
      schedule(Math.max(settings.intervalSec, 60));
      log.log(`[SNAPSHOT] seeding on: one item every ${settings.intervalSec}s.`);
      return true;
    },
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    getStats: () => ({ ...stats, enabled: !stopped }),
    // Exposed for tests.
    _buildQueue: buildQueue,
    _seedOne: seedOne,
  };
}

module.exports = { createSnapshotSeeder, SNAPSHOT_SEED_DEFAULTS };
