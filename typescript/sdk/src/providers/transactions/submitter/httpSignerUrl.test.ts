import { expect } from 'chai';

import { assert } from '@hyperlane-xyz/utils';

import { TxSubmitterType } from './TxSubmitterTypes.js';
import {
  PRIVATE_KEY_IS_SIGNER_URL_MESSAGE,
  assertJsonRpcSignerSettings,
  isHttpSignerUrl,
  parseHttpSignerUrl,
} from './httpSignerUrl.js';

const CHAIN = 'test1';
const PRIVATE_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SIGNER_URL = 'http://127.0.0.1:3333/#0x1234';

function getError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error: unknown) {
    return error;
  }
  return undefined;
}

describe('parseHttpSignerUrl', () => {
  for (const [url, expectedHref, expectedAddress] of [
    ['http://127.0.0.1:3333#0x1234', 'http://127.0.0.1:3333/', '0x1234'],
    ['http://[::1]:3333/#svmAddress', 'http://[::1]:3333/', 'svmAddress'],
  ]) {
    it(`accepts loopback signer URL ${url}`, () => {
      const result = parseHttpSignerUrl(url);
      expect(result.url.href).to.equal(expectedHref);
      expect(result.expectedAddress).to.equal(expectedAddress);
    });
  }

  interface RejectCase {
    url: string;
    expectedError: string;
  }

  const rejectCases: RejectCase[] = [
    {
      url: 'https://127.0.0.1:3333#0x1234',
      expectedError: 'HTTP signer URL must use http://',
    },
    {
      url: 'http://localhost:3333#0x1234',
      expectedError: 'HTTP signer URL must use 127.0.0.1 or ::1',
    },
    {
      url: 'http://192.168.1.1:3333#0x1234',
      expectedError: 'HTTP signer URL must use 127.0.0.1 or ::1',
    },
    {
      url: 'http://127.0.0.1#0x1234',
      expectedError: 'HTTP signer URL must include a port',
    },
    {
      url: 'http://127.0.0.1:3333',
      expectedError:
        'HTTP signer URL must include the expected signer address as a fragment',
    },
    {
      url: 'http://127.0.0.1:3333#',
      expectedError:
        'HTTP signer URL must include the expected signer address as a fragment',
    },
    {
      url: 'http://user:password@127.0.0.1:3333#0x1234',
      expectedError: 'HTTP signer URL must not contain credentials',
    },
    {
      url: 'http://127.0.0.1:3333?token=secret#0x1234',
      expectedError: 'HTTP signer URL must not contain a query',
    },
    {
      url: 'http://[::1]:3333/registry/#svmAddress',
      expectedError: 'HTTP signer URL must not contain a path',
    },
    {
      url: PRIVATE_KEY,
      expectedError: 'HTTP signer URL must use http://',
    },
  ];

  for (const { url, expectedError } of rejectCases) {
    it(`rejects signer URL ${url}`, () => {
      const error = getError(() => parseHttpSignerUrl(url));
      assert(error instanceof Error, 'Expected the URL to be rejected');
      expect(error.message).to.equal(expectedError);
      expect(error.message).to.not.include(PRIVATE_KEY.slice(2));
    });
  }
});

describe('isHttpSignerUrl', () => {
  for (const [value, expected] of [
    ['http://127.0.0.1:3333#0x1234', true],
    ['HTTPS://127.0.0.1:3333#0x1234', true],
    [PRIVATE_KEY, false],
    ['test test test', false],
  ] as const) {
    it(`returns ${expected} for ${value}`, () => {
      expect(isHttpSignerUrl(value)).to.equal(expected);
    });
  }
});

describe('assertJsonRpcSignerSettings', () => {
  interface Case {
    name: string;
    privateKey?: string;
    signerUrl?: string;
    expectedError?: string;
  }

  const cases: Case[] = [
    { name: 'accepts no signer settings' },
    { name: 'accepts a privateKey', privateKey: PRIVATE_KEY },
    { name: 'accepts a signerUrl', signerUrl: SIGNER_URL },
    {
      name: 'rejects both a privateKey and a signerUrl',
      privateKey: PRIVATE_KEY,
      signerUrl: SIGNER_URL,
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${CHAIN} has both a privateKey and a signerUrl`,
    },
    {
      name: 'rejects an HTTP signer URL as the privateKey',
      privateKey: SIGNER_URL,
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${CHAIN}: ${PRIVATE_KEY_IS_SIGNER_URL_MESSAGE}`,
    },
    {
      name: 'rejects a signerUrl that is not an HTTP signer URL',
      signerUrl: PRIVATE_KEY,
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${CHAIN} has an invalid signerUrl: HTTP signer URL must use http://`,
    },
    {
      name: 'rejects a signerUrl without its signer address',
      signerUrl: 'http://127.0.0.1:3333',
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${CHAIN} has an invalid signerUrl: HTTP signer URL must include the expected signer address as a fragment`,
    },
  ];

  for (const { name, privateKey, signerUrl, expectedError } of cases) {
    it(name, () => {
      const error = getError(() =>
        assertJsonRpcSignerSettings({ chain: CHAIN, privateKey, signerUrl }),
      );
      if (!expectedError) {
        expect(error).to.equal(undefined);
        return;
      }
      assert(error instanceof Error, 'Expected the settings to be rejected');
      expect(error.message).to.equal(expectedError);
      expect(error.message).to.not.include(PRIVATE_KEY.slice(2));
    });
  }
});
