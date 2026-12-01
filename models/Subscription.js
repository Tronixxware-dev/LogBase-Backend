const mongoose = require('mongoose');

// One per business: which plan it is on and until when. What a business may do right now is worked out from
// these dates (utils/billing.js), so nothing has to run at midnight to "expire" anything.
const subscriptionSchema = new mongoose.Schema(
  {
    business: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, unique: true },
    // 'trialing': on a free trial of `plan` (until trialEndsAt). 'active': has paid (until currentPeriodEnd).
    // A business on the Free plan is 'trialing' with a trialEndsAt that has already passed (new businesses are created like that).
    status: { type: String, enum: ['trialing', 'active'], default: 'trialing' },
    plan: { type: String, enum: ['free', 'starter', 'business'], default: 'business' },
    interval: { type: String, enum: ['monthly', 'yearly'], default: 'monthly' },
    trialEndsAt: { type: Date },
    // When the business started its free NEW_TRIAL_DAYS-day trial of a paid plan (utils/billing.js startTrial). A business gets this once.
    trialStartedAt: { type: Date },
    // The plan the business picked when it signed up ('free' | 'starter' | 'business'): the plan its free trial is of. Older businesses have none.
    chosenPlan: { type: String, enum: ['free', 'starter', 'business'] },
    chosenInterval: { type: String, enum: ['monthly', 'yearly'] },
    // A laundromat's trial also ends after this many laundry orders. Empty = the standard number (LAUNDRY_TRIAL_ORDERS);
    // the administrator raises it when giving a laundromat more trial.
    trialOrderLimit: { type: Number, min: 1 },
    currentPeriodEnd: { type: Date },
    lastPaymentAt: { type: Date },

    // Automatic renewal. The business ticks "renew automatically" when it pays with a card; Paystack then gives us a
    // token for that card (never the card number). The hourly job in utils/renewals.js uses it to pay for the next
    // period shortly before the current one ends. The token can charge the card, so it is never sent to the browser
    // (select: false) and is only read by the renewal job.
    autoRenew: { type: Boolean, default: false },
    card: {
      authorizationCode: { type: String, select: false },
      email: { type: String }, // Paystack wants the same email the card was saved with
      brand: { type: String },
      last4: { type: String },
      expMonth: { type: String },
      expYear: { type: String },
      bank: { type: String },
      savedAt: { type: Date },
    },
    // renewal bookkeeping: how many charges in a row failed, why, when to try again, and a short lock so two
    // runs of the job never charge the same business at the same time
    renewalAttempts: { type: Number, default: 0 },
    renewalFailure: { type: String },
    nextRenewalAt: { type: Date },
    renewalLockUntil: { type: Date },

    // A plan bought inside the Android app with Google Play Billing. Google charges and renews it; we only follow what Google
    // says (utils/googlePlay.js). The purchase token is never sent to the browser (select: false).
    google: {
      purchaseToken: { type: String, select: false },
      productId: { type: String },
      orderId: { type: String },
      state: { type: String },
      expiresAt: { type: Date },
      autoRenewing: { type: Boolean },
      syncedAt: { type: Date },
    },
  },
  { timestamps: true }
);

subscriptionSchema.index({ 'google.purchaseToken': 1 }, { sparse: true });

module.exports = mongoose.model('Subscription', subscriptionSchema);
