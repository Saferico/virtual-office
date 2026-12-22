// Token buckets, keyed by whatever the caller chooses (a user id, an account
// name). Plain data, so the limits are unit-testable with a fake clock.

export function createLimiter({ capacity, refillPerSecond, now = () => Date.now() }) {
  const buckets = new Map();

  function bucketFor(key) {
    const time = now();
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { tokens: capacity, at: time };
      buckets.set(key, bucket);
    }
    const elapsed = Math.max(0, time - bucket.at) / 1000;
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerSecond);
    bucket.at = time;
    return bucket;
  }

  // Spend one token; false means the caller should be refused.
  function take(key) {
    const bucket = bucketFor(key);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  // Look without spending.
  function allowed(key) {
    return bucketFor(key).tokens >= 1;
  }

  function reset(key) {
    buckets.delete(key);
  }

  // Forget full buckets so the map does not grow forever.
  function prune() {
    for (const key of [...buckets.keys()]) {
      if (bucketFor(key).tokens >= capacity) buckets.delete(key);
    }
  }

  return { take, allowed, reset, prune, size: () => buckets.size };
}
