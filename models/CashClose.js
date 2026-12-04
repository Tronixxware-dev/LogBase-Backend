const mongoose = require('mongoose');

// The end-of-day cash count: what the owner counted in the till against what the records say should be there.
// One per business per day (closing the same day again replaces it). Administrator only.
const cashCloseSchema = new mongoose.Schema(
  {
    business: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
    // the day closed, as "YYYY-MM-DD" (a Nigerian day)
    day: { type: String, required: true },
    // cash sales collected that day minus cash expenses paid that day, as recorded
    expectedCash: { type: Number, required: true },
    countedCash: { type: Number, required: true, min: 0 },
    // counted minus expected: 0 = the till matches the records, below 0 = cash is missing
    difference: { type: Number, required: true },
    cashSales: { type: Number, default: 0 },
    transferSales: { type: Number, default: 0 },
    cashExpenses: { type: Number, default: 0 },
    note: { type: String, trim: true, maxlength: 300 },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    closedByName: { type: String, trim: true },
    // how many times this day was closed again after the first time
    reclosed: { type: Number, default: 0 },
  },
  { timestamps: true }
);

cashCloseSchema.index({ business: 1, day: 1 }, { unique: true });

module.exports = mongoose.model('CashClose', cashCloseSchema);
