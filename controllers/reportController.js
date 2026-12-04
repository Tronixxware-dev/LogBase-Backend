const crypto = require('crypto');
const ReportShare = require('../models/ReportShare');
const { httpError } = require('../utils/httpError');
const { logActivity } = require('../utils/audit');
const { buildReport, parseReportRange } = require('../utils/businessReport');
const mongoose = require('mongoose');

const DAY = 24 * 60 * 60 * 1000;
const MAX_ACTIVE = 20;
const MAX_LOG = 200;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function newToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function clean(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function stateOf(share, now = Date.now()) {
  if (share.revokedAt) return 'withdrawn';
  if (new Date(share.expiresAt).getTime() <= now) return 'expired';
  return 'active';
}

// The number printed on the report and quoted if anyone asks about it
function referenceOf(share) {
  return `LB-${String(share._id).slice(-8).toUpperCase()}`;
}

function listShape(share, now = Date.now()) {
  return {
    id: share._id,
    reference: referenceOf(share),
    recipientName: share.recipientName,
    purpose: share.purpose || '',
    from: share.from,
    to: share.to,
    includeTaxId: Boolean(share.includeTaxId),
    consentByName: share.consentByName,
    consentAt: share.consentAt,
    expiresAt: share.expiresAt,
    revokedAt: share.revokedAt || null,
    revokedByName: share.revokedByName || '',
    accessCount: share.accessCount || 0,
    lastAccessAt: share.lastAccessAt || null,
    state: stateOf(share, now),
  };
}

// GET /api/report/preview?from=&to=   the report as the recipient would see it today (administrator only)
async function preview(req, res, next) {
  try {
    const range = parseReportRange(req.query);
    const includeTaxId = req.query.includeTaxId === 'true';
    res.json({ report: await buildReport(req.businessId, range, { includeTaxId }) });
  } catch (err) {
    next(err);
  }
}

// POST /api/report/shares   body: { recipientName, purpose?, from?, to?, days?, includeTaxId?, consent: true }
// The owner's tick on "I agree to share this" is the approval. The link is returned once and cannot be shown again.
async function createShare(req, res, next) {
  try {
    const body = req.body || {};
    if (body.consent !== true) throw httpError(400, 'Confirm that you agree to share this report');
    const recipientName = clean(body.recipientName, 100);
    if (!recipientName) throw httpError(400, 'Say who you are sharing the report with');
    // the owner's full name as it should be printed on the report (the account name is used when none is typed)
    const approverName = clean(body.approverName, 80) || clean(req.user.name, 80);
    if (approverName.length < 3) throw httpError(400, 'Enter your full name, as it should appear on the report');
    const days = Math.round(Number(body.days === undefined || body.days === '' ? 7 : body.days));
    if (!Number.isFinite(days) || days < 1 || days > 30) throw httpError(400, 'The link can stay open for 1 to 30 days');

    const now = Date.now();
    const active = await ReportShare.countDocuments({ business: req.businessId, revokedAt: { $exists: false }, expiresAt: { $gt: new Date(now) } });
    if (active >= MAX_ACTIVE) throw httpError(400, 'You have many links open. Withdraw one you no longer need first.');

    const range = parseReportRange(body);
    const includeTaxId = body.includeTaxId === true;
    const snapshot = await buildReport(req.businessId, range, { includeTaxId, now });
    const token = newToken();
    const share = await ReportShare.create({
      business: req.businessId,
      recipientName,
      purpose: clean(body.purpose, 200),
      tokenHash: hashToken(token),
      from: range.fromKey,
      to: range.toKey,
      snapshot,
      includeTaxId,
      consentBy: req.user._id,
      consentByName: approverName,
      consentAt: new Date(now),
      expiresAt: new Date(now + days * DAY),
    });
    logActivity(req, {
      action: 'report.share',
      summary: `Shared the Business Record Report with ${recipientName} for ${days} day${days === 1 ? '' : 's'}`,
      entityType: 'ReportShare',
      entityId: share._id,
      meta: { from: range.fromKey, to: range.toKey, days },
    });
    res.status(201).json({ share: listShape(share, now), token });
  } catch (err) {
    next(err);
  }
}

// GET /api/report/shares
async function listShares(req, res, next) {
  try {
    const rows = await ReportShare.find({ business: req.businessId }).sort({ createdAt: -1 }).limit(100).select('-snapshot -accessLog -tokenHash').lean();
    const now = Date.now();
    res.json({ shares: rows.map((s) => listShape(s, now)) });
  } catch (err) {
    next(err);
  }
}

// GET /api/report/shares/:id   one share with every opening of it
async function getShare(req, res, next) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Link not found');
    const share = await ReportShare.findOne({ _id: req.params.id, business: req.businessId }).select('-tokenHash').lean();
    if (!share) throw httpError(404, 'Link not found');
    res.json({ share: listShape(share), snapshot: share.snapshot, accessLog: [...(share.accessLog || [])].reverse() });
  } catch (err) {
    next(err);
  }
}

// POST /api/report/shares/:id/revoke   the owner withdraws consent: the link stops working at once
async function revokeShare(req, res, next) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Link not found');
    const share = await ReportShare.findOne({ _id: req.params.id, business: req.businessId }).select('-snapshot -accessLog');
    if (!share) throw httpError(404, 'Link not found');
    if (!share.revokedAt) {
      share.revokedAt = new Date();
      share.revokedByName = req.user.name;
      await share.save();
      logActivity(req, {
        action: 'report.revoke',
        summary: `Withdrew the report link shared with ${share.recipientName}`,
        entityType: 'ReportShare',
        entityId: share._id,
      });
    }
    res.json({ share: listShape(share) });
  } catch (err) {
    next(err);
  }
}

// GET /api/public/report/:token   what the person with the link sees. No sign-in, so it answers the same to every bad link.
async function publicReport(req, res, next) {
  try {
    const token = String(req.params.token || '');
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) throw httpError(404, 'This link is not available');
    const share = await ReportShare.findOne({ tokenHash: hashToken(token) }).select('-accessLog');
    if (!share || stateOf(share) !== 'active') throw httpError(404, 'This link is not available. It may have expired or been withdrawn.');
    const device = clean(String(req.headers['user-agent'] || ''), 120);
    await ReportShare.updateOne(
      { _id: share._id },
      {
        $inc: { accessCount: 1 },
        $set: { lastAccessAt: new Date() },
        $push: { accessLog: { $each: [{ at: new Date(), device }], $slice: -MAX_LOG } },
      }
    );
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.json({
      reference: referenceOf(share),
      sharedWith: share.recipientName,
      purpose: share.purpose || '',
      expiresAt: share.expiresAt,
      approvedBy: share.consentByName,
      approvedAt: share.consentAt,
      report: share.snapshot,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = { preview, createShare, listShares, getShare, revokeShare, publicReport, hashToken, stateOf };
