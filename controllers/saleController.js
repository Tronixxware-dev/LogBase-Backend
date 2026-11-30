const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const Product = require('../models/Product');
const Customer = require('../models/Customer');
const { cloudinary } = require('../config/cloudinary');
const { httpError } = require('../utils/httpError');
const { variantLabel } = require('../utils/variants');
const { productForUser, productsForUser, saleForUser, salesForUser } = require('../utils/staffView');
const { withSellerPhotos, withSellerPhoto } = require('../utils/sellerPhotos');
const { can } = require('../utils/permissions');
const { logActivity } = require('../utils/audit');
const { notifyOwners, checkLowStock } = require('../utils/notifications');
const SaleReturn = require('../models/SaleReturn');
const { returnsForUser } = require('../utils/staffView');
const { cleanSerialList, readWarrantyMonths, addMonths } = require('../utils/serials');
const { claimForSale, undoClaim } = require('../utils/serialUnits');
const { readTradeIn, swapAmounts } = require('../utils/swap');
const { resolveShop, takeStock, takenRecord, restoreTaken, quantityInShop, applyShopFilter } = require('../utils/shopStock');
const { findPack } = require('../utils/packs');

// Everyone with "See all sales" / "See insights" sees every sale; anyone else only the ones they recorded.
function seesAllSales(req) {
  return can(req.user, 'viewAllSales', 'viewInsights');
}

function money(n) {
  return `₦${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const MAX_SALE_PHOTOS = 8;
const DEFAULT_LIST = 5000;
const MAX_LIST = 20000;

// "Are you paying for the delivery?" Yes means the business pays and the amount is required.
// No (or not answered) means the customer pays, so there is no delivery cost to record.
function readDelivery(body) {
  const paidByUs = body.deliveryPaidByUs === true || body.deliveryPaidByUs === 'true';
  if (!paidByUs) return { deliveryPaidByUs: false, deliveryCost: 0 };

  const cost = Number(body.deliveryCost);
  if (body.deliveryCost == null || body.deliveryCost === '' || !Number.isFinite(cost) || cost <= 0) {
    throw httpError(400, 'Enter how much you paid for the delivery');
  }
  return { deliveryPaidByUs: true, deliveryCost: cost };
}

// A sale sent with photos arrives as multipart form data with the sale itself in a JSON `payload` field.
// A sale sent without photos is plain JSON.
const PAY_METHODS = ['cash', 'transfer', 'card', 'other'];

// A payment made with several methods: body.payments = [{ method, amount }, ...].
// Returns null when it is not a split. The same method listed twice is added together.
function readPayments(body) {
  if (body.payments == null || body.payments === '') return null;
  if (!Array.isArray(body.payments)) throw httpError(400, 'The payment parts could not be read');
  if (body.payments.length > 6) throw httpError(400, 'A payment can have at most 6 parts.');
  const byMethod = new Map();
  for (const part of body.payments) {
    const method = part && part.method;
    const amount = Math.round(Number(part && part.amount) * 100) / 100;
    if (!PAY_METHODS.includes(method)) throw httpError(400, 'Choose how each part was paid: cash, transfer, card or other');
    if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, 'Each part of the payment must be more than 0');
    byMethod.set(method, Math.round(((byMethod.get(method) || 0) + amount) * 100) / 100);
  }
  if (byMethod.size === 0) return null;
  return Array.from(byMethod, ([method, amount]) => ({ method, amount }));
}

function readBody(req) {
  if (typeof req.body?.payload !== 'string') return req.body || {};
  try {
    return JSON.parse(req.body.payload);
  } catch {
    throw httpError(400, 'The sale data could not be read');
  }
}

async function listSales(req, res, next) {
  try {
    const filter = { business: req.businessId };
    if (!seesAllSales(req)) filter.recordedBy = req.user._id;
    // ?shop=<store id> (or "main") shows only the sales made from that store; leave it out for every store
    await applyShopFilter(req, filter);

    // ?from=YYYY-MM-DD and ?to=YYYY-MM-DD narrow the list to a period
    const range = {};
    const from = req.query.from ? new Date(String(req.query.from)) : null;
    const to = req.query.to ? new Date(String(req.query.to)) : null;
    if (from && !Number.isNaN(from.getTime())) range.$gte = from;
    if (to && !Number.isNaN(to.getTime())) range.$lte = to;
    if (Object.keys(range).length > 0) filter.date = range;

    // A busy business can have tens of thousands of sales: one request never loads more than the newest LIMIT of them
    // (5000 unless ?limit= asks for another number, never above 20000), so many people opening pages at once cannot exhaust the server.
    const asked = Number.parseInt(String(req.query.limit || ''), 10);
    const limit = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_LIST) : DEFAULT_LIST;

    const sales = await Sale.find(filter)
      .populate('product', 'name sku images')
      .populate('customer', 'name')
      .sort({ date: -1, createdAt: -1 })
      .limit(limit + 1)
      .lean();
    const truncated = sales.length > limit;
    if (truncated) sales.pop();
    res.json({ sales: salesForUser(req, await withSellerPhotos(req.businessId, sales)), truncated });
  } catch (err) {
    next(err);
  }
}

// Reads one line of a sale from the request and checks it against the product's stock.
async function prepareLine(businessId, raw, position, shop) {
  let qty = Number(raw.quantity);
  let price = Number(raw.unitPrice);
  const label = `Item ${position}`;

  if (!raw.product || !Number.isFinite(qty) || qty <= 0 || raw.unitPrice == null || raw.unitPrice === '' || !Number.isFinite(price) || price < 0) {
    throw httpError(400, `${label}: product, quantity and unit price are required`);
  }

  const product = await Product.findOne({ _id: raw.product, business: businessId, isActive: true });
  if (!product) throw httpError(404, `${label}: product not found`);

  // Sold by the pack (carton, bag...)? Then quantity and unitPrice are per pack: stock is taken in pieces, the total is packs x pack price.
  let pack = null;
  if (raw.pack !== undefined && raw.pack !== null && String(raw.pack).trim() !== '') {
    pack = findPack(product, raw.pack);
    if (!pack) throw httpError(400, `${label}: ${product.name} is not sold by the ${String(raw.pack).trim()}`);
    if (product.tracksSerials) throw httpError(400, `${label}: ${product.name} is tracked by IMEI / serial number, so it is sold one unit at a time`);
    if (!Number.isInteger(qty)) throw httpError(400, `${label}: the number of ${pack.name}s must be a whole number`);
  }
  const packQty = pack ? qty : 0;
  const packPrice = pack ? price : 0;
  if (pack) {
    qty = packQty * pack.unitsPerPack;
    price = packPrice / pack.unitsPerPack;
  }

  // Products with colours / sizes must say which one was sold.
  let variant = null;
  if (product.variants.length > 0) {
    if (!raw.variant) throw httpError(400, `${label}: choose which colour / size of ${product.name} was sold`);
    variant = product.variants.id(raw.variant);
    if (!variant) throw httpError(404, `${label}: colour / size not found`);
  } else if (raw.variant) {
    throw httpError(400, `${label}: ${product.name} has no colours / sizes`);
  }

  // what the store the sale is made from holds (the whole business when it has one store)
  const available = await quantityInShop(businessId, product, variant, shop);
  if (available < qty) {
    const what = variant ? `${product.name} (${variantLabel(variant)})` : product.name;
    throw httpError(400, `Not enough stock for ${what}. Only ${available} left${pack ? ` (${available} pieces)` : ''}.`);
  }

  // Tracked products (phones, laptops...): the sale must name every unit by its IMEI / serial number.
  let serials = [];
  if (product.tracksSerials) {
    if (!Number.isInteger(qty)) throw httpError(400, `${label}: ${product.name} is sold one unit at a time (whole numbers only)`);
    serials = cleanSerialList(raw.serials, label);
    if (serials.length !== qty) {
      throw httpError(400, `${label}: enter the IMEI / serial number of each unit of ${product.name}. You are selling ${qty} but entered ${serials.length}.`);
    }
  } else if (cleanSerialList(raw.serials, label).length > 0) {
    throw httpError(400, `${label}: ${product.name} is not tracked by IMEI / serial number. Turn that on in the product first.`);
  }

  const warrantyMonths = readWarrantyMonths(raw.warrantyMonths, product.warrantyMonths, label);

  const totalAmount = pack ? Math.round(packQty * packPrice * 100) / 100 : qty * price;
  return {
    product,
    variant,
    qty,
    price,
    totalAmount,
    serials,
    warrantyMonths,
    packName: pack ? pack.name : undefined,
    packSize: pack ? pack.unitsPerPack : undefined,
    packQuantity: pack ? packQty : undefined,
    packPrice: pack ? packPrice : undefined,
  };
}

// The id the app gave this sale (see Sale.clientId). Optional: older versions of the app do not send one.
function readClientId(body) {
  if (body.clientId == null || body.clientId === '') return null;
  if (typeof body.clientId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.clientId)) {
    throw httpError(400, 'The sale id is not valid');
  }
  return body.clientId;
}

// A sale with this id that is already recorded (by this same person), as the lines that were saved.
async function findRecorded(req, clientId) {
  if (!clientId) return null;
  const first = await Sale.findOne({ business: req.businessId, clientId });
  if (!first) return null;
  if (String(first.recordedBy) !== String(req.user._id)) throw httpError(409, 'This sale id was already used.');
  const sales = first.saleGroup ? await Sale.find({ business: req.businessId, saleGroup: first.saleGroup }).sort({ createdAt: 1, _id: 1 }) : [first];
  // the line that carries the id is always the first one
  return [first, ...sales.filter((s) => String(s._id) !== String(first._id))];
}

function sendRecorded(req, res, sales) {
  res.status(200).json({ duplicate: true, sale: saleForUser(req, sales[0]), sales: salesForUser(req, sales) });
}

// Records one sale. A customer buying several colours (or items) at once sends them as `items`;
// each one is saved as its own sale line, tied together by a shared saleGroup id.
// The older single-item shape (product / variant / quantity / unitPrice) still works.
async function createSale(req, res, next) {
  const taken = []; // stock already removed, remembered so it can be put back if anything fails
  const claimed = []; // serial units already given to this sale, remembered so they can be freed again
  let groupId = null;
  const files = req.files || []; // photos already uploaded by multer; removed again if the sale fails
  let clientId = null;
  let shop = null;

  try {
    const body = readBody(req);
    if (files.length > MAX_SALE_PHOTOS) throw httpError(400, `A sale can have at most ${MAX_SALE_PHOTOS} photos.`);

    // The same sale sent again (a lost answer, or one recorded offline) is not recorded twice.
    clientId = readClientId(body);
    const already = await findRecorded(req, clientId);
    if (already) {
      await Promise.all(files.map((f) => cloudinary.uploader.destroy(f.filename).catch(() => {}))); // its photos are saved already
      return sendRecorded(req, res, already);
    }

    const { customer: customerId, customerName, amountPaid, date } = body;
    // one method, or several (cash + transfer ...). With several, the sale's method is 'split' and the parts are kept on its first line.
    let splitParts = readPayments(body);
    if (splitParts && splitParts.length === 1) {
      body.paymentMethod = splitParts[0].method;
      body.amountPaid = splitParts[0].amount;
      splitParts = null;
    }
    const paymentMethod = splitParts ? 'split' : body.paymentMethod;

    // the store the stock comes out of: the one named in the sale (a sale recorded offline names it), else the one the person is working in
    shop = await resolveShop(req, body.shop, { strict: true });

    const rawItems =
      Array.isArray(body.items) && body.items.length > 0
        ? body.items
        : [
            {
              product: body.product,
              variant: body.variant,
              quantity: body.quantity,
              unitPrice: body.unitPrice,
              pack: body.pack,
              serials: body.serials,
              warrantyMonths: body.warrantyMonths,
            },
          ];

    if (rawItems.length > 50) throw httpError(400, 'A sale can have at most 50 items.');

    // An item swap: the customer hands in an old item that is taken off the price of the new one.
    // It is one new item per swap, and `amountPaid` then means the cash the customer paid towards the top-up.
    const tradeIn = readTradeIn(body);
    if (tradeIn && rawItems.length !== 1) throw httpError(400, 'An item swap is for one new item. Record other items as a separate sale.');
    if (tradeIn && splitParts) throw httpError(400, 'An item swap is paid with one method.');

    const lines = [];
    const seen = new Set();
    for (let i = 0; i < rawItems.length; i += 1) {
      const line = await prepareLine(req.businessId, rawItems[i] || {}, i + 1, shop);
      const key = `${line.product._id}|${line.variant ? line.variant._id : ''}|${line.packName || ''}`;
      if (seen.has(key)) {
        const what = line.variant ? `${line.product.name} (${variantLabel(line.variant)})` : line.product.name;
        throw httpError(400, `${what} is listed twice. Add its quantities together in one item.`);
      }
      seen.add(key);
      lines.push(line);
    }

    // the same IMEI cannot be on two lines of one sale
    const serialSeen = new Set();
    for (const line of lines) {
      for (const serial of line.serials) {
        if (serialSeen.has(serial)) throw httpError(400, `${serial} is listed twice in this sale`);
        serialSeen.add(serial);
      }
    }

    const grandTotal = lines.reduce((sum, l) => sum + l.totalAmount, 0);
    let paid;
    let swap = null;
    if (tradeIn) {
      // the old item's value counts as paid; the customer pays the rest (the top-up) in cash, transfer or card
      swap = swapAmounts(grandTotal, tradeIn.value, amountPaid);
      paid = swap.paid;
    } else if (splitParts) {
      // paid with more than one method: what was paid is the parts added together
      paid = Math.round(splitParts.reduce((sum, part) => sum + part.amount, 0) * 100) / 100;
      if (paid > grandTotal + 0.005) throw httpError(400, 'The payment parts add up to more than the total of the sale.');
      paid = Math.min(paid, grandTotal);
    } else {
      const given = body.amountPaid;
      paid = given == null || given === '' ? grandTotal : Number(given);
      if (!Number.isFinite(paid) || paid < 0) throw httpError(400, 'amountPaid must be 0 or more');
      paid = Math.min(paid, grandTotal);
    }

    const delivery = readDelivery(body);

    // Every sale needs a customer, and every customer needs a phone number.
    if (!customerId) throw httpError(400, "The customer's phone number is required to record a sale");
    const customer = await Customer.findOne({ _id: customerId, business: req.businessId });
    if (!customer) throw httpError(404, 'Customer not found');
    if (!clean(customer.phone)) {
      throw httpError(400, 'This customer has no phone number. Add their phone number on the Customers page first.');
    }

    let saleDate = new Date();
    if (date) {
      const parsed = new Date(date);
      if (Number.isNaN(parsed.getTime())) throw httpError(400, 'Invalid date');
      saleDate = parsed;
    }

    // Take the stock atomically so two sales at the same moment cannot sell the same last item.
    const updatedProducts = new Map();
    for (const line of lines) {
      const { product, variant, qty } = line;
      const what = variant ? `${product.name} (${variantLabel(variant)})` : product.name;
      const updated = await takeStock({
        businessId: req.businessId,
        product,
        variant,
        qty,
        shop,
        notEnough: `Not enough stock for ${what}. Someone may have just sold the last items.`,
      });
      taken.push(takenRecord(product, variant, qty, shop));
      updatedProducts.set(String(product._id), updated);
    }

    if (lines.length > 1) groupId = new mongoose.Types.ObjectId();

    // Give each tracked unit to this sale (one at a time, so the same IMEI can never be sold twice).
    // The ids of the sale lines are made now so the units can point at them.
    for (const line of lines) line.saleId = new mongoose.Types.ObjectId();
    for (const line of lines) {
      if (line.serials.length === 0) continue;
      line.warrantyEndsAt = line.warrantyMonths > 0 ? addMonths(saleDate, line.warrantyMonths) : undefined;
      await claimForSale({
        businessId: req.businessId,
        product: line.product,
        variant: line.variant,
        variantText: line.variant ? variantLabel(line.variant) : undefined,
        shopId: shop.id,
        serials: line.serials,
        saleId: line.saleId,
        saleGroup: groupId,
        customer: customer._id,
        customerName: clean(customerName) || customer.name,
        soldAt: saleDate,
        soldBy: req.user._id,
        warrantyMonths: line.warrantyMonths,
        warrantyEndsAt: line.warrantyEndsAt,
        claimed,
      });
    }

    // Share the money paid across the lines in order.
    let remaining = paid;
    const photos = files.map((file) => ({ url: file.path, publicId: file.filename }));
    const docs = lines.map((line, index) => {
      const linePaid = Math.min(remaining, line.totalAmount);
      remaining -= linePaid;
      if (line.serials.length === 0) line.warrantyEndsAt = line.warrantyMonths > 0 ? addMonths(saleDate, line.warrantyMonths) : undefined;
      return {
        _id: line.saleId,
        business: req.businessId,
        saleGroup: groupId || undefined,
        product: line.product._id,
        variant: line.variant ? line.variant._id : undefined,
        variantLabel: line.variant ? variantLabel(line.variant) : undefined,
        shop: shop.id || undefined,
        shopName: shop.name,
        customer: customer ? customer._id : undefined,
        customerName: clean(customerName) || (customer ? customer.name : ''),
        // every sale carries the name of the person who is signed in and recorded it
        sellerName: req.user.name,
        quantity: line.qty,
        serials: line.serials,
        warrantyMonths: line.warrantyMonths,
        warrantyEndsAt: line.warrantyEndsAt,
        unitPrice: line.price,
        packName: line.packName,
        packSize: line.packSize,
        packQuantity: line.packQuantity,
        packPrice: line.packPrice,
        totalAmount: line.totalAmount,
        amountPaid: linePaid,
        paymentStatus: linePaid >= line.totalAmount ? 'paid' : linePaid > 0 ? 'partial' : 'credit',
        paymentMethod,
        payments: index === 0 && splitParts ? splitParts : undefined,
        date: saleDate,
        // with several items, the delivery fee and the photos are kept on the first one
        deliveryPaidByUs: index === 0 ? delivery.deliveryPaidByUs : false,
        deliveryCost: index === 0 ? delivery.deliveryCost : 0,
        images: index === 0 ? photos : [],
        tradeIn:
          index === 0 && tradeIn
            ? { ...tradeIn, creditApplied: swap.credit, cashTopUp: swap.cash, refundGiven: swap.refund }
            : undefined,
        clientId: index === 0 && clientId ? clientId : undefined,
        recordedBy: req.user._id,
      };
    });

    const sales = await Sale.insertMany(docs);
    taken.length = 0; // saved successfully, nothing to put back
    claimed.length = 0; // the units now belong to the saved sale lines
    groupId = null;

    if (customer && paid < grandTotal) {
      await Customer.updateOne({ _id: customer._id }, { $inc: { balance: grandTotal - paid } });
    }

    const what = lines.length === 1 ? `${lines[0].qty} × ${lines[0].product.name}` : `${lines.length} items`;
    if (tradeIn) {
      logActivity(req, {
        action: 'swap.create',
        summary: `Item swap for ${clean(customerName) || customer.name}: handed in ${tradeIn.description} (${money(tradeIn.value)}) and took ${what} (${money(grandTotal)}). ${
          swap.refund > 0 ? `Gave back ${money(swap.refund)}.` : `Top-up ${money(swap.due)}${swap.cash < swap.due ? `, ${money(swap.due - swap.cash)} still owed` : ' paid'}.`
        }`,
        entityType: 'Sale',
        entityId: sales[0]._id,
        meta: { total: grandTotal, tradeInValue: tradeIn.value, topUp: swap.due, cashPaid: swap.cash, refund: swap.refund },
      });
    } else {
      logActivity(req, {
        action: 'sale.create',
        summary: `Recorded a sale of ${money(grandTotal)} (${what}) to ${clean(customerName) || customer.name}${paid < grandTotal ? `, ${money(grandTotal - paid)} still owed` : ''}`,
        entityType: 'Sale',
        entityId: sales[0]._id,
        meta: { total: grandTotal, paid, items: lines.length },
      });
    }

    // alerts for the administrator (never blocks the sale)
    if (req.user.role !== 'owner' && !req.approvedBy && paid < grandTotal && !tradeIn) {
      notifyOwners(
        req.businessId,
        { type: 'creditSale', title: `${req.user.name} recorded a sale on credit`, body: `${money(grandTotal)} to ${clean(customerName) || customer.name}, ${money(grandTotal - paid)} still owed.`, link: `/dashboard/sales/${sales[0]._id}` },
        { exceptUserId: req.user._id }
      );
    }
    const sold = new Map();
    for (const line of lines) sold.set(String(line.product._id), (sold.get(String(line.product._id)) || 0) + line.qty);
    for (const [id, qty] of sold) {
      const now = updatedProducts.get(id);
      if (now) checkLowStock(req.businessId, { productId: now._id, name: now.name, before: now.quantity + qty, after: now.quantity, level: now.reorderThreshold });
    }

    res.status(201).json({
      sale: saleForUser(req, sales[0]), // photos are attached to the first line
      sales: salesForUser(req, sales),
      products: productsForUser(req, Array.from(updatedProducts.values())),
      product: productForUser(req, updatedProducts.get(String(lines[0].product._id))),
    });
  } catch (err) {
    if (groupId) await Sale.deleteMany({ saleGroup: groupId }).catch(() => {});
    await undoClaim(req.businessId, claimed);
    // the sale was not recorded, so its photos must not pile up in Cloudinary
    await Promise.all(files.map((f) => cloudinary.uploader.destroy(f.filename).catch(() => {})));
    for (const t of taken) await restoreTaken(req.businessId, t);
    // Two copies of the same sale arrived at the same moment, and the other copy got there first: its stock or IMEI
    // numbers are why this one failed, and its sale is about to be saved. Look for it for a moment instead of
    // telling the person their sale failed. (Only for the kinds of failure a clash can cause.)
    if (clientId && (err.statusCode === 400 || err.statusCode === 409 || err.code === 11000)) {
      try {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const winner = await findRecorded(req, clientId);
          if (winner) return sendRecorded(req, res, winner);
          if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 250));
        }
      } catch (lookupErr) {
        // fall through to the original error
      }
    }
    next(err);
  }
}

async function getSale(req, res, next) {
  try {
    const filter = { _id: req.params.id, business: req.businessId };
    if (!seesAllSales(req)) filter.recordedBy = req.user._id;

    const sale = await Sale.findOne(filter)
      .populate('product', 'name sku')
      .populate('customer', 'name phone address');
    if (!sale) throw httpError(404, 'Sale not found');

    // Every line of the same sale (this one included), oldest first. The first line holds the photos.
    let group = [];
    if (sale.saleGroup) {
      group = await Sale.find({ business: req.businessId, saleGroup: sale.saleGroup })
        .populate('product', 'name sku')
        .sort({ _id: 1 });
    }

    // returns made on any line of this sale
    const lineIds = (group.length > 0 ? group : [sale]).map((l) => l._id);
    const returns = await SaleReturn.find({ business: req.businessId, sales: { $in: lineIds } }).sort({ date: -1, createdAt: -1 });

    res.json({
      sale: saleForUser(req, await withSellerPhoto(req.businessId, sale)),
      group: salesForUser(req, await withSellerPhotos(req.businessId, group)),
      returns: returnsForUser(req, returns),
    });
  } catch (err) {
    next(err);
  }
}

module.exports = { listSales, getSale, createSale };
