import { isHttpSignerUrl, parseHttpSignerUrl } from '@hyperlane-xyz/sdk';

export const SignerSourceType = {
  PRIVATE_KEY: 'privateKey',
  HTTP: 'http',
} as const;

export type SignerSourceType =
  (typeof SignerSourceType)[keyof typeof SignerSourceType];

export type SignerSource =
  | {
      type: typeof SignerSourceType.PRIVATE_KEY;
      privateKey: string;
    }
  | {
      type: typeof SignerSourceType.HTTP;
      url: URL;
      expectedAddress: string;
    };

export function parseSignerSource(value: string): SignerSource {
  if (!isHttpSignerUrl(value)) {
    return { type: SignerSourceType.PRIVATE_KEY, privateKey: value };
  }

  const { url, expectedAddress } = parseHttpSignerUrl(value);
  return { type: SignerSourceType.HTTP, url, expectedAddress };
}
