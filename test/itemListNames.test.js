const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const createItemListManager = require('../modules/itemList');

test('isAllowedItemName accepts both "The " spellings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'itemlist-'));
  const file = path.join(dir, 'item_list.json');
  fs.writeFileSync(
    file,
    JSON.stringify({ items: [{ name: 'Razor Cut' }, { name: "The Surgeon's Stethoscope" }] })
  );
  const m = createItemListManager(file, {});
  assert.equal(m.isAllowedItemName('The Razor Cut'), true);
  assert.equal(m.isAllowedItemName('Razor Cut'), true);
  assert.equal(m.isAllowedItemName("Surgeon's Stethoscope"), true);
  assert.equal(m.isAllowedItemName('The Mann of Reason'), false);
  // The pricing loop still sees each listed name once.
  assert.equal(m.getAllowedItemNames().size, 2);
});
