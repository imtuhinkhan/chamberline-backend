import { z } from 'zod';

const text = (max: number) => z.string().trim().max(max).default('');

export const medicineSchema = z.object({
  form: z.enum(['tab', 'cap', 'syrup', 'susp', 'inj', 'drop', 'inhaler', 'cream', 'oint', 'gel', 'sachet', 'other']).default('tab'),
  name: z.string().trim().min(1, 'Enter the medicine name').max(80),
  strength: text(40),
  /** Bangladeshi dose pattern, morning+noon+night: "1+0+1", "0+0+1", "½+0+½". */
  dose: z.string().trim().min(1, 'Enter how much and how often, like 1+0+1').max(40),
  timing: z.enum(['before_meal', 'after_meal', 'with_meal', 'empty_stomach', 'bedtime', 'any']).default('after_meal'),
  durationDays: z.coerce.number().int().min(1).max(365).nullish(),
  /** Keep taking until told to stop (long-term medicine). */
  continuing: z.boolean().default(false),
  note: text(120),
});

/** Everything the doctor writes. Stored encrypted; never logged, audited or sent by SMS. */
export const prescriptionContentSchema = z.object({
  complaints: text(1500),
  history: text(1500),
  examination: text(1500),
  vitals: z
    .object({
      bp: z.string().trim().regex(/^$|^\d{2,3}\/\d{2,3}$/, 'Write blood pressure like 120/80').default(''),
      pulse: z.coerce.number().int().min(20).max(250).nullish(),
      tempF: z.coerce.number().min(90).max(110).nullish(),
      weightKg: z.coerce.number().min(0.5).max(300).nullish(),
      spo2: z.coerce.number().int().min(50).max(100).nullish(),
    })
    .default({ bp: '' }),
  diagnosis: text(500),
  medicines: z.array(medicineSchema).max(30).default([]),
  tests: z.array(z.string().trim().min(1).max(100)).max(30).default([]),
  advice: text(1500),
  followUp: z
    .object({ inDays: z.coerce.number().int().min(1).max(365).nullish(), note: text(200) })
    .default({ note: '' }),
});

export type PrescriptionContent = z.infer<typeof prescriptionContentSchema>;

export const emptyContent = (): PrescriptionContent => prescriptionContentSchema.parse({});

/** A prescription can be finalized only once it says something the patient can act on. */
export function finalizeProblem(c: PrescriptionContent): string | null {
  if (!c.diagnosis && c.medicines.length === 0 && c.tests.length === 0 && !c.advice) {
    return 'Add a diagnosis, a medicine, a test or advice before finalizing';
  }
  return null;
}
