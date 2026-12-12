import { BadRequestException, PipeTransform } from '@nestjs/common';
import { z, ZodType } from 'zod';
import { normalizeBdPhone } from './phone';

/** Validates a request body or query against a zod schema and returns the parsed value. */
export class ZodPipe<T extends ZodType> implements PipeTransform {
  constructor(private readonly schema: T) {}
  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException({
        message: 'Some fields need fixing',
        fields: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    return result.data;
  }
}

export const zPhone = z
  .string()
  .trim()
  .transform((v, ctx) => {
    const p = normalizeBdPhone(v);
    if (!p) {
      ctx.addIssue({ code: 'custom', message: 'Enter a Bangladeshi mobile number, like 01712345678' });
      return z.NEVER;
    }
    return p;
  });

export const zOtp = z.string().trim().regex(/^\d{6}$/, 'The code has 6 digits');
export const zPassword = z.string().min(8, 'Use at least 8 characters').max(128);
export const zName = z.string().trim().min(2, 'Enter a name').max(120);
export const zBmdc = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]?-?\d{3,7}$/, 'Enter the BMDC registration number, like A-12345 or 12345')
  .transform((v) => v.replace('-', ''));
export const zTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour time, like 17:30');
export const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-12');
export const zUuid = z.uuid();
