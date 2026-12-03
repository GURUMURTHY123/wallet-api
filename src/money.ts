import { AppError } from './errors.ts';

export const CURRENCY = 'INR';

/**
 * Money is a whole number of paise (₹1 = 100 paise). Never a float: 0.1 + 0.2 is not 0.3.
 *
 * The ceiling is below 2^53 (9,007,199,254,740,992) so every balance, and the sum of any two, is exactly
 * representable as a JavaScript number. ₹10 trillion is far beyond anything a test wallet needs, and
 * it means "balance overflow" is a clean refusal instead of silent precision loss.
 * The same number is a CHECK constraint in the database, so it holds even for code that skips this file.
 */
export const MAX_BALANCE_PAISE = 1_000_000_000_000_000;

/** Validate an amount of paise from untrusted input. Returns it unchanged when valid. */
export function assertAmount(value: unknown, field = 'amountPaise'): number {
  if (typeof value !== 'number') {
    throw new AppError(
      400,
      'invalid_amount',
      `${field} must be a whole number of paise (for example 5000 for ₹50), got ${describe(value)}`,
    );
  }
  // Rejects NaN, ±Infinity (JSON `1e999` parses to Infinity), fractions (1.5) and anything past 2^53 that
  // JSON.parse has already silently rounded (9007199254740993 becomes 9007199254740992).
  if (!Number.isSafeInteger(value)) {
    throw new AppError(400, 'invalid_amount', `${field} must be a whole number of paise, with no fraction`);
  }
  if (value <= 0) {
    throw new AppError(400, 'invalid_amount', `${field} must be greater than zero`);
  }
  if (value > MAX_BALANCE_PAISE) {
    throw new AppError(400, 'amount_too_large', `${field} must not exceed ${MAX_BALANCE_PAISE} paise`);
  }
  return value;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'nothing (missing)';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}
