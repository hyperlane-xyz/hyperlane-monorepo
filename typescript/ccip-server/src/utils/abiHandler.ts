import type { Interface } from '@ethersproject/abi';
import { type BaseContract, ethers } from 'ethers';
import type { FastifyReply } from 'fastify';

import {
  assert,
  redactErrorMessage,
  redactErrorStack,
} from '@hyperlane-xyz/utils';

import type { CcipApp, CcipRequest } from '../http.js';
import {
  AttestationPendingError,
  CommitmentAccessDeniedError,
  INTERNAL_SERVER_ERROR,
  InvalidOriginTxHashError,
  LookupPendingError,
} from './errors.js';

export interface AbiRequestBody {
  data?: unknown;
  sender?: unknown;
  signature?: unknown;
  origin_tx_hash?: unknown;
}

export interface AbiRoute {
  Body: AbiRequestBody;
  Params: { sender?: string; callData?: string };
  Querystring: { callData?: string };
}

export const ABI_ROUTE_OPTIONS = {
  schema: {
    response: {
      200: {
        additionalProperties: false,
        properties: { data: { type: 'string' } },
        required: ['data'],
        type: 'object',
      },
    },
  },
} as const;

export function registerAbiRoutes(
  app: CcipApp,
  path: string,
  handler: ReturnType<typeof createAbiHandler>,
) {
  app.get<AbiRoute>(
    `${path}/:sender/:callData.json`,
    ABI_ROUTE_OPTIONS,
    handler,
  );
  app.post<AbiRoute>(path, ABI_ROUTE_OPTIONS, handler);
}

/** Optional relayer hint for public lookups. CCS checks its signed hash separately. */
export function originTxHint(request: CcipRequest<AbiRoute>) {
  const hash = request.body?.origin_tx_hash;
  return typeof hash === 'string' && ethers.utils.isHexString(hash, 32)
    ? hash
    : undefined;
}

/**
 * Creates a Fastify handler that reads the call data from the body, path or
 * query, decodes its single `bytes` argument with the given Typechain contract
 * factory and function name, rejects it with HTTP 400 unless it is the
 * canonical ABI encoding of the decoded call, calls the service method with
 * the decoded message, and returns `{ data }` with the result ABI-encoded
 * unless `skipResultEncoding` is set.
 */
export function createAbiHandler<
  Factory extends {
    createInterface(): Interface;
    connect(...args: never[]): BaseContract;
  },
  F extends keyof ReturnType<Factory['connect']>['functions'] & string,
>(
  contractFactory: Factory,
  functionName: F,
  serviceMethod: (
    message: string,
    logger: CcipRequest['log'],
    request: CcipRequest<AbiRoute>,
  ) => Promise<unknown>,
  options: {
    skipResultEncoding?: boolean;
  } = {},
) {
  const iface = contractFactory.createInterface();
  const fragment = iface.getFunction(functionName);
  assert(
    fragment.inputs.length === 1 && fragment.inputs[0].type === 'bytes',
    `Expected a single bytes argument for ${functionName}`,
  );
  return async (request: CcipRequest<AbiRoute>, reply: FastifyReply) => {
    const handlerLogger = request.log;
    handlerLogger.setBindings({ function: functionName });
    const logContext = {
      requestId: request.id,
    };

    handlerLogger.info(logContext, 'Processing ABI handler request');

    try {
      const { skipResultEncoding = false } = options;
      // request body fields
      const body = request.body ?? {};
      const data: string =
        (typeof body.data === 'string' ? body.data : '') ||
        request.params.callData ||
        request.query.callData ||
        '';
      if (!data) {
        handlerLogger.warn(logContext, 'Missing callData in request');
        return reply.code(400).send({ error: 'Missing callData' });
      }

      const [message] = iface.decodeFunctionData(fragment, data);
      if (
        iface.encodeFunctionData(fragment, [message]).toLowerCase() !==
        data.toLowerCase()
      ) {
        handlerLogger.warn(logContext, 'Non-canonical callData in request');
        return reply.code(400).send({ error: 'Non-canonical callData' });
      }
      const result = await serviceMethod(message, handlerLogger, request);
      const encoded = skipResultEncoding
        ? result
        : iface.encodeFunctionResult(
            fragment,
            Array.isArray(result) ? result : [result],
          );
      return reply.send({ data: encoded });
    } catch (error: unknown) {
      if (error instanceof CommitmentAccessDeniedError) {
        return reply.code(403).send({ error: error.message });
      }
      if (error instanceof InvalidOriginTxHashError) {
        return reply.code(400).send({ error: error.message });
      }
      const message = redactErrorMessage(error);
      // Expected polling state: keep the response contract and request metrics,
      // but avoid repeatedly serializing calldata and stacks at error level.
      if (error instanceof AttestationPendingError) {
        handlerLogger.debug({ error: message }, 'CCTP attestation pending');
      } else if (error instanceof LookupPendingError) {
        handlerLogger.debug({ error: message }, 'Lookup pending');
      } else {
        handlerLogger.error(
          {
            ...logContext,
            error: message,
            stack: redactErrorStack(error),
          },
          `Error in ABI handler ${functionName}`,
        );
      }
      // Relayers read pending messages to decide whether to retry.
      return reply.code(500).send({
        error:
          error instanceof LookupPendingError
            ? error.message
            : INTERNAL_SERVER_ERROR,
      });
    }
  };
}
