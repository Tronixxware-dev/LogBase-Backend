const mongoose = require('mongoose');

// An insurance policy held by a client (a Customer). Kept so the business can see what is due for renewal.
const documentSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    publicId: { type: String },
    name: { type: String, trim: true, maxlength: 160 },
    isPdf: { type: Boolean, default: false },
    uploadedByName: { type: String, trim: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const policySchema = new mongoose.Schema(
  {
    business: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    // motor, fire, life, health, marine, property, travel... the business chooses (free text, short)
    policyType: { type: String, required: true, trim: true, maxlength: 60 },
    policyNumber: { type: String, trim: true, maxlength: 60 },
    insurer: { type: String, trim: true, maxlength: 100 },
    // what the client pays for the cover (per year or per period)
    premium: { type: Number, default: 0, min: 0 },
    sumInsured: { type: Number, default: 0, min: 0 },
    // both days are kept at midday UTC so the day is the same everywhere
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    // active: running or waiting to be renewed. renewed: a newer policy replaced it. cancelled: ended early.
    status: { type: String, enum: ['active', 'renewed', 'cancelled'], default: 'active' },
    renewedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'Policy' },
    renewedFrom: { type: mongoose.Schema.Types.ObjectId, ref: 'Policy' },
    notes: { type: String, trim: true, maxlength: 500 },
    documents: { type: [documentSchema], default: [] },
    // the last time the owner opened the WhatsApp reminder for this policy (nothing is ever sent automatically)
    lastReminderAt: { type: Date },
    reminders: { type: Number, default: 0 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdByName: { type: String, trim: true },
  },
  { timestamps: true }
);

policySchema.index({ business: 1, status: 1, endDate: 1 });

module.exports = mongoose.model('Policy', policySchema);
