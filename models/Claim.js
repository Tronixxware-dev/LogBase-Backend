const mongoose = require('mongoose');

// A claim made on a policy, and each step it went through.
const claimSchema = new mongoose.Schema(
  {
    business: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
    policy: { type: mongoose.Schema.Types.ObjectId, ref: 'Policy', required: true, index: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
    claimNumber: { type: String, trim: true, maxlength: 60 },
    incidentDate: { type: Date, required: true },
    description: { type: String, trim: true, maxlength: 1000 },
    claimedAmount: { type: Number, default: 0, min: 0 },
    settledAmount: { type: Number, default: 0, min: 0 },
    status: {
      type: String,
      enum: ['reported', 'submitted', 'in_review', 'approved', 'paid', 'rejected', 'closed'],
      default: 'reported',
    },
    history: [
      {
        status: { type: String },
        note: { type: String, trim: true, maxlength: 300 },
        byName: { type: String, trim: true },
        at: { type: Date, default: Date.now },
      },
    ],
    documents: [
      {
        url: { type: String, required: true },
        publicId: { type: String },
        name: { type: String, trim: true, maxlength: 160 },
        isPdf: { type: Boolean, default: false },
        uploadedByName: { type: String, trim: true },
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdByName: { type: String, trim: true },
  },
  { timestamps: true }
);

claimSchema.index({ business: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('Claim', claimSchema);
