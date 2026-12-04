const mongoose = require('mongoose');

// A Business Record Report the owner agreed to share through a link. The report is frozen when the owner approves it,
// the link itself is never stored (only a hash of it), it stops working on the expiry date, and every opening is logged.
const reportShareSchema = new mongoose.Schema(
  {
    business: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
    // who the owner is sharing it with, e.g. "Bank of Industry" (shown on the report)
    recipientName: { type: String, required: true, trim: true, maxlength: 100 },
    purpose: { type: String, trim: true, maxlength: 200 },
    tokenHash: { type: String, required: true, unique: true },
    // the period the report covers, as day keys "YYYY-MM-DD"
    from: { type: String, required: true },
    to: { type: String, required: true },
    snapshot: { type: mongoose.Schema.Types.Mixed, required: true },
    includeTaxId: { type: Boolean, default: false },
    // the owner's approval: who agreed and when
    consentBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    consentByName: { type: String, trim: true },
    consentAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    revokedByName: { type: String, trim: true },
    accessCount: { type: Number, default: 0 },
    lastAccessAt: { type: Date },
    // the most recent openings (the oldest are dropped after 200)
    accessLog: [
      {
        at: { type: Date, default: Date.now },
        device: { type: String, trim: true, maxlength: 120 },
      },
    ],
  },
  { timestamps: true }
);

reportShareSchema.index({ business: 1, createdAt: -1 });

module.exports = mongoose.model('ReportShare', reportShareSchema);
