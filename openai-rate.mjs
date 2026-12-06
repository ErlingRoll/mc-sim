import { setTimeout as delay } from 'node:timers/promises';

const quotaCodes = new Set([
  'insufficient_quota', 'credit_balance_exhausted', 'usage_limit_exceeded',
  'organization_spend_limit_exceeded', 'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded',
]);

function retryDelay(header, now) {
  if (!header) return 0;
  if (/^\d+(?:\.\d+)?$/.test(header)) {
    const milliseconds = Math.ceil(Number(header) * 1000);
    return Number.isSafeInteger(milliseconds) ? milliseconds : 0;
  }
  return Math.max(0, Date.parse(header) - now) || 0;
}

export class OpenAIRate {
  constructor(now = Date.now) {
    this.now = now;
    this.retryAt = 0;
    this.failures = 0;
    this.blocked = null;
  }

  async wait(signal) {
    while (true) {
      signal.throwIfAborted();
      if (this.blocked) throw this.blocked;
      const pending = this.retryAt - this.now();
      if (pending <= 0) return;
      await delay(Math.min(pending, 2 ** 31 - 1), undefined, { signal });
    }
  }

  async onLimit(response) {
    const body = await response.json().catch(() => null);
    const code = body?.error?.code;
    const type = body?.error?.type;
    if (quotaCodes.has(code) || quotaCodes.has(type)) {
      this.blocked = new Error('OpenAI API quota or spend limit reached. Check billing and restart the run.');
      return this.blocked;
    }

    const now = this.now();
    const retryAfter = retryDelay(response.headers.get('retry-after'), now);
    const backoff = Math.min(60_000, 1_000 * 2 ** this.failures + Math.floor(Math.random() * 250));
    this.failures++;
    this.retryAt = Math.max(this.retryAt, now + Math.max(retryAfter, backoff));
    const resource = type === 'requests' ? ' request' : type === 'tokens' ? ' token' : '';
    return new Error('OpenAI' + resource + ' rate limit reached. Retrying after a shared cooldown.');
  }

  succeeded() {
    this.failures = 0;
  }
}
