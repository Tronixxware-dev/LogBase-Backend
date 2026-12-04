// Totals of what a business recorded over a period: sales, what was collected and how (cash, transfer...),
// purchases, expenses. Used by the tax summary, the daily cash close and the Business Record Report.
// Days are Nigerian days (UTC+1), so "today" means today in Lagos whatever the server's clock says.

const Sale = require('../models/Sale');
const Purchase = require('../models/Purchase');
const Expense = require('../models/Expense');
const User = require('../models/User');
const { httpError } = require('./httpError');
const { round2 } = require('./money');

const DAY = 24 * 60 * 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const METHODS = ['cash', 'transfer', 'card', 'other'];
const MAX_DAYS = 3660;

const KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDayKey(value) {
  if (!KEY_RE.test(String(value))) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === String(value);
}

// the start of a Lagos day
function dayStart(key) {
  return new Date(new Date(`${key}T00:00:00.000Z`).getTime() - LAGOS_OFFSET_MS);
}

function lagosDayKey(date) {
  return new Date(new Date(date).getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

function lagosMonthKey(date) {
  return lagosDayKey(date).slice(0, 7);
}

function todayKey(now = Date.now()) {
  return lagosDayKey(new Date(now));
}

// from / to are day keys (both days included). Returns the period as dates: [start, end) and the keys.
function parseRange(query, now = Date.now()) {
  const today = todayKey(now);
  let fromKey = query && query.from ? String(query.from) : `${today.slice(0, 8)}01`;
  let toKey = query && query.to ? String(query.to) : today;
  if (!isDayKey(fromKey)) throw httpError(400, 'The start date is not a valid date');
  if (!isDayKey(toKey)) throw httpError(400, 'The end date is not a valid date');
  if (fromKey > toKey) throw httpError(400, 'The start date must come before the end date');
  const start = dayStart(fromKey);
  const end = new Date(dayStart(toKey).getTime() + DAY);
  const days = Math.round((end - start) / DAY);
  if (days > MAX_DAYS) throw httpError(400, 'Choose a period of at most 10 years');
  return { fromKey, toKey, start, end, days };
}

// How much of a sale line was paid by each method. A sale paid with more than one method keeps its parts on its first line.
function addSaleMethods(into, line) {
  const paid = Number(line.amountPaid) || 0;
  if (line.paymentMethod === 'split') {
    if (Array.isArray(line.payments)) {
      for (const part of line.payments) {
        const m = METHODS.includes(part.method) ? part.method : 'other';
        into[m] = round2(into[m] + (Number(part.amount) || 0));
      }
    }
    return;
  }
  const m = METHODS.includes(line.paymentMethod) ? line.paymentMethod : 'other';
  into[m] = round2(into[m] + paid);
}

function emptyMethods() {
  return { cash: 0, transfer: 0, card: 0, other: 0 };
}

// Adds up everything the business recorded between start (included) and end (not included).
async function summarize(businessId, start, end) {
  const salesFilter = { business: businessId, date: { $gte: start, $lt: end } };
  const sales = {
    lines: 0,
    revenue: 0,
    collected: 0,
    creditOutstanding: 0,
    byMethod: emptyMethods(),
    unitsSold: 0,
  };
  const days = new Map(); // day key -> { revenue, collected, cash }
  const months = new Map(); // month key -> { revenue, purchases, expenses }
  const recorders = new Map(); // user id -> lines
  const bump = (map, key, field, amount) => {
    const row = map.get(key) || { revenue: 0, collected: 0, cash: 0, purchases: 0, expenses: 0 };
    row[field] = round2(row[field] + amount);
    map.set(key, row);
  };

  const saleCursor = Sale.find(salesFilter)
    .select('date totalAmount amountPaid paymentMethod payments quantity recordedBy')
    .lean()
    .cursor();
  for await (const line of saleCursor) {
    const total = Number(line.totalAmount) || 0;
    const paid = Number(line.amountPaid) || 0;
    sales.lines += 1;
    sales.revenue = round2(sales.revenue + total);
    sales.collected = round2(sales.collected + paid);
    sales.creditOutstanding = round2(sales.creditOutstanding + Math.max(total - paid, 0));
    sales.unitsSold += Number(line.quantity) || 0;
    const parts = emptyMethods();
    addSaleMethods(parts, line);
    for (const m of METHODS) sales.byMethod[m] = round2(sales.byMethod[m] + parts[m]);
    const dayKey = lagosDayKey(line.date);
    bump(days, dayKey, 'revenue', total);
    bump(days, dayKey, 'collected', paid);
    bump(days, dayKey, 'cash', parts.cash);
    bump(months, lagosMonthKey(line.date), 'revenue', total);
    if (line.recordedBy) {
      const id = String(line.recordedBy);
      recorders.set(id, (recorders.get(id) || 0) + 1);
    }
  }
  const knownMethods = round2(METHODS.reduce((s, m) => s + sales.byMethod[m], 0));
  const unallocated = round2(Math.max(sales.collected - knownMethods, 0));

  const purchases = { total: 0, delivery: 0, lines: 0 };
  const purchaseCursor = Purchase.find({ business: businessId, date: { $gte: start, $lt: end } })
    .select('date totalCost deliveryCost')
    .lean()
    .cursor();
  for await (const p of purchaseCursor) {
    purchases.lines += 1;
    purchases.total = round2(purchases.total + (Number(p.totalCost) || 0));
    purchases.delivery = round2(purchases.delivery + (Number(p.deliveryCost) || 0));
    bump(months, lagosMonthKey(p.date), 'purchases', (Number(p.totalCost) || 0) + (Number(p.deliveryCost) || 0));
  }

  const expenses = { total: 0, byCategory: {}, byMethod: emptyMethods(), count: 0 };
  const expenseCursor = Expense.find({ business: businessId, date: { $gte: start, $lt: end } })
    .select('date amount category paymentMethod')
    .lean()
    .cursor();
  for await (const e of expenseCursor) {
    const amount = Number(e.amount) || 0;
    expenses.count += 1;
    expenses.total = round2(expenses.total + amount);
    expenses.byCategory[e.category] = round2((expenses.byCategory[e.category] || 0) + amount);
    const m = METHODS.includes(e.paymentMethod) ? e.paymentMethod : 'cash';
    expenses.byMethod[m] = round2(expenses.byMethod[m] + amount);
    bump(months, lagosMonthKey(e.date), 'expenses', amount);
  }

  const outflow = round2(purchases.total + purchases.delivery + expenses.total);
  const cashShare = knownMethods > 0 ? Math.round((sales.byMethod.cash / knownMethods) * 100) : null;

  return {
    sales: { ...sales, unallocated, cashShare },
    purchases,
    expenses: { ...expenses, byCategory: expenses.byCategory },
    // sales minus what was bought and spent: a record summary, not a tax calculation
    net: round2(sales.revenue - outflow),
    daysWithSales: days.size,
    monthsRaw: [...months.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([month, v]) => ({
      month,
      revenue: v.revenue,
      purchases: v.purchases,
      expenses: v.expenses,
      net: round2(v.revenue - v.purchases - v.expenses),
    })),
    recorders: [...recorders.entries()].map(([user, lines]) => ({ user, lines })),
  };
}

// The share of sale entries typed in by the owner (the rest were entered by staff), and how many people entered sales.
async function recorderStats(businessId, recorders) {
  const owner = await User.findOne({ business: businessId, role: 'owner' }).select('_id').lean();
  const total = recorders.reduce((s, r) => s + r.lines, 0);
  const ownerLines = owner ? recorders.filter((r) => String(r.user) === String(owner._id)).reduce((s, r) => s + r.lines, 0) : 0;
  return {
    people: recorders.length,
    ownerShare: total > 0 ? Math.round((ownerLines / total) * 100) : null,
  };
}

module.exports = {
  DAY,
  METHODS,
  isDayKey,
  dayStart,
  lagosDayKey,
  lagosMonthKey,
  todayKey,
  parseRange,
  summarize,
  recorderStats,
  addSaleMethods,
  emptyMethods,
};
