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
    this.interval = 0;
    this.lastStart = 0;
    this.nextStart = 0;
    this.failures = 0;
    this.blocked = null;
  }

  async wait(signal) {
    while (true) {
      signal.throwIfAborted();
      if (this.blocked) throw this.blocked;
      const now = this.now();
      const pending = this.nextStart - now;
      if (pending <= 0) {
        this.lastStart = now;
        this.nextStart = now + this.interval;
        return;
      }
      await delay(Math.min(pending, 2 ** 31 - 1), undefined, { signal });
    }
  }

  observe(headers) {
    const limit = Number(headers.get('x-ratelimit-limit-requests'));
    if (!Number.isSafeInteger(limit) || limit < 1) return;
    this.interval = Math.ceil(60_000 / limit);
    this.nextStart = Math.max(this.nextStart, this.lastStart + this.interval);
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
    const wait = Math.max(retryAfter, backoff);
    // With no request-limit header, space queued calls apart after the cooldown.
    if (!this.interval) this.interval = Math.min(60_000, wait);
    this.nextStart = Math.max(this.nextStart, now + wait);
    const resource = type === 'requests' ? ' request' : type === 'tokens' ? ' token' : '';
    return new Error('OpenAI' + resource + ' rate limit reached. Retrying after a shared cooldown.');
  }

  succeeded() {
    this.failures = 0;
  }
}
