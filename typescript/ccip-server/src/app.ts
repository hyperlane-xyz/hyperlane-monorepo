import cors from '@fastify/cors';
import Fastify, { LogController } from 'fastify';
import type { Logger } from 'pino';

import {
  CCIP_BODY_LIMIT_BYTES,
  CCIP_KEEP_ALIVE_TIMEOUT_MS,
  CCIP_ROUTER_OPTIONS,
  type CcipApp,
} from './http.js';
import { registerRequestLogging, trustGceIngressProxy } from './utils/http.js';
import { registerRateLimiting } from './utils/rateLimit.js';

/**
 * Builds the Fastify app with the server-wide options, CORS, request logging
 * and rate limiting. Modules and the not found handler are registered after.
 */
export async function createCcipApp(logger: Logger): Promise<CcipApp> {
  const app = Fastify({
    bodyLimit: CCIP_BODY_LIMIT_BYTES,
    keepAliveTimeout: CCIP_KEEP_ALIVE_TIMEOUT_MS,
    logController: new LogController({ disableRequestLogging: true }),
    routerOptions: CCIP_ROUTER_OPTIONS,
    loggerInstance: logger,
    requestTimeout: 300_000,
    trustProxy: trustGceIngressProxy,
  });
  await app.register(cors);
  registerRequestLogging(app);
  await registerRateLimiting(app);
  return app;
}

export function registerNotFoundHandler(app: CcipApp): void {
  app.setNotFoundHandler(async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        url: request.raw.url,
      },
      'Undefined request',
    );
    return reply.code(404).send({ error: 'Endpoint not found' });
  });
}
