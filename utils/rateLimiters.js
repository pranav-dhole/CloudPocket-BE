import { rateLimit } from "express-rate-limit";

export const globalRateLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  limit: 70,
  message: "Too many requests!",
  statusCode: 429,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});

export const authRateLimiter = rateLimit({
  windowMs: 1 * 60 * 60 * 1000,
  limit: 5,
  message: "Too many requests!",
  statusCode: 429,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
});
