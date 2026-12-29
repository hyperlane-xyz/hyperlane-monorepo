import { z } from 'zod';

import { assert, isNullish } from '@hyperlane-xyz/utils';

import { ZHash } from '../../../metadata/customZodTypes.js';
import { ChainName } from '../../../types.js';

import { TxSubmitterType } from './TxSubmitterTypes.js';

const HTTP_URL_PREFIX_REGEX = /^https?:\/\//i;
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]']);

/** A loopback HTTP signer and the address it is expected to sign as. */
export interface HttpSignerUrl {
  /** The signer server URL, without the fragment. */
  url: URL;
  /** The signer address from the URL fragment. */
  expectedAddress: string;
}

/** Whether `value` reads as an HTTP signer URL rather than a private key. */
export function isHttpSignerUrl(value: string): boolean {
  return HTTP_URL_PREFIX_REGEX.test(value);
}

/**
 * Parses an HTTP signer URL: `http://127.0.0.1:<port>/#<address>` or
 * `http://[::1]:<port>/#<address>`, with the address of the signer as the
 * fragment.
 */
export function parseHttpSignerUrl(value: string): HttpSignerUrl {
  if (!isHttpSignerUrl(value)) {
    throw new Error('HTTP signer URL must use http://');
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid HTTP signer URL: ${value}`);
  }

  if (url.protocol !== 'http:') {
    throw new Error('HTTP signer URL must use http://');
  }
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) {
    throw new Error('HTTP signer URL must use 127.0.0.1 or ::1');
  }
  if (!url.port) {
    throw new Error('HTTP signer URL must include a port');
  }
  if (url.username || url.password) {
    throw new Error('HTTP signer URL must not contain credentials');
  }
  if (url.search) {
    throw new Error('HTTP signer URL must not contain a query');
  }
  if (url.pathname !== '/') {
    throw new Error('HTTP signer URL must not contain a path');
  }

  const expectedAddress = url.hash.slice(1);
  if (!expectedAddress) {
    throw new Error(
      'HTTP signer URL must include the expected signer address as a fragment',
    );
  }
  url.hash = '';

  return { url, expectedAddress };
}

export const PRIVATE_KEY_IS_SIGNER_URL_MESSAGE =
  'privateKey must not be an HTTP signer URL, set it as the signerUrl instead';

/** A private key, rejecting an HTTP signer URL without quoting the value. */
export const ZJsonRpcPrivateKey = z
  .string()
  .refine((value) => !isHttpSignerUrl(value), {
    message: PRIVATE_KEY_IS_SIGNER_URL_MESSAGE,
  })
  .pipe(ZHash);

export const ZHttpSignerUrl = z.string().superRefine((value, ctx) => {
  try {
    parseHttpSignerUrl(value);
  } catch (error: unknown) {
    ctx.addIssue({
      code: 'custom',
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

export function bothSignerSettingsMessage(chain: ChainName): string {
  return `${TxSubmitterType.JSON_RPC} submitter on ${chain} has both a privateKey and a signerUrl`;
}

/**
 * Asserts the signer settings of a jsonRpc submitter as its schema does, for
 * metadata that was not parsed: at most one of `privateKey` and `signerUrl`,
 * a `privateKey` that is not an HTTP signer URL and a valid `signerUrl`.
 */
export function assertJsonRpcSignerSettings({
  chain,
  privateKey,
  signerUrl,
}: {
  chain: ChainName;
  privateKey?: string;
  signerUrl?: string;
}): void {
  assert(
    isNullish(privateKey) || isNullish(signerUrl),
    bothSignerSettingsMessage(chain),
  );
  assert(
    isNullish(privateKey) || !isHttpSignerUrl(privateKey),
    `${TxSubmitterType.JSON_RPC} submitter on ${chain}: ${PRIVATE_KEY_IS_SIGNER_URL_MESSAGE}`,
  );
  if (isNullish(signerUrl)) return;
  try {
    parseHttpSignerUrl(signerUrl);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${TxSubmitterType.JSON_RPC} submitter on ${chain} has an invalid signerUrl: ${message}`,
    );
  }
}
