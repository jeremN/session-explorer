import { periodOf, remainingShare } from './dates.js';
import { applyRate } from './money.js';

// A plan change in the middle of a period: the customer gets a credit for what is left of the old plan, and pays what
// is left of the new plan. Both are prorated on the same share of the period.
export function prorate(oldPrice, newPrice, day, anchor) {
	const period = periodOf(day, anchor);
	const share = remainingShare(day, period);
	const credit = applyRate(oldPrice, share);
	const charge = applyRate(newPrice, share);
	return { credit, charge, due: charge - credit, period };
}

// The next renewal of a subscription on or after a day.
export function nextRenewal(subscription, day) {
	const { end } = periodOf(day, subscription.anchor);
	return end;
}

// Cancels at the end of the period: the customer keeps the plan until then and pays nothing more.
export function cancelAtEnd(subscription, day) {
	const { end } = periodOf(day, subscription.anchor);
	return { ...subscription, status: 'canceling', endsAt: end };
}
