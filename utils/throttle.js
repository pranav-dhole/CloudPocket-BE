export default function throttle({
  waitTime = 2000,
  maxDelay = 6000,
  ttlMs = 60000,
} = {}) {
  const throttleData = new Map();

  // Periodically evict inactive IP entries to prevent unbounded memory growth
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - ttlMs;
    for (const [ip, entry] of throttleData.entries()) {
      if (entry.lastTouch < cutoff) {
        throttleData.delete(ip);
      }
    }
  }, ttlMs);
  cleanupTimer.unref();

  return (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const prev = throttleData.get(key) || {
      previousDelay: 0,
      lastRequestTime: now - waitTime,
    };

    const timePassed = now - prev.lastRequestTime;
    const delay = Math.max(0, waitTime + prev.previousDelay - timePassed);

    if (delay > maxDelay) {
      return res.status(429).json({
        message: "Too many queued requests. Slow down and retry.",
      });
    }

    throttleData.set(key, {
      previousDelay: delay,
      lastRequestTime: now,
      lastTouch: now + delay,
    });

    if (delay === 0) {
      return next();
    }

    let closed = false;
    const onClose = () => {
      closed = true;
      clearTimeout(timer);
    };

    res.once("close", onClose);

    const timer = setTimeout(() => {
      res.removeListener("close", onClose);
      if (!closed && !res.writableFinished) {
        next();
      }
    }, delay);
  };
}
