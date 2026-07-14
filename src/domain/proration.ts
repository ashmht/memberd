/**
 * Proration for mid-cycle plan changes.
 *
 * Payments discipline: all money is integer cents; time proportions use
 * integer millisecond arithmetic with explicit rounding AT THE END (never
 * intermediate floats). Rounding policy: round remaining-value credit DOWN
 * (never over-credit) and new-plan charge UP is avoided — instead we charge
 * the exact remaining-period price minus credit, floored at 0.
 */

export interface ProrationInput {
  /** Price of the current plan for a full period, in cents. */
  currentPlanCents: number;
  /** Price of the new plan for a full period, in cents. */
  newPlanCents: number;
  periodStart: number; // ms epoch
  periodEnd: number; // ms epoch
  changeAt: number; // ms epoch, must lie within [periodStart, periodEnd]
}

export interface ProrationResult {
  /** Unused value of the old plan, credited to the member (cents, >= 0). */
  creditCents: number;
  /** Cost of the new plan for the remainder of the period (cents, >= 0). */
  chargeCents: number;
  /** Net amount due now (cents). Negative => carried as account credit. */
  netDueCents: number;
  remainingMs: number;
  periodMs: number;
}

export function prorate(input: ProrationInput): ProrationResult {
  const { currentPlanCents, newPlanCents, periodStart, periodEnd, changeAt } =
    input;

  if (!Number.isInteger(currentPlanCents) || !Number.isInteger(newPlanCents)) {
    throw new Error("plan prices must be integer cents");
  }
  if (currentPlanCents < 0 || newPlanCents < 0) {
    throw new Error("plan prices must be non-negative");
  }
  if (periodEnd <= periodStart) {
    throw new Error("periodEnd must be after periodStart");
  }
  if (changeAt < periodStart || changeAt > periodEnd) {
    throw new Error("changeAt must lie within the billing period");
  }

  const periodMs = periodEnd - periodStart;
  const remainingMs = periodEnd - changeAt;

  // Floor both: never over-credit, never over-charge.
  const creditCents = Math.floor((currentPlanCents * remainingMs) / periodMs);
  const chargeCents = Math.floor((newPlanCents * remainingMs) / periodMs);

  return {
    creditCents,
    chargeCents,
    netDueCents: chargeCents - creditCents,
    remainingMs,
    periodMs,
  };
}
