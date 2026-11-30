import * as z from "zod";

export const loginSchema = z.object({
  email: z.email("Not an valid email"),
  password: z
    .string("Not an valid password")
    .min(4, "Please enter at least 4 characters password")
    .max(10, "Please enter less than 10 characters password"),
});

export const registerSchema = loginSchema.extend({
  name: z.string("Not an valid name").min(3).max(100),
});

export const otpSchema = z.object({
  email: z.email("Not an valid email"),
  otp: z.string("Not an valid OTP").min(4),
});

export const emailLookupSchema = z.string().trim().email("Not an valid email");
