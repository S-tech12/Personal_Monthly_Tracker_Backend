import { apiResponse } from '../utils/apiResponse.js';

const ipBuckets = new Map();

export const createRateLimiter = ({
  windowMs = 5 * 60 * 1000,
  max = 20,
  message = 'Too many requests, please try again later.'
} = {}) => {
  return (req, res, next) => {
    const key = req.ip || req.headers['x-forwarded-for'] || 'unknown';
    const now = Date.now();
    const entries = (ipBuckets.get(key) || []).filter((ts) => now - ts < windowMs);

    if (entries.length >= max) {
      return apiResponse(res, 429, message);
    }

    entries.push(now);
    ipBuckets.set(key, entries);
    return next();
  };
};

export const webAuthnAuthRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 20,
  message: 'Too many fingerprint authentication attempts. Please wait a few minutes.'
});

export const webAuthnGeneralRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 30,
  message: 'Too many fingerprint management requests. Please wait a few minutes.'
});
