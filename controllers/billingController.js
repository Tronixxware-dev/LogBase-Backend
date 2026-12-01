const crypto = require('crypto');
const BillingPayment = require('../models/BillingPayment');
const Subscription = require('../models/Subscription');
const User = require('../models/User');
const paystack = require('../utils/paystack');
const googlePlay = require('../utils/googlePlay');
const { httpError } = require('../utils/httpError');
const { logActivity } = require('../utils/audit');
const { getSubscription, describeSubscription, entitlements, settlePayment, unitsInStock, trialEligible, startTrial, PLAN_ORDER } = require('../utils/billing');
const { PLANS, PAID_PLANS, INTERVALS, NEW_TRIAL_DAYS, CURRENCY, priceOf, GOOGLE_PRODUCTS } = require('../config/plans');

function naira(kobo) {
  return Math.round(kobo) / 100;
}

function money(kobo) {
  return `₦${naira(kobo).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

// The plans as the Billing page shows them (prices in naira).
function publicPlans() {
  return PLAN_ORDER.map((key) => {
    const p = PLANS[key];
    return { key, name: p.name, tagline: p.tagline, monthly: naira(p.monthly), yearly: naira(p.yearly), limits: p.limits, features: p.features };
  });
}

function paymentView(p) {
  return {
    _id: p._id,
    reference: p.reference,
    plan: p.plan,
    interval: p.interval,
    amount: naira(p.amount),
    status: p.status,
    paidAt: p.paidAt || null,
    periodEnd: p.periodEnd || null,
    renewal: Boolean(p.renewal),
    source: p.source || 'paystack',
    failureReason: p.status === 'failed' ? p.failureReason || null : null,
    createdAt: p.createdAt,
  };
}

// What the Billing page shows about automatic renewal. The card token itself is never included.
function autoRenewView(sub) {
  const card = sub.card && sub.card.last4 ? { brand: sub.card.brand || null, last4: sub.card.last4, expMonth: sub.card.expMonth || null, expYear: sub.card.expYear || null, bank: sub.card.bank || null } : null;
  const active = sub.status === 'active';
  return {
    enabled: Boolean(sub.autoRenew && card && active),
    card,
    renewsOn: sub.autoRenew && active ? sub.currentPeriodEnd || null : null,
    amount: active ? naira(priceOf(sub.plan, sub.interval) || 0) : 0,
    failedAttempts: sub.renewalAttempts || 0,
    lastFailure: sub.renewalFailure || null,
  };
}

// What the Android app needs to sell and show plans through Google Play. The purchase token itself is never included.
function googleView(sub, businessId) {
  const g = sub.google || {};
  const running = Boolean(g.expiresAt && new Date(g.expiresAt).getTime() > Date.now());
  return {
    configured: googlePlay.isConfigured(),
    accountToken: googlePlay.accountTokenFor(businessId),
    products: GOOGLE_PRODUCTS,
    // true while a plan bought on Android is running and Google renews it: it is changed or cancelled in Google Play
    managed: Boolean(running && g.autoRenewing && sub.status === 'active'),
    productId: running ? g.productId || null : null,
    state: running ? g.state || null : null,
    autoRenewing: running ? Boolean(g.autoRenewing) : false,
    expiresAt: running ? g.expiresAt : null,
  };
}

function frontendUrl() {
  return (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

// GET /api/billing  (administrator only)
// Where the business stands: plan, trial / paid-until date, what it is using, the plans on offer, recent payments.
async function getBilling(req, res, next) {
  try {
    // a plan bought on Android is re-checked with Google now and then; if Google cannot be reached the page still opens
    await googlePlay.refreshIfStale(req.businessId).catch((err) => console.error('Google Play re-check failed:', err.message));
    const sub = await getSubscription(req.businessId);
    const [stocks, staff, payments] = await Promise.all([
      unitsInStock(req.businessId),
      User.countDocuments({ business: req.businessId, role: 'staff', isActive: true }),
      BillingPayment.find({ business: req.businessId }).sort({ createdAt: -1 }).limit(10),
    ]);
    res.json({
      configured: paystack.isConfigured(),
      subscription: await describeSubscription(sub),
      autoRenew: autoRenewView(sub),
      google: googleView(sub, req.businessId),
      usage: { stocks, staff },
      plans: publicPlans(),
      trialDays: NEW_TRIAL_DAYS,
      // true while the business may still start its free 30-day trial of Starter or Business (once per business)
      trialEligible: trialEligible(sub),
      payments: payments.map(paymentView),
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/billing/start-trial   body: { plan: 'starter' | 'business', interval?: 'monthly' | 'yearly' }
// Starts the free 30-day trial of the plan, with that plan's full limits. Once per business; no card needed.
async function startFreeTrial(req, res, next) {
  try {
    const plan = req.body && req.body.plan;
    const interval = req.body && req.body.interval === 'yearly' ? 'yearly' : 'monthly';
    if (!PAID_PLANS.includes(plan)) throw httpError(400, 'Choose the Starter or Business plan');
    const current = await getSubscription(req.businessId);
    if (googleView(current, req.businessId).managed) throw httpError(409, 'Your plan was bought in the Android app, so there is nothing to try.');
    const sub = await startTrial(req.businessId, plan, interval);
    await logActivity(req, { action: 'billing.trial', summary: `Started the free ${NEW_TRIAL_DAYS}-day trial of the ${PLANS[plan].name} plan` }).catch(() => {});
    res.json({ message: `Your ${NEW_TRIAL_DAYS}-day free trial of the ${PLANS[plan].name} plan has started.`, subscription: await describeSubscription(sub) });
  } catch (err) {
    next(err);
  }
}

// POST /api/billing/checkout   body: { plan: 'starter' | 'business', interval: 'monthly' | 'yearly', autoRenew?: boolean }
// Works out the price on the server (the browser's idea of the price is never used), records the attempt and
// returns the Paystack page the customer must be sent to.
async function checkout(req, res, next) {
  try {
    const plan = req.body && req.body.plan;
    const interval = req.body && req.body.interval;
    if (!PAID_PLANS.includes(plan)) throw httpError(400, 'Choose the Starter or Business plan');
    if (!INTERVALS.includes(interval)) throw httpError(400, 'Choose monthly or yearly');
    if (!paystack.isConfigured()) throw httpError(503, 'Online payments are not set up yet. Please try again later.');

    const amount = priceOf(plan, interval);

    // a plan bought on Android is renewed by Google Play: paying here too would charge the business twice
    const current = await getSubscription(req.businessId);
    if (googleView(current, req.businessId).managed) {
      throw httpError(409, 'Your plan was bought in the Android app and is renewed by Google Play. Change or cancel it in Google Play, or wait until it ends.');
    }

    // a lower plan cannot be bought while a higher one the business already paid for is still running
    const ent = await entitlements(req.businessId);
    if (ent.state === 'active' && PLAN_ORDER.indexOf(plan) < PLAN_ORDER.indexOf(ent.plan)) {
      throw httpError(400, `You still have ${ent.daysLeft} day${ent.daysLeft === 1 ? '' : 's'} left on the ${ent.planName} plan. You can switch to a lower plan after it ends.`);
    }

    const reference = `logbase_${crypto.randomBytes(12).toString('hex')}`;
    const payment = await BillingPayment.create({
      business: req.businessId,
      reference,
      plan,
      interval,
      amount,
      currency: CURRENCY,
      createdBy: req.user._id,
      autoRenew: req.body.autoRenew === true, // only a real "yes" counts
    });

    try {
      const init = await paystack.initializeTransaction({
        email: req.user.email,
        amount,
        reference,
        currency: CURRENCY,
        callbackUrl: `${frontendUrl()}/dashboard/billing`,
        metadata: { businessId: String(req.businessId), plan, interval, autoRenew: req.body.autoRenew === true },
      });
      res.status(201).json({ authorizationUrl: init.authorization_url, reference });
    } catch (err) {
      await BillingPayment.updateOne({ _id: payment._id, status: 'pending' }, { $set: { status: 'failed' } }).catch(() => {});
      throw err;
    }
  } catch (err) {
    next(err);
  }
}

function describe(payment) {
  return `${PLANS[payment.plan].name} plan (${payment.interval}) for ${money(payment.amount)}`;
}

// POST /api/billing/verify   body: { reference }
// Called when the customer comes back from Paystack. Asks Paystack what happened and, if it was paid, gives the plan time.
async function verify(req, res, next) {
  try {
    const reference = req.body && typeof req.body.reference === 'string' ? req.body.reference.trim() : '';
    if (!reference) throw httpError(400, 'No payment reference was given');

    // only this business's own payments
    const own = await BillingPayment.findOne({ reference, business: req.businessId });
    if (!own) throw httpError(404, 'Payment not found');

    const result = await settlePayment(reference);
    if (result.applied) {
      logActivity(req, {
        action: 'billing.payment',
        summary: `Paid for the ${describe(result.payment)}`,
        entityType: 'BillingPayment',
        entityId: result.payment._id,
        meta: { plan: result.payment.plan, interval: result.payment.interval },
      });
    }
    res.json({
      outcome: result.outcome,
      subscription: await describeSubscription(await getSubscription(req.businessId)),
      autoRenew: result.autoRenew || null, // 'on' | 'off' | 'unsupported' | null
      payment: paymentView(result.payment),
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/billing/webhook   (called by Paystack, not by a person)
// The safety net for when the customer pays but never comes back to the page (closed the tab, lost network).
// Anything without a valid Paystack signature is refused.
async function webhook(req, res, next) {
  try {
    if (!paystack.isValidSignature(req.rawBody, req.headers['x-paystack-signature'])) {
      return res.status(401).json({ message: 'Invalid signature' });
    }

    const event = req.body || {};
    const reference = event.data && event.data.reference;
    if (event.event === 'charge.success' && typeof reference === 'string') {
      try {
        const result = await settlePayment(reference);
        if (result.applied) {
          const owner = result.payment.createdBy
            ? await User.findById(result.payment.createdBy)
            : await User.findOne({ business: result.payment.business, role: 'owner', isActive: true });
          if (owner) {
            logActivity(
              { user: owner, businessId: result.payment.business },
              {
                action: result.payment.renewal ? 'billing.renewal' : 'billing.payment',
                summary: result.payment.renewal ? `The ${describe(result.payment)} was renewed automatically` : `Paid for the ${describe(result.payment)}`,
                entityType: 'BillingPayment',
                entityId: result.payment._id,
                meta: { plan: result.payment.plan, interval: result.payment.interval },
              }
            );
          }
        }
      } catch (err) {
        // a reference that is not ours is nothing to retry; any other problem makes Paystack try again later
        if (err.statusCode !== 404) return next(err);
      }
    }
    res.json({ received: true });
  } catch (err) {
    next(err);
  }
}

// POST /api/billing/google/verify   body: { purchaseToken }   (administrator only, from the Android app)
// The app has just bought a plan with Google Play. We ask Google what the purchase really is before giving anything.
async function googleVerify(req, res, next) {
  try {
    const token = req.body && typeof req.body.purchaseToken === 'string' ? req.body.purchaseToken.trim() : '';
    if (!token || token.length > 2000) throw httpError(400, 'No purchase was given');
    if (!googlePlay.isConfigured()) throw httpError(503, 'Google Play payments are not set up yet. Please try again later.');
    const result = await googlePlay.verifyAndApply(req.businessId, token);
    if (result.pending) {
      return res.json({ pending: true, message: 'Your payment is still being processed by Google Play. Your plan starts as soon as it is confirmed.' });
    }
    if (!result.entitled) throw httpError(400, 'This purchase is not active.');
    if (result.payment) {
      logActivity(req, {
        action: 'billing.google_payment',
        summary: `Bought the ${PLANS[result.plan].name} plan (${result.interval}) in the Android app`,
      });
    }
    const sub = await getSubscription(req.businessId);
    res.json({ subscription: await describeSubscription(sub), google: googleView(sub, req.businessId) });
  } catch (err) {
    next(err);
  }
}

// POST /api/billing/google/notify/:token   Google Play's real-time notifications (through Google Cloud Pub/Sub push).
// No login: the secret in the address is what protects it. Google is only told "received" once we have dealt with the message;
// a temporary problem answers 500 so Google sends it again later.
async function googleNotifications(req, res) {
  try {
    const expected = process.env.GOOGLE_PLAY_RTDN_TOKEN || '';
    const given = String(req.params.token || '');
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (!expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ message: 'Not allowed' });

    const data = req.body && req.body.message && req.body.message.data;
    let note = null;
    try {
      note = data ? JSON.parse(Buffer.from(data, 'base64').toString('utf8')) : null;
    } catch {
      note = null;
    }
    if (!note || (note.packageName && note.packageName !== require('../config/plans').GOOGLE_PACKAGE)) return res.json({ received: true });

    const token =
      (note.subscriptionNotification && note.subscriptionNotification.purchaseToken) ||
      (note.voidedPurchaseNotification && note.voidedPurchaseNotification.purchaseToken) ||
      null;
    if (token && googlePlay.isConfigured()) await googlePlay.syncByToken(token);
    res.json({ received: true });
  } catch (err) {
    console.error('Google Play notification failed:', err.message);
    res.status(err && err.statusCode && err.statusCode < 500 ? 200 : 500).json({ received: false });
  }
}

// PUT /api/billing/auto-renew   body: { enabled: boolean }   (administrator only)
// Turning it off always works. Turning it on needs a plan that has been paid for and a saved card
// (the card is saved when a plan is paid for with "renew automatically" ticked).
async function setAutoRenew(req, res, next) {
  try {
    const enabled = req.body && req.body.enabled;
    if (typeof enabled !== 'boolean') throw httpError(400, 'Say whether automatic renewal should be on or off');

    const sub = await getSubscription(req.businessId);
    if (enabled) {
      const withToken = await Subscription.findOne({ business: req.businessId }).select('+card.authorizationCode');
      if (!withToken || !withToken.card || !withToken.card.authorizationCode) {
        throw httpError(400, 'There is no saved card yet. Pay for a plan with a card and tick "Renew automatically".');
      }
      if (sub.status !== 'active') throw httpError(400, 'Buy a plan first. Automatic renewal keeps a paid plan going.');
    }

    const updated = await Subscription.findOneAndUpdate(
      { business: req.businessId },
      { $set: { autoRenew: enabled, renewalAttempts: 0, renewalFailure: '', nextRenewalAt: null, renewalLockUntil: null } },
      { new: true }
    );
    logActivity(req, {
      action: 'billing.auto_renew',
      summary: enabled ? 'Turned automatic renewal on' : 'Turned automatic renewal off',
    });
    res.json({ autoRenew: autoRenewView(updated), subscription: await describeSubscription(updated) });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/billing/card   (administrator only) forgets the saved card and switches automatic renewal off.
async function removeCard(req, res, next) {
  try {
    await getSubscription(req.businessId);
    const updated = await Subscription.findOneAndUpdate(
      { business: req.businessId },
      {
        $set: { autoRenew: false, renewalAttempts: 0, renewalFailure: '', nextRenewalAt: null, renewalLockUntil: null },
        $unset: { card: 1 },
      },
      { new: true }
    );
    logActivity(req, { action: 'billing.card_removed', summary: 'Removed the saved card and turned automatic renewal off' });
    res.json({ autoRenew: autoRenewView(updated) });
  } catch (err) {
    next(err);
  }
}

module.exports = { getBilling, startFreeTrial, checkout, verify, webhook, publicPlans, setAutoRenew, removeCard, googleVerify, googleNotifications };
