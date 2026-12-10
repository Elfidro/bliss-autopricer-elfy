const fs = require('fs');
const chokidar = require('chokidar');
const { altNameForm } = require('./listingFilter');

function createItemListManager(ITEM_LIST_PATH, config) {
  let allowedItemNames = new Set();
  let itemBounds = new Map();

  function loadNames() {
    try {
      const jsonContent = JSON.parse(fs.readFileSync(ITEM_LIST_PATH, 'utf8'));
      if (jsonContent && jsonContent.items && Array.isArray(jsonContent.items)) {
        allowedItemNames = new Set(jsonContent.items.map((item) => item.name));
        itemBounds = new Map();
        for (const item of jsonContent.items) {
          itemBounds.set(item.name, {
            minBuyKeys: typeof item.minBuyKeys === 'number' ? item.minBuyKeys : undefined,
            minBuyMetal: typeof item.minBuyMetal === 'number' ? item.minBuyMetal : undefined,
            maxBuyKeys: typeof item.maxBuyKeys === 'number' ? item.maxBuyKeys : undefined,
            maxBuyMetal: typeof item.maxBuyMetal === 'number' ? item.maxBuyMetal : undefined,
            minSellKeys: typeof item.minSellKeys === 'number' ? item.minSellKeys : undefined,
            minSellMetal: typeof item.minSellMetal === 'number' ? item.minSellMetal : undefined,
            maxSellKeys: typeof item.maxSellKeys === 'number' ? item.maxSellKeys : undefined,
            maxSellMetal: typeof item.maxSellMetal === 'number' ? item.maxSellMetal : undefined,
          });
        }
        // Names listed twice, once with "The " and once without, are priced
        // twice under one sku. Say so; the short one can be removed.
        const doubled = [...allowedItemNames].filter(
          (n) => !n.startsWith('The ') && allowedItemNames.has(`The ${n}`)
        );
        if (doubled.length > 0) {
          console.warn(
            `[ITEM LIST] ${doubled.length} item(s) listed both with and without "The " ` +
              `(e.g. ${doubled.slice(0, 3).join(', ')}); the short form can be removed.`
          );
        }
        console.log('Updated allowed item names and bounds.');
      }
    } catch (error) {
      console.error('Error reading and updating allowed item names', error);
    }
  }

  function watchItemList() {
    const watcher = chokidar.watch(ITEM_LIST_PATH);
    watcher.on('change', () => loadNames());
  }

  // Initial load
  loadNames();

  return {
    loadNames,
    watchItemList,
    getAllowedItemNames: () => allowedItemNames,
    // True for a listed name in either spelling: backpack.tf calls proper-name
    // items "The X" while the list may say "X" (and the other way round).
    isAllowedItemName: (name) =>
      allowedItemNames.has(name) || allowedItemNames.has(altNameForm(name)),
    getItemBounds: () => itemBounds,
    allowAllItems: () => config.priceAllItems === true,
  };
}

module.exports = createItemListManager;
