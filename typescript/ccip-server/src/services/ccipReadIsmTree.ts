import { type providers, utils } from 'ethers';
import type { Logger } from 'pino';

import {
  IAggregationIsm__factory,
  IInterchainSecurityModule__factory,
  IRoutingIsm__factory,
  Mailbox__factory,
} from '@hyperlane-xyz/core';
import { ModuleType } from '@hyperlane-xyz/sdk';
import {
  assert,
  bytes32ToAddress,
  eqAddress,
  normalizeAddressEvm,
  parseMessage,
  redactErrorMessage,
} from '@hyperlane-xyz/utils';

import { RpcUnavailableError, readOnchain } from '../utils/rpcErrors.js';

/** The relayer's `ISM_MAX_DEPTH`: the root ISM is at depth 0. */
const CCIP_READ_ISM_MAX_DEPTH = 13;
/** The relayer's `ISM_MAX_COUNT`. */
const CCIP_READ_ISM_MAX_COUNT = 100;

/**
 * Runs an ISM read. A failure the chain answered (a revert, or no such
 * function) yields `undefined`; a failure no RPC provider answered propagates.
 */
async function readIsm<T>(
  read: () => Promise<T>,
  ism: string,
  log: Logger,
): Promise<T | undefined> {
  try {
    return await readOnchain(read);
  } catch (error: unknown) {
    if (error instanceof RpcUnavailableError) throw error;
    log.debug(
      { ism, error: redactErrorMessage(error) },
      'The chain did not answer an ISM read',
    );
    return undefined;
  }
}

const aggregationInterface = IAggregationIsm__factory.createInterface();
/**
 * The length of a `modulesAndThreshold` answer listing the most modules the
 * walk reads: the list offset, the threshold, the count and one word per
 * module.
 */
const MAX_MODULES_ANSWER_BYTES = (3 + CCIP_READ_ISM_MAX_COUNT) * 32;

/**
 * Whether `ism` is a CCIP-read ISM of the ISM tree that verifies `message` on
 * its destination: from the mailbox's recipient ISM, through routing ISMs'
 * routes and every module of aggregation ISMs. The walk stops at the first
 * match, so later branches are not read. An aggregation ISM whose answer is
 * longer than a list of 100 modules is skipped like one whose modules read the
 * chain reverts.
 *
 * The walk is level-order and reads each ISM once, so each is reached at its
 * smallest depth. Like the relayer, it does not read ISMs beyond its limits
 * (depth 13 and beyond, or after 100 ISMs), nor the route or modules of an ISM
 * when no ISM they name would be read: at the deepest walked depth, or once
 * the ISMs read and those already due to be read reach 100. An ISM whose read
 * no RPC provider answered is skipped; if `ism` is not found, the first such
 * failure is thrown instead of answering `false`, since that ISM might have
 * led to it.
 */
export async function treeContainsCcipReadIsm({
  provider,
  mailbox,
  message,
  ism: target,
  log,
}: {
  provider: providers.Provider;
  mailbox: string;
  message: string;
  ism: string;
  log: Logger;
}): Promise<boolean> {
  const recipient = bytes32ToAddress(parseMessage(message).recipient);
  const root = await readOnchain(() =>
    Mailbox__factory.connect(mailbox, provider).recipientIsm(recipient),
  );
  let unavailable: RpcUnavailableError | undefined;
  const notFound = () => {
    if (unavailable) throw unavailable;
    return false;
  };
  const visited = new Set<string>();
  let level = [root];
  for (
    let depth = 0;
    depth < CCIP_READ_ISM_MAX_DEPTH && level.length > 0;
    depth++
  ) {
    const pending = new Set(level.map((ism) => normalizeAddressEvm(ism)));
    const next: string[] = [];
    const queued = new Set<string>();
    // The ISMs of a level are distinct and unread when it starts, and all are
    // read before any ISM they queue.
    const readByLevelEnd = visited.size + level.length;
    const canQueueChild = () =>
      depth + 1 < CCIP_READ_ISM_MAX_DEPTH &&
      readByLevelEnd + queued.size < CCIP_READ_ISM_MAX_COUNT;
    // ISMs of this level are not queued, so no queued ISM is also read in this
    // level and counted twice toward the limit.
    const enqueue = (isms: readonly string[]) => {
      for (const ism of isms) {
        if (!canQueueChild()) break;
        const key = normalizeAddressEvm(ism);
        if (visited.has(key) || pending.has(key) || queued.has(key)) continue;
        queued.add(key);
        next.push(ism);
      }
    };
    for (const ism of level) {
      const key = normalizeAddressEvm(ism);
      if (visited.has(key)) continue;
      if (visited.size >= CCIP_READ_ISM_MAX_COUNT) return notFound();
      visited.add(key);
      try {
        const moduleType = await readIsm(
          () =>
            IInterchainSecurityModule__factory.connect(
              ism,
              provider,
            ).moduleType(),
          ism,
          log,
        );
        if (moduleType === ModuleType.CCIP_READ) {
          if (eqAddress(ism, target)) return true;
        } else if (canQueueChild() && moduleType === ModuleType.ROUTING) {
          const routed = await readIsm(
            () => IRoutingIsm__factory.connect(ism, provider).route(message),
            ism,
            log,
          );
          if (routed !== undefined) enqueue([routed]);
        } else if (canQueueChild() && moduleType === ModuleType.AGGREGATION) {
          const aggregation = await readIsm(
            async () => {
              const answer = await provider.call({
                to: ism,
                data: aggregationInterface.encodeFunctionData(
                  'modulesAndThreshold',
                  [message],
                ),
              });
              if (utils.hexDataLength(answer) > MAX_MODULES_ANSWER_BYTES) {
                log.debug(
                  { ism },
                  'The aggregation ISM answer lists more than 100 modules',
                );
                return undefined;
              }
              return aggregationInterface.decodeFunctionResult(
                'modulesAndThreshold',
                answer,
              );
            },
            ism,
            log,
          );
          if (aggregation !== undefined) {
            const { modules } = aggregation;
            assert(
              Array.isArray(modules) &&
                modules.every((module) => typeof module === 'string'),
              `Aggregation ISM ${ism} answered modules that are not addresses`,
            );
            enqueue(modules);
          }
        }
      } catch (error: unknown) {
        if (!(error instanceof RpcUnavailableError)) throw error;
        log.debug(
          { ism, error: redactErrorMessage(error) },
          'Could not read an ISM of the tree',
        );
        unavailable ??= error;
      }
    }
    level = next;
  }
  return notFound();
}
