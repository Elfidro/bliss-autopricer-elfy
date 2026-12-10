const test = require('node:test');
const assert = require('node:assert/strict');
const { createSnapshotSeeder } = require('../modules/snapshotSeeder');
const { createListingFilter, altNameForm } = require('../modules/listingFilter');

const Methods = {
  validateObject: (o) => Boolean(o && ('keys' in o || 'metal' in o)),
  createCurrencyObject: (o) => ({ keys: o.keys || 0, metal: o.metal || 0 }),
};

const listing = (over = {}) => ({
  steamid: '7656119800000000' + (over.n ?? 1),
  intent: 'sell',
  currencies: { metal: 1.33 },
  details: 'Selling!',
  userAgent: { client: 'tf2-trading-bot' },
  item: { quality: 6, attributes: [] },
  ...over,
});

test('altNameForm adds or strips "The "', () => {
  assert.equal(altNameForm('Razor Cut'), 'The Razor Cut');
  assert.equal(altNameForm('The Razor Cut'), 'Razor Cut');
  assert.equal(altNameForm(''), null);
});

test('listing filter keeps the websocket rules', () => {
  const keep = createListingFilter({
    config: { ownBotSteamIDs: ['own'] },
    excludedSteamIds: ['bad'],
    excludedListingDescriptions: ['spelled'],
    blockedAttributes: {},
    Methods,
  });
  assert.equal(keep(listing(), 'The Razor Cut'), true);
  assert.equal(keep(listing({ userAgent: undefined }), 'X'), false, 'human listing');
  assert.equal(keep(listing({ steamid: 'own' }), 'X'), false, 'own bot');
  assert.equal(keep(listing({ steamid: 'bad' }), 'X'), false, 'excluded');
  assert.equal(keep(listing({ details: 'Has a SPELLED effect' }), 'X'), false, 'description');
  assert.equal(keep(listing({ currencies: {} }), 'X'), false, 'no price');
  assert.equal(
    keep(listing({ item: { attributes: [{ defindex: 142, float_value: 1 }] } }), 'X'),
    false,
    'painted'
  );
  assert.equal(
    keep(listing({ item: { attributes: [{ defindex: 746, float_value: 1 }] } }), 'X'),
    true,
    'harmless attribute'
  );
});

function fakeDb({ stats = [] } = {}) {
  const calls = [];
  return {
    calls,
    any: async (sql, params) => {
      calls.push(['any', sql, params]);
      return stats.filter((s) => params[0].includes(s.sku));
    },
    result: async (sql, params) => {
      calls.push(['result', sql, params]);
      return { rowCount: 2 };
    },
  };
}

function makeSeeder({ db, books = {}, names = ['Razor Cut', 'Thick Hat'], status = 200 } = {}) {
  const inserted = [];
  const fetched = [];
  const updated = [];
  const seeder = createSnapshotSeeder({
    db,
    config: { bptfToken: 't', minListingCount: 3, snapshotSeed: { enabled: true } },
    getAllowedItemNames: () => new Set(names),
    getSkuFromName: (n) => ({ 'Razor Cut': '30393;6', 'Thick Hat': '1;6', Unknown: null })[n],
    snapshotNameForSku: (sku) => ({ '30393;6': 'The Razor Cut' })[sku] || null,
    keepListing: createListingFilter({ config: {}, Methods }),
    Methods,
    insertListingsBatch: async (rows) => inserted.push(...rows),
    updateListingStatsBatch: async (skus) => updated.push(...skus),
    onListingUpdate: (sku) => updated.push('touched:' + sku),
    fetchImpl: async (url) => {
      const name = decodeURIComponent(url.match(/sku=([^&]+)/)[1]);
      fetched.push(name);
      return {
        status,
        ok: status === 200,
        json: async () => ({ listings: books[name] || [], createdAt: 1000 }),
      };
    },
    log: { log() {}, warn() {} },
  });
  return { seeder, inserted, fetched, updated };
}

test('queue holds only items under minListingCount', async () => {
  const db = fakeDb({ stats: [{ sku: '1;6', current_buy_count: 7 }] });
  const { seeder } = makeSeeder({ db });
  const q = await seeder._buildQueue();
  assert.deepEqual(
    q.map((x) => x.sku),
    ['30393;6']
  );
});

test('seedOne queries backpack.tf spelling and stores rows under it', async () => {
  const db = fakeDb();
  const { seeder, inserted, fetched, updated } = makeSeeder({
    db,
    books: {
      'The Razor Cut': [
        listing({ n: 1 }),
        listing({ n: 2, intent: 'buy', currencies: { metal: 1.11 } }),
        listing({ n: 3, userAgent: undefined }),
      ],
    },
  });
  const stored = await seeder._seedOne({ sku: '30393;6', name: 'Razor Cut' });
  assert.equal(stored, 2);
  assert.deepEqual(fetched, ['The Razor Cut']);
  assert.equal(inserted[0][0].name, 'The Razor Cut');
  assert.equal(inserted[0][1], '30393;6');
  assert.deepEqual(inserted[1][2], { keys: 0, metal: 1.11 });
  // Stale-row delete keeps every listing backpack.tf still has, filtered or not.
  const del = db.calls.find((c) => c[0] === 'result');
  assert.deepEqual(del[2].slice(0, 3), ['30393;6', 'The Razor Cut', 1000]);
  assert.equal(del[2][3].length, 3);
  assert.ok(updated.includes('touched:30393;6'));
});

test('without a schema spelling it tries the other "The " form', async () => {
  const db = fakeDb();
  const { seeder, fetched, inserted } = makeSeeder({
    db,
    books: { 'The Thick Hat': [listing()] },
  });
  await seeder._seedOne({ sku: '1;6', name: 'Thick Hat' });
  assert.deepEqual(fetched, ['Thick Hat', 'The Thick Hat']);
  assert.equal(inserted[0][0].name, 'The Thick Hat');
});

test('a 429 is reported as rate limited', async () => {
  const { seeder } = makeSeeder({ db: fakeDb(), status: 429 });
  await assert.rejects(
    seeder._seedOne({ sku: '30393;6', name: 'Razor Cut' }),
    (err) => err.rateLimited === true
  );
});
