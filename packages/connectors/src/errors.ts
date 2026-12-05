export type ConnectorErrorKind =
  | 'rate_limited' // HTTP 429 or the provider's own rate-limit signal
  | 'forbidden' // HTTP 403 that is not a quota signal
  | 'quota_exhausted' // the provider's daily quota is used up
  | 'auth' // bad or missing credentials
  | 'not_found'
  | 'bad_request'
  | 'transient' // network failure, timeout, 5xx
  | 'aborted'
  | 'paid_disabled'; // PAID_SERVICES_ENABLED is false: nothing was called

export class ConnectorError extends Error {
  readonly kind: ConnectorErrorKind;
  readonly status: number | undefined;

  constructor(kind: ConnectorErrorKind, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ConnectorError';
    this.kind = kind;
    this.status = options.status;
  }

  /** Worth trying the same connector again after a pause. */
  get retryable(): boolean {
    return this.kind === 'transient' || this.kind === 'rate_limited';
  }

  /** The source is pushing back: halve the request rate (HTTP 429 or 403). */
  get throttles(): boolean {
    return this.kind === 'rate_limited' || this.kind === 'forbidden';
  }
}

/** Anything a connector throws that is not already classified is treated as transient. */
export function toConnectorError(err: unknown): ConnectorError {
  if (err instanceof ConnectorError) return err;
  if (err instanceof Error && err.name === 'AbortError') return new ConnectorError('aborted', 'Aborted', { cause: err });
  const message = err instanceof Error ? err.message : String(err);
  return new ConnectorError('transient', message, { cause: err });
}

export function kindFromStatus(status: number): ConnectorErrorKind {
  if (status === 429) return 'rate_limited';
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'transient';
  return 'bad_request';
}
