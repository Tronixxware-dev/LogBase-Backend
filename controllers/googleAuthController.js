const https = require('https');
const crypto = require('crypto');
const Business = require('../models/Business');
const User = require('../models/User');
const { httpError } = require('../utils/httpError');
const { isSuperAdminEmail } = require('../utils/superAdmin');
const { signToken, sanitizeUser, registerBusiness } = require('./authController');

// "Continue with Google". The website shows Google's own button; Google hands the page a signed ID token and the page sends it here.
// The token is checked on this server (Google's signature, the audience, the expiry and that Google verified the email), so the
// page cannot fake it. Nothing else of Google's is used: no access to the person's Google account, only their name and email.
//
// Needs the GOOGLE_CLIENT_ID environment variable (the Web client ID from Google Cloud Console). Without it the route answers 503.

const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

let cachedKeys = { keys: null, until: 0 };

function getJson(url) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { timeout: 8000 }, (response) => {
      let raw = '';
      response.on('data', (chunk) => {
        raw += chunk;
      });
      response.on('end', () => {
        try {
          const maxAge = /max-age=(\d+)/.exec(String(response.headers['cache-control'] || ''));
          resolve({ body: JSON.parse(raw), maxAgeMs: maxAge ? Number(maxAge[1]) * 1000 : 60 * 60 * 1000 });
        } catch (err) {
          reject(err);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('Google did not answer in time')));
    request.on('error', reject);
  });
}

async function googleKeys(forceRefresh) {
  if (!forceRefresh && cachedKeys.keys && Date.now() < cachedKeys.until) return cachedKeys.keys;
  const { body, maxAgeMs } = await getJson(GOOGLE_CERTS_URL);
  if (!body || !Array.isArray(body.keys)) throw new Error('Google sent no keys');
  cachedKeys = { keys: body.keys, until: Date.now() + Math.min(maxAgeMs, 6 * 60 * 60 * 1000) };
  return cachedKeys.keys;
}

const fromBase64Url = (text) => Buffer.from(String(text).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// Returns the token's details (email, name...) or throws when anything about it is wrong.
async function verifyGoogleIdToken(idToken, clientId) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('Not a token');
  const header = JSON.parse(fromBase64Url(parts[0]).toString('utf8'));
  const payload = JSON.parse(fromBase64Url(parts[1]).toString('utf8'));
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Unexpected token type');

  let jwk = (await googleKeys(false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await googleKeys(true)).find((k) => k.kid === header.kid); // Google rotated its keys
  if (!jwk) throw new Error('Unknown signing key');

  const valid = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), fromBase64Url(parts[2]));
  if (!valid) throw new Error('Bad signature');
  if (!ISSUERS.includes(payload.iss)) throw new Error('Wrong issuer');
  if (payload.aud !== clientId) throw new Error('Wrong audience');
  if (!payload.exp || payload.exp * 1000 < Date.now()) throw new Error('Token expired');
  if (!(payload.email_verified === true || payload.email_verified === 'true') || !payload.email) throw new Error('Email not verified');
  return payload;
}

// the same checks a password login does after the password is right
async function finishLogin(user, res) {
  if (!user.isActive) {
    return res.status(403).json({ message: 'This account has been switched off. Ask the administrator of the business.' });
  }
  const business = await Business.findById(user.business).select('name email phone address website taxId logoUrl businessType receipt preferences approvalPolicies isActive suspendedReason');
  if (business && business.isActive === false && !isSuperAdminEmail(user.email)) {
    return res.status(403).json({
      message: business.suspendedReason ? `This business has been suspended: ${business.suspendedReason}` : 'This business has been suspended. Contact LogBase support.',
    });
  }
  return res.json({ token: signToken(user), user: sanitizeUser(user, business) });
}

// POST /api/auth/google
// body: { credential }                               -> logs in the account with that Google email
//       { credential, businessName, businessType, plan, interval, referralCode }  -> no account yet: creates the business with the Google email
// When there is no account and no businessName, the answer is 404 { code: 'NO_ACCOUNT', email, name } so the page can ask for the business details.
async function googleAuth(req, res, next) {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId) throw httpError(503, 'Continue with Google is not switched on yet.');
    const body = req.body || {};
    if (typeof body.credential !== 'string' || !body.credential) throw httpError(400, 'Missing the Google sign-in');

    let info;
    try {
      info = await verifyGoogleIdToken(body.credential, clientId);
    } catch (err) {
      console.error('Google sign-in check failed:', err.message);
      throw httpError(401, 'Google could not confirm your sign-in. Please try again.');
    }

    const email = String(info.email).toLowerCase().trim();
    const user = await User.findOne({ email });
    if (user) return finishLogin(user, res);

    if (typeof body.businessName !== 'string' || !body.businessName.trim()) {
      return res.status(404).json({ code: 'NO_ACCOUNT', message: 'There is no LogBase account for this Google email yet.', email, name: info.name || '' });
    }

    // a new business: the Google email is the business email and the login. The password is random and never shown; the person
    // can set their own any time with "Forgot password".
    req.body = {
      businessName: body.businessName.trim(),
      businessEmail: email,
      ownerName: String(info.name || email.split('@')[0]).trim() || 'Owner',
      password: `${crypto.randomBytes(18).toString('base64url')}Aa1`,
      businessType: body.businessType,
      plan: body.plan,
      interval: body.interval,
      referralCode: body.referralCode,
    };
    return registerBusiness(req, res, next);
  } catch (err) {
    next(err);
  }
}

module.exports = { googleAuth, verifyGoogleIdToken };
