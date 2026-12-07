/**
 * A Bitbucket API call that came back with an error status. `providerMessage`
 * is Bitbucket's own text, shown to people as sent.
 */
export class BitbucketHttpError extends Error {
  constructor(
    readonly status: number,
    readonly providerMessage: string | undefined,
    /** A 429's `Retry-After`, in milliseconds. */
    readonly retryAfterMs: number | undefined,
  ) {
    super(providerMessage ? `Bitbucket ${status}: ${providerMessage}` : `Bitbucket request failed (${status})`);
    this.name = 'BitbucketHttpError';
  }
}

/** True for a refusal of the credential itself, not of one resource. */
export function isAuthRefusal(error: unknown): error is BitbucketHttpError {
  return error instanceof BitbucketHttpError && error.status === 401;
}

/**
 * Bitbucket's own message from an error body. Cloud answers
 * `{"type":"error","error":{"message":"...","detail":"..."}}`, with `fields` on
 * a validation error; Data Center answers `{"errors":[{"message":"..."}]}`; an
 * OAuth refusal is `{"error":"invalid_request","error_description":"Invalid refresh_token"}`.
 */
export function bitbucketMessageFrom(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const record = body as { error?: unknown; errors?: unknown; error_description?: unknown; message?: unknown };
  if (typeof record.error_description === 'string' && record.error_description.length > 0) return record.error_description;
  if (record.error !== null && typeof record.error === 'object') {
    const cloud = record.error as { message?: unknown; detail?: unknown; fields?: unknown };
    const parts: string[] = [];
    if (typeof cloud.message === 'string' && cloud.message.length > 0) parts.push(cloud.message);
    if (typeof cloud.detail === 'string' && cloud.detail.length > 0) parts.push(cloud.detail);
    if (cloud.fields !== null && typeof cloud.fields === 'object') {
      for (const [field, value] of Object.entries(cloud.fields as Record<string, unknown>)) {
        parts.push(`${field}: ${Array.isArray(value) ? value.join(', ') : String(value)}`);
      }
    }
    if (parts.length > 0) return parts.join(' ');
  }
  if (Array.isArray(record.errors)) {
    const lines = record.errors
      .map((entry: unknown) => (entry !== null && typeof entry === 'object' ? (entry as { message?: unknown }).message : undefined))
      .filter((line): line is string => typeof line === 'string' && line.length > 0);
    if (lines.length > 0) return lines.join('; ');
  }
  if (typeof record.message === 'string' && record.message.length > 0) return record.message;
  if (typeof record.error === 'string' && record.error.length > 0) return record.error;
  return undefined;
}
