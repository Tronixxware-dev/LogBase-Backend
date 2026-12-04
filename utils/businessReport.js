// The Business Record Report: one page that shows how a business trades, built only from what it recorded.
// It never contains customer names, phone numbers, product names or staff names.

const Sale = require('../models/Sale');
const Business = require('../models/Business');
const CashClose = require('../models/CashClose');
const records = require('./records');
const { round2 } = require('./money');

const MAX_MONTHS = 36;

// default: the last 12 months, ending today
function defaultRange(now = Date.now()) {
  const today = records.todayKey(now);
  const d = new Date(`${today}T00:00:00.000Z`);
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  d.setUTCDate(d.getUTCDate() + 1);
  return { from: d.toISOString().slice(0, 10), to: today };
}

function parseReportRange(query, now = Date.now()) {
  const base = defaultRange(now);
  const range = records.parseRange({ from: (query && query.from) || base.from, to: (query && query.to) || base.to }, now);
  if (range.days > MAX_MONTHS * 31) throw require('./httpError').httpError(400, 'Choose a period of at most 3 years');
  return range;
}

function percent(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 100) : null;
}

// months with their figures, filling months that had no records with zeros so a gap is visible
function fillMonths(rows, fromKey, toKey) {
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const out = [];
  const cursor = new Date(`${fromKey.slice(0, 7)}-01T00:00:00.000Z`);
  const last = toKey.slice(0, 7);
  while (cursor.toISOString().slice(0, 7) <= last && out.length < MAX_MONTHS + 2) {
    const key = cursor.toISOString().slice(0, 7);
    out.push(byMonth.get(key) || { month: key, revenue: 0, purchases: 0, expenses: 0, net: 0 });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return out;
}

async function buildReport(businessId, range, { includeTaxId = false, now = Date.now() } = {}) {
  const [business, s, distinct, first, closes] = await Promise.all([
    Business.findById(businessId).select('name address businessType taxId createdAt').lean(),
    records.summarize(businessId, range.start, range.end),
    Sale.distinct('customer', { business: businessId, date: { $gte: range.start, $lt: range.end }, customer: { $ne: null } }),
    Sale.findOne({ business: businessId }).sort({ date: 1 }).select('date').lean(),
    CashClose.find({ business: businessId, day: { $gte: range.fromKey, $lte: range.toKey } }).select('difference expectedCash').lean(),
  ]);
  const people = await records.recorderStats(businessId, s.recorders);
  const months = fillMonths(s.monthsRaw, range.fromKey, range.toKey);
  const activeMonths = months.filter((m) => m.revenue > 0).length;
  const total = s.sales.revenue;
  const collected = s.sales.collected;
  const known = round2(records.METHODS.reduce((sum, m) => sum + s.sales.byMethod[m], 0));
  const b = business || {};

  const half = Math.floor(months.length / 2);
  let trend = null;
  if (months.length >= 4) {
    const early = months.slice(0, half).reduce((sum, m) => sum + m.revenue, 0) / half;
    const late = months.slice(half).reduce((sum, m) => sum + m.revenue, 0) / (months.length - half);
    trend = early > 0 ? Math.round(((late - early) / early) * 100) : null;
  }

  return {
    generatedAt: new Date(now).toISOString(),
    period: { from: range.fromKey, to: range.toKey, days: range.days },
    business: {
      name: b.name || '',
      address: b.address || '',
      type: b.businessType || '',
      taxId: includeTaxId ? b.taxId || '' : '',
      usingLogBaseSince: first ? first.date.toISOString().slice(0, 10) : null,
    },
    trading: {
      salesRecorded: total,
      averageMonthlySales: activeMonths > 0 ? round2(total / activeMonths) : 0,
      monthsWithSales: activeMonths,
      monthsInPeriod: months.length,
      daysWithSales: s.daysWithSales,
      saleEntries: s.sales.lines,
      customersServed: distinct.length,
      trendPercent: trend, // sales in the later half of the period against the earlier half
    },
    money: {
      collected,
      collectedPercent: percent(collected, total),
      cash: s.sales.byMethod.cash,
      transfer: s.sales.byMethod.transfer,
      card: s.sales.byMethod.card,
      other: round2(s.sales.byMethod.other + s.sales.unallocated),
      cashPercent: known > 0 ? percent(s.sales.byMethod.cash, known) : null,
      owedByCustomers: s.sales.creditOutstanding,
      owedPercent: percent(s.sales.creditOutstanding, total),
    },
    costs: {
      stockBought: round2(s.purchases.total + s.purchases.delivery),
      expenses: s.expenses.total,
      expensesByCategory: s.expenses.byCategory,
      salesMinusCosts: s.net,
    },
    months,
    discipline: {
      // how steadily the business wrote its records down
      daysWithSalesPercent: percent(s.daysWithSales, range.days),
      peopleRecording: people.people,
      ownerEnteredPercent: people.ownerShare,
      cashCountsDone: closes.length,
      cashCountsMatched: closes.filter((c) => Math.abs(c.difference) < 0.5).length,
    },
    note:
      'Built from the sales, purchases and expenses this business recorded in LogBase. It is a record of how the business trades, ' +
      'not an audit, a credit score or a tax calculation. The business owner chose to share it.',
  };
}

module.exports = { buildReport, parseReportRange, defaultRange, fillMonths, MAX_MONTHS };
