/**
 * Every failure the API reports on purpose is an AppError: an HTTP status, a stable machine-readable
 * `code` clients can switch on, and a human message. Anything else that escapes is a bug and becomes
 * a generic 500 (see http.ts) so internals never leak.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  /**
   * True for refusals that are a real, repeatable answer to a well-formed request (insufficient funds).
   * With an Idempotency-Key these are stored and replayed, so a retry gets the same answer instead of
   * silently succeeding later. Validation and not-found errors are not recorded: nothing was attempted.
   */
  readonly recordable: boolean;

  constructor(
    status: number,
    code: string,
    message: string,
    options: { details?: Record<string, unknown>; recordable?: boolean } = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = options.details;
    this.recordable = options.recordable ?? false;
  }

  toBody(): { error: { code: string; message: string; details?: Record<string, unknown> } } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export const badRequest = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(400, code, message, details ? { details } : {});

export const notFound = (code: string, message: string) => new AppError(404, code, message);
