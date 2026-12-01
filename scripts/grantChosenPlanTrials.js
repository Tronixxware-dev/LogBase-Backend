// One-time job for the businesses that were in the old "try it first with 7 units" test: they picked Starter or Business when they
// signed up and have never paid. Each gets the free 30-day trial of the plan they picked, starting now.
// Run it ONCE from the LogBase-backend folder (where your .env file is), AFTER deploying the new backend:
//
//   node scripts/grantChosenPlanTrials.js --dry-run     (only lists who would get a trial)
//   node scripts/grantChosenPlanTrials.js               (does it)
//
// Safe to run again: a business that already has its trial (or has paid) is skipped. It never deletes anything.

require('dotenv').config();
const mongoose = require('mongoose');
const Subscription = require('../models/Subscription');
const { startTrial, trialEligible } = require('../utils/billing');
const { PAID_PLANS } = require('../config/plans');

const DRY = process.argv.includes('--dry-run');

async function main() {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const subs = await Subscription.find({ chosenPlan: { $in: PAID_PLANS }, lastPaymentAt: { $exists: false }, trialStartedAt: { $exists: false } });
  let granted = 0;
  let skipped = 0;
  for (const sub of subs) {
    if (!trialEligible(sub)) {
      skipped += 1;
      continue;
    }
    console.log(`${DRY ? '[dry run] would give' : 'giving'} business ${sub.business} 30 days of ${sub.chosenPlan}`);
    if (!DRY) await startTrial(sub.business, sub.chosenPlan, sub.chosenInterval || 'monthly');
    granted += 1;
  }
  console.log(`${DRY ? '[dry run] ' : ''}${granted} business(es) ${DRY ? 'would get' : 'got'} a trial, ${skipped} skipped.`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
