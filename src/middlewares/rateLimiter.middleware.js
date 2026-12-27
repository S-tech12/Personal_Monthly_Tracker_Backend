import { apiResponse } from '../utils/apiResponse.js';

const ipBuckets = new Map();

export const createRateLimiter = ({
  windowMs = 5 * 60 * 1000,
  max = 20,
  message = 'Too many requests, please try again later.',
  keyGenerator = null
} = {}) => {
  return (req, res, next) => {
    const key = keyGenerator
      ? keyGenerator(req)
      : req.ip || req.headers['x-forwarded-for'] || 'unknown';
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

export const emailReportRateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => `email:${req.user?._id ? String(req.user._id) : req.ip || 'unknown'}`,
  message: 'Email limit reached (max 5 report emails per hour). Please try again later.'
});

export const aiPerMinuteRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 8,
  keyGenerator: (req) => `ai:${req.user?._id ? String(req.user._id) : req.ip || 'unknown'}`,
  message: 'Too many AI screenshot reads per minute. Please wait a few seconds.'
});
