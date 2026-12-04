const CashClose = require('../models/CashClose');
const Business = require('../models/Business');
const { httpError } = require('../utils/httpError');
const { round2 } = require('../utils/money');
const { logActivity } = require('../utils/audit');
const records = require('../utils/records');

const MAX_AMOUNT = 1e12;
const EXPENSE_LABELS = {
  rent: 'Rent',
  salaries: 'Salaries and wages',
  transport: 'Transport and fuel',
  power: 'Electricity and generator',
  internet: 'Internet and airtime',
  marketing: 'Marketing and ads',
  packaging: 'Packaging and supplies',
  repairs: 'Repairs and maintenance',
  taxes: 'Taxes, fees and licences',
  other: 'Other',
};

function money(n) {
  return `₦${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

function csvCell(value) {
  const text = value === undefined || value === null ? '' : String(value);
  // a cell that starts with = + - @ could run as a formula when opened in a spreadsheet
  const safe = /^[=+\-@]/.test(text) && Number.isNaN(Number(text)) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function csvRows(rows) {
  return `﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

// What the records say should be in the till for one day.
async function dayFigures(businessId, key) {
  const start = records.dayStart(key);
  const end = new Date(start.getTime() + records.DAY);
  const s = await records.summarize(businessId, start, end);
  const cashSales = s.sales.byMethod.cash;
  const cashExpenses = s.expenses.byMethod.cash;
  return {
    cashSales,
    transferSales: s.sales.byMethod.transfer,
    cardSales: s.sales.byMethod.card,
    otherSales: round2(s.sales.byMethod.other + s.sales.unallocated),
    cashExpenses,
    expectedCash: round2(cashSales - cashExpenses),
    revenue: s.sales.revenue,
    creditOutstanding: s.sales.creditOutstanding,
  };
}

function periodPayload(s, range, business) {
  return {
    from: range.fromKey,
    to: range.toKey,
    days: range.days,
    business: { name: business.name, taxId: business.taxId || '', address: business.address || '' },
    sales: s.sales,
    purchases: s.purchases,
    expenses: { ...s.expenses, labels: EXPENSE_LABELS },
    net: s.net,
    months: s.monthsRaw,
    note: 'These figures add up what was recorded in LogBase. They are a record summary, not a tax calculation.',
  };
}

// GET /api/tax/summary?from=YYYY-MM-DD&to=YYYY-MM-DD   (administrator only)
async function getSummary(req, res, next) {
  try {
    const range = records.parseRange(req.query);
    const [business, s] = await Promise.all([
      Business.findById(req.businessId).select('name taxId address').lean(),
      records.summarize(req.businessId, range.start, range.end),
    ]);
    res.json(periodPayload(s, range, business || {}));
  } catch (err) {
    next(err);
  }
}

// GET /api/tax/cash-close?date=YYYY-MM-DD   what the records expect for the day, and the count if one was made
async function getCashClose(req, res, next) {
  try {
    const key = req.query.date ? String(req.query.date) : records.todayKey();
    if (!records.isDayKey(key)) throw httpError(400, 'The date is not a valid date');
    const [figures, closed] = await Promise.all([
      dayFigures(req.businessId, key),
      CashClose.findOne({ business: req.businessId, day: key }).lean(),
    ]);
    res.json({ day: key, ...figures, closed: closed || null });
  } catch (err) {
    next(err);
  }
}

// POST /api/tax/cash-close   body: { date?, countedCash, note? }
async function saveCashClose(req, res, next) {
  try {
    const body = req.body || {};
    const key = body.date ? String(body.date) : records.todayKey();
    if (!records.isDayKey(key)) throw httpError(400, 'The date is not a valid date');
    if (key > records.todayKey()) throw httpError(400, 'You cannot close a day that has not come yet');
    const counted = round2(Number(body.countedCash));
    if (body.countedCash === undefined || body.countedCash === '' || !Number.isFinite(counted) || counted < 0) {
      throw httpError(400, 'Enter the cash you counted (0 or more)');
    }
    if (counted > MAX_AMOUNT) throw httpError(400, 'That amount is too large');
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';

    const figures = await dayFigures(req.businessId, key);
    const difference = round2(counted - figures.expectedCash);
    const existing = await CashClose.findOne({ business: req.businessId, day: key }).select('reclosed').lean();
    const saved = await CashClose.findOneAndUpdate(
      { business: req.businessId, day: key },
      {
        $set: {
          expectedCash: figures.expectedCash,
          countedCash: counted,
          difference,
          cashSales: figures.cashSales,
          transferSales: figures.transferSales,
          cashExpenses: figures.cashExpenses,
          note,
          closedBy: req.user._id,
          closedByName: req.user.name,
          reclosed: existing ? (existing.reclosed || 0) + 1 : 0,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    const verdict = difference === 0 ? 'matched the records' : difference < 0 ? `was ${money(-difference)} short` : `was ${money(difference)} over`;
    logActivity(req, {
      action: 'cash.close',
      summary: `Closed ${key}: counted ${money(counted)}, which ${verdict}`,
      entityType: 'CashClose',
      entityId: saved._id,
      meta: { day: key, expected: figures.expectedCash, counted, difference },
    });
    res.status(existing ? 200 : 201).json({ day: key, ...figures, closed: saved });
  } catch (err) {
    next(err);
  }
}

// GET /api/tax/cash-closes?limit=60   the days closed so far, newest first
async function listCashCloses(req, res, next) {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 60, 1), 400);
    const rows = await CashClose.find({ business: req.businessId }).sort({ day: -1 }).limit(limit).lean();
    res.json({ closes: rows });
  } catch (err) {
    next(err);
  }
}

// GET /api/tax/export?from=&to=   a spreadsheet (CSV) of the period: totals, months, expenses and the days closed
async function exportCsv(req, res, next) {
  try {
    const range = records.parseRange(req.query);
    const [business, s, closes] = await Promise.all([
      Business.findById(req.businessId).select('name taxId address').lean(),
      records.summarize(req.businessId, range.start, range.end),
      CashClose.find({ business: req.businessId, day: { $gte: range.fromKey, $lte: range.toKey } }).sort({ day: 1 }).lean(),
    ]);
    const b = business || {};
    const rows = [
      ['LogBase records summary'],
      ['Business', b.name || ''],
      ['Tax ID', b.taxId || ''],
      ['Period', `${range.fromKey} to ${range.toKey}`],
      ['Note', 'Totals of what was recorded in LogBase. A record summary, not a tax calculation.'],
      [],
      ['Sales'],
      ['Sales recorded', s.sales.revenue],
      ['Money collected', s.sales.collected],
      ['  by cash', s.sales.byMethod.cash],
      ['  by transfer', s.sales.byMethod.transfer],
      ['  by card', s.sales.byMethod.card],
      ['  other or not stated', round2(s.sales.byMethod.other + s.sales.unallocated)],
      ['Still owed by customers', s.sales.creditOutstanding],
      [],
      ['Purchases'],
      ['Stock bought', s.purchases.total],
      ['Delivery fees paid', s.purchases.delivery],
      [],
      ['Expenses'],
      ...Object.entries(s.expenses.byCategory).map(([k, v]) => [EXPENSE_LABELS[k] || k, v]),
      ['Total expenses', s.expenses.total],
      [],
      ['Sales minus purchases and expenses', s.net],
      [],
      ['By month'],
      ['Month', 'Sales recorded', 'Purchases', 'Expenses', 'Sales minus costs'],
      ...s.monthsRaw.map((m) => [m.month, m.revenue, m.purchases, m.expenses, m.net]),
      [],
      ['Daily cash counts'],
      ['Day', 'Expected cash', 'Counted cash', 'Difference', 'Note'],
      ...closes.map((c) => [c.day, c.expectedCash, c.countedCash, c.difference, c.note || '']),
    ];
    logActivity(req, {
      action: 'tax.export',
      summary: `Downloaded the records summary for ${range.fromKey} to ${range.toKey}`,
      entityType: 'Business',
      meta: { from: range.fromKey, to: range.toKey },
    });
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="logbase-records-${range.fromKey}-to-${range.toKey}.csv"`);
    res.send(csvRows(rows));
  } catch (err) {
    next(err);
  }
}

module.exports = { getSummary, getCashClose, saveCashClose, listCashCloses, exportCsv, csvRows, csvCell, dayFigures };
