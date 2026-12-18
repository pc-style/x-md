export class ConvertError extends Error {
  readonly status: number
  readonly code?: string
  /** Seconds until the client may retry; set on 429 responses. */
  readonly retryAfter?: number
  /**
   * Name of the `RateLimit` policy that rejected the request. The response layer
   * needs it to report that one policy as exhausted: the limits charge far below
   * the handler, so the error is the only thing that knows which one ran out.
   */
  readonly policy?: string

  constructor(status: number, message: string, code?: string, retryAfter?: number, policy?: string) {
    super(message)
    this.name = 'ConvertError'
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
    this.policy = policy
  }
}

export type NotFoundResolution = 'all_providers_not_found' | 'provider_unavailable'

const notFoundResolutions = new WeakMap<ConvertError, NotFoundResolution>()

function isProviderNotFound(error: unknown): error is ConvertError {
  return error instanceof ConvertError && error.status === 404 && error.code !== 'private_tweet'
}

export function providerNotFoundResolution(error: ConvertError): NotFoundResolution | undefined {
  return notFoundResolutions.get(error)
}

export function noteProviderNotFound(error: unknown, previousFailures: readonly unknown[]): void {
  if (!isProviderNotFound(error)) return
  const unavailable = providerNotFoundResolution(error) === 'provider_unavailable'
    || previousFailures.some(failure => !isProviderNotFound(failure) || providerNotFoundResolution(failure) === 'provider_unavailable')
  notFoundResolutions.set(error, unavailable ? 'provider_unavailable' : 'all_providers_not_found')
}

/** Only the shared live pool is exhausted; the caller still has allowance. */
export class SharedSearchCapacityError extends ConvertError {}

/** Admission was denied before the search provider received a request. */
export class SearchAdmissionError extends ConvertError {
  constructor(retryAfter: number) {
    super(503, 'X search is temporarily unavailable upstream. Retry shortly.', 'search_unavailable', retryAfter)
  }
}

/** A known thread needs parent context, but the provider cannot supply it yet. */
export class ParentContextThrottleError extends ConvertError {
  constructor(error: ConvertError) {
    super(error.status, error.message, error.code, error.retryAfter, error.policy)
  }
}
