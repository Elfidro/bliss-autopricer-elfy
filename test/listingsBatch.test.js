const test = require('node:test');
const assert = require('node:assert/strict');
const { insertListingsBatch } = require('../modules/listings');

test('batch insert keeps one row per name, sku, intent and steamid', async () => {
  let inserted = null;
  const pgp = {
    helpers: {
      ColumnSet: function () {},
      insert: (rows) => {
        inserted = rows;
        return 'INSERT';
      },
    },
  };
  const db = { none: async () => {} };
  const item = { name: 'The Razor Cut' };
  const row = (intent, steamid, metal) => [item, '30393;6', { keys: 0, metal }, intent, steamid];
  await insertListingsBatch(pgp, db, null, [
    row('sell', 'a', 1.33),
    row('sell', 'b', 1.44),
    row('buy', 'a', 1.11),
    row('sell', 'a', 1.22),
  ]);
  assert.equal(inserted.length, 3);
  const aSell = inserted.find((r) => r.steamid === 'a' && r.intent === 'sell');
  assert.equal(JSON.parse(aSell.currencies).metal, 1.22, 'last listing wins');
});
