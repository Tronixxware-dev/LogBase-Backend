const mongoose = require('mongoose');
const Policy = require('../models/Policy');
const Claim = require('../models/Claim');
const Customer = require('../models/Customer');
const Business = require('../models/Business');
const { cloudinary } = require('../config/cloudinary');
const { httpError } = require('../utils/httpError');
const { round2 } = require('../utils/money');
const { logActivity } = require('../utils/audit');
const records = require('../utils/records');

const MAX_AMOUNT = 1e12;
const CLAIM_STATUSES = ['reported', 'submitted', 'in_review', 'approved', 'paid', 'rejected', 'closed'];
const CLAIM_LABELS = {
  reported: 'Reported',
  submitted: 'Sent to the insurer',
  in_review: 'Being reviewed',
  approved: 'Approved',
  paid: 'Paid',
  rejected: 'Rejected',
  closed: 'Closed',
};
const OPEN_CLAIM = ['reported', 'submitted', 'in_review', 'approved'];

function clean(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function isId(value) {
  return mongoose.isValidObjectId(value) && String(value).length === 24;
}

function money(n) {
  return `₦${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

// "2026-10-05" means that day everywhere: kept at midday UTC.
function parseDay(value, label, required = true) {
  if (value === undefined || value === null || value === '') {
    if (required) throw httpError(400, `${label} is required`);
    return null;
  }
  const text = String(value);
  if (!records.isDayKey(text.slice(0, 10)) || text.length < 10) throw httpError(400, `${label} is not a valid date`);
  return new Date(`${text.slice(0, 10)}T12:00:00.000Z`);
}

function dayKey(date) {
  return new Date(date).toISOString().slice(0, 10);
}

function daysBetween(fromKey, toKey) {
  return Math.round((new Date(`${toKey}T00:00:00Z`) - new Date(`${fromKey}T00:00:00Z`)) / records.DAY);
}

function readMoney(value, label) {
  if (value === undefined || value === null || value === '') return 0;
  const n = round2(Number(value));
  if (!Number.isFinite(n) || n < 0) throw httpError(400, `${label} must be 0 or more`);
  if (n > MAX_AMOUNT) throw httpError(400, `${label} is too large`);
  return n;
}

// Where a policy stands today: 'expired' is worked out from the end date, it is not stored.
function stateOf(policy, today = records.todayKey()) {
  if (policy.status === 'cancelled') return 'cancelled';
  if (policy.status === 'renewed') return 'renewed';
  const left = daysBetween(today, dayKey(policy.endDate));
  if (left < 0) return 'expired';
  return left <= 30 ? 'due' : 'active';
}

function shape(policy, today) {
  const p = policy.toObject ? policy.toObject() : policy;
  const left = daysBetween(today, dayKey(p.endDate));
  return { ...p, state: stateOf(p, today), daysLeft: left };
}

function whatsappFor(policy, customer, businessName, today) {
  const left = daysBetween(today, dayKey(policy.endDate));
  const when = left < 0 ? `expired on ${dayKey(policy.endDate)}` : left === 0 ? 'expires today' : `expires on ${dayKey(policy.endDate)} (in ${left} day${left === 1 ? '' : 's'})`;
  const ref = policy.policyNumber ? ` (${policy.policyNumber})` : '';
  const insurer = policy.insurer ? ` with ${policy.insurer}` : '';
  const message =
    `Hello ${customer.name}, this is ${businessName || 'your insurance agent'}. ` +
    `Your ${policy.policyType} insurance policy${ref}${insurer} ${when}. ` +
    `Please reply to renew it so you stay covered.`;
  const digits = String(customer.phone || '').replace(/\D/g, '');
  const url = digits ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}` : '';
  return { message, whatsappUrl: url };
}

function documentsFromFiles(req) {
  const files = Array.isArray(req.files) ? req.files : req.file ? [req.file] : [];
  return files
    .map((f) => ({
      url: f.path || f.secure_url,
      publicId: f.filename || f.public_id,
      name: clean(f.originalname, 160) || 'Document',
      isPdf: f.mimetype === 'application/pdf',
      uploadedByName: req.user.name,
      uploadedAt: new Date(),
    }))
    .filter((d) => d.url);
}

async function removeFromCloud(doc) {
  if (!doc || !doc.publicId) return;
  try {
    await cloudinary.uploader.destroy(doc.publicId, { resource_type: 'image' });
  } catch (err) {
    console.error('Could not remove a policy paper from storage:', err.message);
  }
}

async function loadPolicy(req) {
  if (!isId(req.params.id)) throw httpError(404, 'Policy not found');
  const policy = await Policy.findOne({ _id: req.params.id, business: req.businessId });
  if (!policy) throw httpError(404, 'Policy not found');
  return policy;
}

// ---------- policies ----------

// GET /api/policies?customer=&status=&q=&limit=
async function listPolicies(req, res, next) {
  try {
    const filter = { business: req.businessId };
    if (req.query.customer) {
      if (!isId(req.query.customer)) throw httpError(400, 'Customer not found');
      filter.customer = req.query.customer;
    }
    const today = records.todayKey();
    const wanted = String(req.query.status || '');
    if (wanted === 'active' || wanted === 'due') {
      filter.status = 'active';
      filter.endDate = { $gte: records.dayStart(today) };
    } else if (wanted === 'expired') {
      filter.status = 'active';
      filter.endDate = { $lt: records.dayStart(today) };
    } else if (['renewed', 'cancelled'].includes(wanted)) {
      filter.status = wanted;
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    let rows = await Policy.find(filter).sort({ endDate: 1 }).limit(limit).populate('customer', 'name phone').lean();
    const q = clean(req.query.q, 80).toLowerCase();
    if (q) {
      rows = rows.filter((p) =>
        [p.policyNumber, p.insurer, p.policyType, p.customer && p.customer.name].some((v) => v && String(v).toLowerCase().includes(q))
      );
    }
    if (wanted === 'due') rows = rows.filter((p) => daysBetween(today, dayKey(p.endDate)) <= 30);
    res.json({ policies: rows.map((p) => shape(p, today)) });
  } catch (err) {
    next(err);
  }
}

// GET /api/policies/renewals?days=30   policies that end soon, or ended recently and were not renewed, with a WhatsApp message ready
async function listRenewals(req, res, next) {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const today = records.todayKey();
    const from = new Date(records.dayStart(today).getTime() - 60 * records.DAY); // not renewed within 60 days after the end
    const to = new Date(records.dayStart(today).getTime() + (days + 1) * records.DAY);
    const [business, rows] = await Promise.all([
      Business.findById(req.businessId).select('name').lean(),
      Policy.find({ business: req.businessId, status: 'active', endDate: { $gte: from, $lt: to } })
        .sort({ endDate: 1 })
        .populate('customer', 'name phone')
        .lean(),
    ]);
    const list = rows
      .filter((p) => p.customer)
      .map((p) => ({
        ...shape(p, today),
        ...whatsappFor(p, p.customer, business && business.name, today),
        hasPhone: Boolean(String(p.customer.phone || '').replace(/\D/g, '')),
      }));
    res.json({ days, today, overdue: list.filter((p) => p.daysLeft < 0).length, renewals: list });
  } catch (err) {
    next(err);
  }
}

// GET /api/policies/:id
async function getPolicy(req, res, next) {
  try {
    const policy = await loadPolicy(req);
    await policy.populate('customer', 'name phone email');
    const claims = await Claim.find({ business: req.businessId, policy: policy._id }).sort({ createdAt: -1 }).lean();
    res.json({ policy: shape(policy, records.todayKey()), claims });
  } catch (err) {
    next(err);
  }
}

function readPolicyFields(body, partial = false) {
  const data = {};
  const type = clean(body.policyType, 60);
  if (!partial || body.policyType !== undefined) {
    if (!type) throw httpError(400, 'Say what kind of policy this is, for example Motor or Fire');
    data.policyType = type;
  }
  if (body.policyNumber !== undefined) data.policyNumber = clean(body.policyNumber, 60);
  if (body.insurer !== undefined) data.insurer = clean(body.insurer, 100);
  if (body.notes !== undefined) data.notes = clean(body.notes, 500);
  if (body.premium !== undefined) data.premium = readMoney(body.premium, 'The premium');
  if (body.sumInsured !== undefined) data.sumInsured = readMoney(body.sumInsured, 'The sum insured');
  if (!partial || body.startDate !== undefined) data.startDate = parseDay(body.startDate, 'The start date');
  if (!partial || body.endDate !== undefined) data.endDate = parseDay(body.endDate, 'The end date');
  return data;
}

// POST /api/policies   body: { customer, policyType, policyNumber?, insurer?, premium?, sumInsured?, startDate, endDate, notes? } + files
async function createPolicy(req, res, next) {
  try {
    const body = req.body || {};
    if (!isId(body.customer)) throw httpError(400, 'Choose the client this policy belongs to');
    const customer = await Customer.findOne({ _id: body.customer, business: req.businessId }).select('name').lean();
    if (!customer) throw httpError(404, 'Client not found');
    const data = readPolicyFields(body);
    if (data.endDate <= data.startDate) throw httpError(400, 'The end date must come after the start date');
    const policy = await Policy.create({
      ...data,
      business: req.businessId,
      customer: customer._id,
      documents: documentsFromFiles(req),
      createdBy: req.user._id,
      createdByName: req.user.name,
    });
    logActivity(req, {
      action: 'policy.create',
      summary: `Added a ${data.policyType} policy for ${customer.name}, ending ${dayKey(data.endDate)}`,
      entityType: 'Policy',
      entityId: policy._id,
      meta: { premium: data.premium || 0 },
    });
    res.status(201).json({ policy: shape(policy, records.todayKey()) });
  } catch (err) {
    next(err);
  }
}

// PUT /api/policies/:id
async function updatePolicy(req, res, next) {
  try {
    const policy = await loadPolicy(req);
    const data = readPolicyFields(req.body || {}, true);
    Object.assign(policy, data);
    if (policy.endDate <= policy.startDate) throw httpError(400, 'The end date must come after the start date');
    await policy.save();
    logActivity(req, {
      action: 'policy.update',
      summary: `Changed a ${policy.policyType} policy${policy.policyNumber ? ` (${policy.policyNumber})` : ''}`,
      entityType: 'Policy',
      entityId: policy._id,
    });
    res.json({ policy: shape(policy, records.todayKey()) });
  } catch (err) {
    next(err);
  }
}

// POST /api/policies/:id/cancel
async function cancelPolicy(req, res, next) {
  try {
    const policy = await loadPolicy(req);
    if (policy.status !== 'active') throw httpError(400, 'Only a running policy can be cancelled');
    policy.status = 'cancelled';
    await policy.save();
    logActivity(req, {
      action: 'policy.cancel',
      summary: `Cancelled a ${policy.policyType} policy${policy.policyNumber ? ` (${policy.policyNumber})` : ''}`,
      entityType: 'Policy',
      entityId: policy._id,
    });
    res.json({ policy: shape(policy, records.todayKey()) });
  } catch (err) {
    next(err);
  }
}

// POST /api/policies/:id/renew   body: { endDate, startDate?, premium?, policyNumber? }
// The old policy is marked renewed (so it leaves the renewals list) and a new one starts the day after it ends.
async function renewPolicy(req, res, next) {
  try {
    const old = await loadPolicy(req);
    if (old.status !== 'active') throw httpError(400, 'This policy was already renewed or cancelled');
    const body = req.body || {};
    const startDate = body.startDate ? parseDay(body.startDate, 'The start date') : new Date(old.endDate.getTime() + records.DAY);
    const endDate = parseDay(body.endDate, 'The new end date');
    if (endDate <= startDate) throw httpError(400, 'The end date must come after the start date');
    const fresh = await Policy.create({
      business: req.businessId,
      customer: old.customer,
      policyType: old.policyType,
      policyNumber: body.policyNumber !== undefined ? clean(body.policyNumber, 60) : old.policyNumber,
      insurer: old.insurer,
      premium: body.premium !== undefined ? readMoney(body.premium, 'The premium') : old.premium,
      sumInsured: old.sumInsured,
      startDate,
      endDate,
      renewedFrom: old._id,
      createdBy: req.user._id,
      createdByName: req.user.name,
    });
    old.status = 'renewed';
    old.renewedTo = fresh._id;
    await old.save();
    logActivity(req, {
      action: 'policy.renew',
      summary: `Renewed a ${old.policyType} policy until ${dayKey(endDate)}`,
      entityType: 'Policy',
      entityId: fresh._id,
      meta: { premium: fresh.premium },
    });
    res.status(201).json({ policy: shape(fresh, records.todayKey()) });
  } catch (err) {
    next(err);
  }
}

// POST /api/policies/:id/reminded   the owner opened the WhatsApp message (we only note it, nothing is sent from here)
async function markReminded(req, res, next) {
  try {
    const policy = await loadPolicy(req);
    policy.lastReminderAt = new Date();
    policy.reminders = (policy.reminders || 0) + 1;
    await policy.save();
    logActivity(req, {
      action: 'policy.remind',
      summary: `Sent a renewal reminder for a ${policy.policyType} policy`,
      entityType: 'Policy',
      entityId: policy._id,
    });
    res.json({ lastReminderAt: policy.lastReminderAt, reminders: policy.reminders });
  } catch (err) {
    next(err);
  }
}

// POST /api/policies/:id/documents   (multipart, field "files")
async function addDocuments(req, res, next) {
  try {
    const policy = await loadPolicy(req);
    const docs = documentsFromFiles(req);
    if (!docs.length) throw httpError(400, 'Choose a file to attach');
    if (policy.documents.length + docs.length > 20) throw httpError(400, 'A policy can hold at most 20 files');
    policy.documents.push(...docs);
    await policy.save();
    logActivity(req, {
      action: 'policy.document',
      summary: `Attached ${docs.length} file${docs.length === 1 ? '' : 's'} to a ${policy.policyType} policy`,
      entityType: 'Policy',
      entityId: policy._id,
    });
    res.status(201).json({ documents: policy.documents });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/policies/:id/documents/:docId
async function removeDocument(req, res, next) {
  try {
    const policy = await loadPolicy(req);
    const doc = policy.documents.id(req.params.docId);
    if (!doc) throw httpError(404, 'File not found');
    const copy = doc.toObject();
    doc.deleteOne();
    await policy.save();
    await removeFromCloud(copy);
    logActivity(req, {
      action: 'policy.document',
      summary: `Removed a file from a ${policy.policyType} policy`,
      entityType: 'Policy',
      entityId: policy._id,
    });
    res.json({ documents: policy.documents });
  } catch (err) {
    next(err);
  }
}

// ---------- claims ----------

function claimShape(c) {
  const o = c.toObject ? c.toObject() : c;
  return { ...o, statusLabel: CLAIM_LABELS[o.status] || o.status };
}

// GET /api/claims?status=&policy=&customer=
async function listClaims(req, res, next) {
  try {
    const filter = { business: req.businessId };
    if (req.query.policy) {
      if (!isId(req.query.policy)) throw httpError(400, 'Policy not found');
      filter.policy = req.query.policy;
    }
    if (req.query.customer) {
      if (!isId(req.query.customer)) throw httpError(400, 'Client not found');
      filter.customer = req.query.customer;
    }
    const wanted = String(req.query.status || '');
    if (wanted === 'open') filter.status = { $in: OPEN_CLAIM };
    else if (CLAIM_STATUSES.includes(wanted)) filter.status = wanted;
    const rows = await Claim.find(filter)
      .sort({ createdAt: -1 })
      .limit(300)
      .populate('customer', 'name phone')
      .populate('policy', 'policyType policyNumber insurer')
      .lean();
    res.json({ claims: rows.map(claimShape), statuses: CLAIM_STATUSES.map((key) => ({ key, label: CLAIM_LABELS[key] })) });
  } catch (err) {
    next(err);
  }
}

// POST /api/claims   body: { policy, incidentDate, description?, claimedAmount?, claimNumber? } + files
async function createClaim(req, res, next) {
  try {
    const body = req.body || {};
    if (!isId(body.policy)) throw httpError(400, 'Choose the policy this claim is on');
    const policy = await Policy.findOne({ _id: body.policy, business: req.businessId }).select('customer policyType').lean();
    if (!policy) throw httpError(404, 'Policy not found');
    const incidentDate = parseDay(body.incidentDate, 'The date it happened');
    if (incidentDate.getTime() > Date.now() + 2 * records.DAY) throw httpError(400, 'The date cannot be in the future');
    const claim = await Claim.create({
      business: req.businessId,
      policy: policy._id,
      customer: policy.customer,
      claimNumber: clean(body.claimNumber, 60),
      incidentDate,
      description: clean(body.description, 1000),
      claimedAmount: readMoney(body.claimedAmount, 'The amount claimed'),
      status: 'reported',
      history: [{ status: 'reported', note: 'Claim recorded', byName: req.user.name }],
      documents: documentsFromFiles(req),
      createdBy: req.user._id,
      createdByName: req.user.name,
    });
    logActivity(req, {
      action: 'claim.create',
      summary: `Recorded a ${policy.policyType} claim of ${money(claim.claimedAmount)}`,
      entityType: 'Claim',
      entityId: claim._id,
    });
    res.status(201).json({ claim: claimShape(claim) });
  } catch (err) {
    next(err);
  }
}

async function loadClaim(req) {
  if (!isId(req.params.id)) throw httpError(404, 'Claim not found');
  const claim = await Claim.findOne({ _id: req.params.id, business: req.businessId });
  if (!claim) throw httpError(404, 'Claim not found');
  return claim;
}

// PUT /api/claims/:id   body: { status?, note?, settledAmount?, claimedAmount?, claimNumber?, description? }
async function updateClaim(req, res, next) {
  try {
    const claim = await loadClaim(req);
    const body = req.body || {};
    if (body.claimNumber !== undefined) claim.claimNumber = clean(body.claimNumber, 60);
    if (body.description !== undefined) claim.description = clean(body.description, 1000);
    if (body.claimedAmount !== undefined) claim.claimedAmount = readMoney(body.claimedAmount, 'The amount claimed');
    if (body.settledAmount !== undefined) claim.settledAmount = readMoney(body.settledAmount, 'The amount paid out');
    const note = clean(body.note, 300);
    let changed = false;
    if (body.status !== undefined && body.status !== claim.status) {
      if (!CLAIM_STATUSES.includes(body.status)) throw httpError(400, 'Choose a valid status');
      claim.status = body.status;
      claim.history.push({ status: body.status, note, byName: req.user.name });
      changed = true;
    } else if (note) {
      claim.history.push({ status: claim.status, note, byName: req.user.name });
    }
    await claim.save();
    logActivity(req, {
      action: 'claim.update',
      summary: changed ? `Moved a claim to "${CLAIM_LABELS[claim.status]}"` : 'Updated a claim',
      entityType: 'Claim',
      entityId: claim._id,
      meta: { status: claim.status, settledAmount: claim.settledAmount },
    });
    res.json({ claim: claimShape(claim) });
  } catch (err) {
    next(err);
  }
}

// POST /api/claims/:id/documents   (multipart, field "files")
async function addClaimDocuments(req, res, next) {
  try {
    const claim = await loadClaim(req);
    const docs = documentsFromFiles(req);
    if (!docs.length) throw httpError(400, 'Choose a file to attach');
    if (claim.documents.length + docs.length > 20) throw httpError(400, 'A claim can hold at most 20 files');
    claim.documents.push(...docs);
    await claim.save();
    logActivity(req, {
      action: 'claim.document',
      summary: `Attached ${docs.length} file${docs.length === 1 ? '' : 's'} to a claim`,
      entityType: 'Claim',
      entityId: claim._id,
    });
    res.status(201).json({ documents: claim.documents });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/claims/:id/documents/:docId
async function removeClaimDocument(req, res, next) {
  try {
    const claim = await loadClaim(req);
    const doc = claim.documents.id(req.params.docId);
    if (!doc) throw httpError(404, 'File not found');
    const copy = doc.toObject();
    doc.deleteOne();
    await claim.save();
    await removeFromCloud(copy);
    res.json({ documents: claim.documents });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listPolicies,
  listRenewals,
  getPolicy,
  createPolicy,
  updatePolicy,
  cancelPolicy,
  renewPolicy,
  markReminded,
  addDocuments,
  removeDocument,
  listClaims,
  createClaim,
  updateClaim,
  addClaimDocuments,
  removeClaimDocument,
  // exported for tests
  stateOf,
  whatsappFor,
  daysBetween,
};
