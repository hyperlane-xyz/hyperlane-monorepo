import dotenvFlow from 'dotenv-flow';
import { z } from 'zod';

dotenvFlow.config();

const ConfigSchema = z.object({
  DATABASE_QUERY_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(20_000),
  DATABASE_READ_REPLICA_URL: z.string().min(1).optional(),
  DATABASE_URL: z.string().min(1),
  DIAGNOSTICS_DATABASE_URL: z.string().min(1).optional(),
  EVENT_STREAM_BATCH_SIZE: z.coerce
    .number()
    .int()
    .min(1)
    .max(5_000)
    .default(500),
  EVENT_STREAM_MAX_AGENT_CLIENTS: z.coerce
    .number()
    .int()
    .min(1)
    .max(10_000)
    .default(100),
  PORT: z.coerce.number().int().positive().default(8383),
});

export const config = ConfigSchema.parse(process.env);
