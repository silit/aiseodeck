'use strict';
// Paid plans through Polar (merchant of record). See polar.js for the API and webhook details.
const crypto = require('crypto');
const kv = require('./kv');
const { PLANS, trialDays } = require('./plans');
const { signingSecret, verifyingSecrets, timingEqual } = require('./crypto');

const ACTIVE = ['active', 'on_trial', 'past_due'];

// While only the Polar sandbox is set up, checkout is open only to the emails in BILLING_TEST_EMAILS.
function isTester(user) {
  const list = String(process.env.BILLING_TEST_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  if (!list.length || !user) return false;
  return list.includes(String(user.email || '').trim().toLowerCase());
}
// The signature that ties a checkout, and the subscription Polar makes from it, to an account. It is made with the
// newest secret (SESSION_SECRET_NEXT while the secret changes, see crypto.js).
const sigWith = (secret, userId) => crypto.createHmac('sha256', secret).update('billing:' + userId).digest('hex').slice(0, 24);
function sign(userId) { return sigWith(signingSecret('aiseodeck'), userId); }
// What sign() gives with SESSION_SECRET alone: the signature of checkouts made before SESSION_SECRET_NEXT was set.
// store.rekey keeps it on the account as legacySig.
function legacySigOf(userId) { return sigWith(process.env.SESSION_SECRET || 'aiseodeck', userId); }
const legacySigs = (user) => [].concat((user && user.legacySig) || []).filter((x) => typeof x === 'string' && x);
// True when sig is this account's signature: made with SESSION_SECRET or SESSION_SECRET_NEXT, or, when the account's
// record is given, one of its legacySig values (subscriptions made before the secret changed).
function signed(userId, sig, user) {
  if (typeof sig !== 'string' || !sig) return false;
  const good = verifyingSecrets('aiseodeck').map((s) => sigWith(s, userId));
  if (user && String(user.id) === String(userId)) good.push(...legacySigs(user));
  return good.some((x) => timingEqual(x, sig));
}

const polar = require('./polar')({ PLANS, ACTIVE, sign, signed, isTester, kv });

async function canCheckout(user) {
  // Nothing to sell until at least one AI engine can answer: a trial would start and then charge for no checks
  if (!require('./engines').enabled().length) return false;
  const m = await polar.mode();
  return m === 'live' || (m === 'test' && isTester(user));
}
function hasLiveSubscription(user) {
  const b = user && user.billing;
  return !!(b && b.subscriptionId && ACTIVE.includes(b.status));
}
// One free trial per account: never for someone who already had a trial or any subscription.
// Polar's "Prevent trial abuse" setting also blocks a second trial with the same email or card.
function trialEligible(user) {
  if (!user || !trialDays()) return false;
  if (user.trialUsedAt) return false;
  return !(user.billing && user.billing.subscriptionId);
}
async function cancelSubscription(user) { return hasLiveSubscription(user) ? polar.cancelSubscription(user) : true; }

module.exports = {
  PLANS, ACTIVE, isTester, sign, signed, legacySigOf, canCheckout, hasLiveSubscription, trialEligible, trialDays, cancelSubscription,
  mode: () => polar.mode(),
  offers: () => polar.offers(),
  // opts: { next: 'setup' | 'settings', kw }. The trial is added when the account can still have one.
  checkoutUrl: (user, plan, interval, appUrl, opts) => polar.checkoutUrl(user, plan, interval, appUrl, Object.assign({}, opts, { trialDays: trialEligible(user) ? trialDays() : 0 })),
  syncCheckout: (user, checkoutId, deps) => polar.syncCheckout(user, checkoutId, deps),
  portalUrl: (user, appUrl) => polar.portalUrl(user, appUrl),
  handleWebhook: (raw, headers, deps) => polar.handleWebhook(raw, headers, deps),
  polar,
  _reset: () => polar._reset()
};
