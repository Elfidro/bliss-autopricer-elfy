const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pricePolicy = require('../modules/pricePolicy');

// One out-of-stock SKU per case, each bumped +1 weapon above 1.22 ref.
const SKUS = ['1089;6', '434;6', '30322;6', '306;6', '999;6', '30178;6'];
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-')), 'price-policy.json');
fs.writeFileSync(
  file,
  JSON.stringify({
    updatedAt: new Date().toISOString(),
    items: Object.fromEntries(
      SKUS.map((sku) => [sku, { buyAddWeapons: sku === '30178;6' ? 3 : 1, buyAddMinMetal: 1.22, note: 'out of stock' }])
    ),
  })
);
pricePolicy.init({
  path: file,
  // Methods.getRight: to the nearest weapon, written in ref notation
  methods: { getRight: (v) => Math.floor(Math.round((Math.round(v * 18) / 2 / 9) * 10000) / 100) / 100 },
  config: {},
  getSchema: () => null,
  getKeyMetal: () => 70.55,
});

const item = (sku, buy, sell) => ({ sku, name: sku, buy: { keys: 0, metal: buy }, sell: { keys: 0, metal: sell } });

test('bump that would reach the cheapest ask is skipped', () => {
  // Mister Bubbles: market 1.72 / 1.77, cheapest ask 1.77
  pricePolicy.recordLowestAsk('1089;6', 1.77);
  const out = pricePolicy.apply(item('1089;6', 1.72, 1.88));
  assert.strictEqual(out.buy.metal, 1.72);
});

test('bump with room under the ask still applies', () => {
  pricePolicy.recordLowestAsk('434;6', 1.88);
  const out = pricePolicy.apply(item('434;6', 1.72, 2.0));
  assert.strictEqual(out.buy.metal, 1.77);
});

test('a multi-weapon bump shrinks to fit a weapon under the ask', () => {
  // +3 weapons wanted; 1.55 -> 1.72 ask is 3 weapons, so 2 fit -> 1.66
  pricePolicy.recordLowestAsk('30178;6', 1.72);
  const out = pricePolicy.apply(item('30178;6', 1.55, 2.0));
  assert.strictEqual(out.buy.metal, 1.66);
});

test('buy already over the ask (locked book) is left alone, not bumped', () => {
  // Scotch Bonnet: pricer buys 1.83 with a single ask at 1.77
  pricePolicy.recordLowestAsk('306;6', 1.77);
  const out = pricePolicy.apply(item('306;6', 1.83, 2.0));
  assert.strictEqual(out.buy.metal, 1.83);
});

test('no asks at all: bump applies as before', () => {
  pricePolicy.recordLowestAsk('30322;6', null);
  const out = pricePolicy.apply(item('30322;6', 1.72, 2.0));
  assert.strictEqual(out.buy.metal, 1.77);
});

test('ask not read yet: bump is skipped', () => {
  const out = pricePolicy.apply(item('999;6', 1.72, 2.0));
  assert.strictEqual(out.buy.metal, 1.72);
});
