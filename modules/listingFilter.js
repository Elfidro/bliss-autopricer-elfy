// Which backpack.tf listings count as market data. Shared by the websocket
// feed and the snapshot seeder so both keep exactly the same rows.

const DEFAULT_BLOCKED_DEFINDEXES = [
  142, 261, 1004, 1005, 1006, 1007, 1008, 1009, 379, 380, 381, 382, 383, 384, 385,
];

// The other spelling of an item name: "The Razor Cut" <-> "Razor Cut".
// backpack.tf names proper-name items with "The "; item lists often do not.
function altNameForm(name) {
  if (typeof name !== 'string' || !name) {
    return null;
  }
  return name.startsWith('The ') ? name.slice(4) : `The ${name}`;
}

// Build the filter once per connection/config. Returns
// (listing, itemName) => true when the listing should be stored, where
// listing is { steamid, intent, currencies, details, userAgent, item }.
function createListingFilter({
  config,
  excludedSteamIds,
  excludedListingDescriptions,
  blockedAttributes,
  Methods,
}) {
  // Our own bots list at prices this pricer produced; feeding those back in
  // makes the pricer chase its own output.
  const excludedSteamIdSet = new Set([
    ...(excludedSteamIds || []),
    ...(config?.ownBotSteamIDs || []),
  ]);
  // Attributes that make a listing a different item from the base one, whatever
  // their value: paint (142, 261), Halloween spells (1004-1009) and strange parts
  // (379-385). Matching on paint *values* alone missed "any paint" buy orders,
  // which carry the paint attribute with no colour and were polluting the buy
  // side (e.g. 20 ref "any painted" orders on 1.33 ref hats).
  const blockedDefindexes = new Set(
    (config?.blockedAttributeDefindexes || DEFAULT_BLOCKED_DEFINDEXES).map(Number)
  );
  const excludedDescriptionPatterns = (excludedListingDescriptions || []).map(
    (detail) => new RegExp(`\\b${detail}\\b`, 'i')
  );
  const blockedAttributeValues = new Set(Object.values(blockedAttributes || {}).map(String));
  const blockedAttributeNames = Object.keys(blockedAttributes || {});

  return function keepListing(listing, itemName) {
    if (!listing) {
      return false;
    }
    // Only bot listings (backpack.tf user agents) are trusted as market data.
    if (!listing.userAgent) {
      return false;
    }
    if (!Methods.validateObject(listing.currencies)) {
      return false;
    }
    const item = listing.item || {};
    if (Array.isArray(item.spells) && item.spells.length > 0) {
      return false;
    }
    const attributes = Array.isArray(item.attributes) ? item.attributes : null;
    const nameCarriesBlocked = blockedAttributeNames.some((key) => itemName.includes(key));
    if (
      attributes &&
      !nameCarriesBlocked &&
      attributes.some(
        (attribute) =>
          typeof attribute === 'object' &&
          attribute.float_value &&
          blockedAttributeValues.has(String(attribute.float_value))
      )
    ) {
      return false;
    }
    if (
      attributes &&
      !nameCarriesBlocked &&
      attributes.some(
        (attribute) =>
          typeof attribute === 'object' && blockedDefindexes.has(Number(attribute.defindex))
      )
    ) {
      return false;
    }
    if (excludedSteamIdSet.has(listing.steamid)) {
      return false;
    }
    // Listings with no description at all are kept: plenty of bots
    // (Gladiator.tf among them) post none.
    const normalisedDetails = listing.details
      ? listing.details.normalize('NFKD').toLowerCase().trim()
      : '';
    if (excludedDescriptionPatterns.some((pattern) => pattern.test(normalisedDetails))) {
      return false;
    }
    return true;
  };
}

module.exports = { createListingFilter, altNameForm, DEFAULT_BLOCKED_DEFINDEXES };
