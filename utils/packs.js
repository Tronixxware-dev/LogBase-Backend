// Selling in packs (cartons, bags, dozens...). Stock is always kept in the product's base unit (pieces);
// a pack is just "this many pieces for this price". Used by the product and sale controllers.

const MAX_PACKS = 4;

// Reads the `packs` a product form sends. Returns a clean array (maybe empty), or throws a 400 message.
function cleanPacks(raw, httpError) {
  if (raw === undefined || raw === null || raw === '') return [];
  let list = raw;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      throw httpError(400, 'The packs could not be read');
    }
  }
  if (!Array.isArray(list)) throw httpError(400, 'The packs could not be read');
  if (list.length > MAX_PACKS) throw httpError(400, `A product can have at most ${MAX_PACKS} pack sizes`);
  const seen = new Set();
  return list.map((p, i) => {
    const name = String((p && p.name) || '').replace(/\s+/g, ' ').trim();
    const size = Number(p && p.unitsPerPack);
    const price = Number(p && p.price);
    if (!name) throw httpError(400, `Pack ${i + 1}: give it a name, like Carton or Bag`);
    if (name.length > 30) throw httpError(400, `Pack ${i + 1}: the name can be at most 30 characters`);
    if (!Number.isInteger(size) || size < 2 || size > 100000) throw httpError(400, `${name}: say how many pieces are in one (a whole number, 2 or more)`);
    if (!Number.isFinite(price) || price < 0) throw httpError(400, `${name}: the price must be 0 or more`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw httpError(400, `${name} is listed twice`);
    seen.add(key);
    return { name, unitsPerPack: size, price: Math.round(price * 100) / 100 };
  });
}

// The pack of a product with this name (not case-sensitive), or null
function findPack(product, name) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return null;
  return (product.packs || []).find((p) => String(p.name).toLowerCase() === wanted) || null;
}

module.exports = { MAX_PACKS, cleanPacks, findPack };
