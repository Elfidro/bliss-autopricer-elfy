// Top-bid sightings: who held the best bids on an item, and when.
//
// Linde bought 12 Star-Spangled Strategy in one trade at 1 key 30.94 on
// Oct 26 (the market then: pricedb.io had the same buy). Half an hour later
// the top bid was gone and the buy fell to 1 key 11. Without a record of who
// held that bid there was no telling a real buyer from a bid pump (list a high
// buy order on an alt, let the pricers follow, dump a stack on the bots, pull
// the order).
//
// Every cycle the top `topN` real bids of every priced item (readMarket's
// buyFiltered: our own bots and above-ceiling bids already left out) are
// upserted into tf2.bid_sightings, one row per (sku, steamid, keys, metal), so
// a re-priced bid is a new row. first_seen / last_seen span the cycles the bid
// was in the top N, top_first / top_last the cycles it was THE best bid. The
// last `fileHours` of sightings are published in files/bid-watch.json for
// pricelist-ui, which alerts when the top bid disappears right after a bot
// bought a stack (pricelist-ui bidWatch.js). Rows older than keepDays go.

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  enabled: true,
  topN: 3,
  keepDays: 30,
  fileHours: 48,
};

function options(opts) {
  const o = opts || {};
  const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    enabled: o.enabled !== false,
    topN: Math.floor(n(o.topN, DEFAULTS.topN)),
    keepDays: n(o.keepDays, DEFAULTS.keepDays),
    fileHours: n(o.fileHours, DEFAULTS.fileHours),
  };
}

async function ensureTable(db) {
  await db.none(`
    CREATE TABLE IF NOT EXISTS tf2.bid_sightings (
      sku        text        NOT NULL,
      steamid    text        NOT NULL,
      keys       numeric     NOT NULL,
      metal      numeric     NOT NULL,
      value      numeric     NOT NULL,
      first_seen timestamptz NOT NULL,
      last_seen  timestamptz NOT NULL,
      top_first  timestamptz,
      top_last   timestamptz,
      PRIMARY KEY (sku, steamid, keys, metal)
    )`);
  await db.none(
    'CREATE INDEX IF NOT EXISTS bid_sightings_last_idx ON tf2.bid_sightings (last_seen)'
  );
}

// Collects one cycle's bids: record(sku, rows, priceOf) from readMarket, then
// flush(db, pgp) once after the cycle. A SKU recorded twice in a cycle (the
// guard pass re-reads unpriced items) keeps the last book.
function createCollector(opts) {
  const o = options(opts);
  let cycle = new Map();
  return {
    record(sku, rows, priceOf) {
      if (!o.enabled || !sku) {
        return;
      }
      const top = [];
      for (const l of rows || []) {
        if (top.length >= o.topN) {
          break;
        }
        const value = priceOf(l);
        if (!l || !l.steamid || !Number.isFinite(value)) {
          continue;
        }
        const c = l.currencies || {};
        top.push({
          steamid: String(l.steamid),
          keys: Number(c.keys) || 0,
          metal: Number(c.metal) || 0,
          value: Math.round(value * 100) / 100,
        });
      }
      cycle.set(sku, top);
    },
    // Upsert this cycle's sightings, prune old ones. -> number of rows written.
    async flush(db, pgp, now = new Date()) {
      const taken = cycle;
      cycle = new Map();
      if (!o.enabled) {
        return 0;
      }
      const values = [];
      for (const [sku, top] of taken) {
        top.forEach((b, i) => {
          values.push({
            sku,
            steamid: b.steamid,
            keys: b.keys,
            metal: b.metal,
            value: b.value,
            first_seen: now,
            last_seen: now,
            top_first: i === 0 ? now : null,
            top_last: i === 0 ? now : null,
          });
        });
      }
      const cs = new pgp.helpers.ColumnSet(
        ['sku', 'steamid', 'keys', 'metal', 'value', 'first_seen', 'last_seen', 'top_first', 'top_last'],
        { table: { table: 'bid_sightings', schema: 'tf2' } }
      );
      for (let i = 0; i < values.length; i += 1000) {
        await db.none(
          pgp.helpers.insert(values.slice(i, i + 1000), cs) +
            ` ON CONFLICT (sku, steamid, keys, metal) DO UPDATE SET
                value = EXCLUDED.value,
                last_seen = EXCLUDED.last_seen,
                top_first = COALESCE(tf2.bid_sightings.top_first, EXCLUDED.top_first),
                top_last = COALESCE(EXCLUDED.top_last, tf2.bid_sightings.top_last)`
        );
      }
      await db.none(
        `DELETE FROM tf2.bid_sightings WHERE last_seen < now() - ($1 * interval '1 day')`,
        [o.keepDays]
      );
      return values.length;
    },
  };
}

// files/bid-watch.json: { updatedAt, cycleAt, fileHours, bids: { sku: [ {
// steamid, keys, metal, value, firstSeen, lastSeen, topFirst, topLast } ] } }
// with every sighting seen in the last fileHours, newest first. cycleAt is
// the last cycle's time: a bid whose lastSeen is older is no longer up.
// Written atomically (temp file renamed over the old one).
async function writeFile(db, filePath, opts, cycleAt = new Date()) {
  const o = options(opts);
  if (!o.enabled) {
    return null;
  }
  const rows = await db.any(
    `SELECT sku, steamid, keys, metal, value, first_seen, last_seen, top_first, top_last
       FROM tf2.bid_sightings
      WHERE last_seen > now() - ($1 * interval '1 hour')
      ORDER BY sku, last_seen DESC, value DESC`,
    [o.fileHours]
  );
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const bids = {};
  for (const r of rows) {
    (bids[r.sku] = bids[r.sku] || []).push({
      steamid: r.steamid,
      keys: Number(r.keys),
      metal: Number(r.metal),
      value: Number(r.value),
      firstSeen: iso(r.first_seen),
      lastSeen: iso(r.last_seen),
      topFirst: iso(r.top_first),
      topLast: iso(r.top_last),
    });
  }
  const doc = { updatedAt: new Date().toISOString(), cycleAt: iso(cycleAt), fileHours: o.fileHours, bids };
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(doc));
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Already gone.
    }
    throw err;
  }
  return doc;
}

module.exports = { createCollector, ensureTable, writeFile, BID_WATCH_DEFAULTS: DEFAULTS };
