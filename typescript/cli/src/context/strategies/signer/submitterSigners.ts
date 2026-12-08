import { type Signer } from 'ethers';

import { AltVMJsonRpcSubmitter } from '@hyperlane-xyz/deploy-sdk';
import {
  type AltVM,
  ProtocolType,
  getProtocolProvider,
  hasProtocol,
} from '@hyperlane-xyz/provider-sdk';
import {
  type AnnotatedTx,
  type TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import {
  type ChainName,
  EV5JsonRpcTxSubmitter,
  type MultiProtocolProvider,
  type MultiProvider,
  type SubmitterFactory,
  type SubmitterMetadata,
  TxSubmitterType,
  assertJsonRpcSignerSettings,
  eqSenderAddress,
  parseHttpSignerUrl,
} from '@hyperlane-xyz/sdk';
import {
  type Address,
  assert,
  isEVMLike,
  isNullish,
  normalizeAddress,
} from '@hyperlane-xyz/utils';

import {
  type ExtendedNestedSubmitterMetadata,
  type ExtendedSubmissionStrategy,
} from '../../../submitters/types.js';
import {
  type AltVmProtocolRegistry,
  createAltVmSignerFromKey,
} from '../../altvm.js';

import { type IMultiProtocolSigner } from './BaseMultiProtocolSigner.js';
import { HttpSignerClient } from './HttpSignerClient.js';
import { MultiProtocolSignerFactory } from './MultiProtocolSignerFactory.js';

type AltVmSigner = AltVM.ISigner<AnnotatedTx, TxReceipt>;

/** The jsonRpc submitter settings a signer of its own can be built from. */
export const SignerSettingField = {
  PrivateKey: 'privateKey',
  SignerUrl: 'signerUrl',
} as const;

export type SignerSettingField =
  (typeof SignerSettingField)[keyof typeof SignerSettingField];

export type JsonRpcSignerSetting = {
  field: SignerSettingField;
  value: string;
};

/** The signer settings of a jsonRpc submitter with a privateKey or signerUrl. */
export type KeyedJsonRpcSubmitter = {
  chain: ChainName;
  signer: JsonRpcSignerSetting;
  userAddress?: Address;
  accountAddress?: Address;
};

/** The fields of a jsonRpc submitter that select its signer. */
export type JsonRpcSignerFields = {
  chain: ChainName;
  privateKey?: string;
  signerUrl?: string;
  userAddress?: Address;
  accountAddress?: Address;
};

/**
 * The keyed settings of a jsonRpc submitter, or undefined when it signs with
 * the chain signer. Its signer settings are asserted first, so a privateKey
 * is never an HTTP signer URL and a signerUrl always is one.
 */
export function toKeyedJsonRpcSubmitter(
  fields: JsonRpcSignerFields,
): KeyedJsonRpcSubmitter | undefined {
  assertJsonRpcSignerSettings(fields);
  const { chain, privateKey, signerUrl, userAddress, accountAddress } = fields;
  let signer: JsonRpcSignerSetting;
  if (!isNullish(privateKey)) {
    signer = { field: SignerSettingField.PrivateKey, value: privateKey };
  } else if (!isNullish(signerUrl)) {
    signer = { field: SignerSettingField.SignerUrl, value: signerUrl };
  } else {
    return undefined;
  }
  return { chain, signer, userAddress, accountAddress };
}

/**
 * The Starknet account contract a keyed submitter sends from: its
 * accountAddress, else its userAddress.
 */
function getStarknetAccount(
  submitter: KeyedJsonRpcSubmitter,
): Address | undefined {
  return submitter.accountAddress ?? submitter.userAddress;
}

function normalizeStarknetAccount(account: Address | undefined): string | null {
  return isNullish(account)
    ? null
    : normalizeAddress(account, ProtocolType.Starknet);
}

/**
 * Whether two keyed submitters sign with the same signer. A Starknet signer
 * sends from an account contract, so their accounts must match too.
 */
function hasSameSigner(
  protocol: ProtocolType,
  a: KeyedJsonRpcSubmitter,
  b: KeyedJsonRpcSubmitter,
): boolean {
  return (
    a.chain === b.chain &&
    a.signer.field === b.signer.field &&
    a.signer.value === b.signer.value &&
    (protocol !== ProtocolType.Starknet ||
      normalizeStarknetAccount(getStarknetAccount(a)) ===
        normalizeStarknetAccount(getStarknetAccount(b)))
  );
}

/**
 * Builds the signers of the jsonRpc submitters that have their own privateKey
 * or signerUrl, once per chain and setting. The keys never leave this cache.
 */
export class SubmitterSignerResolver {
  private readonly evmSignerStrategies = new Map<
    ProtocolType,
    IMultiProtocolSigner
  >();
  private readonly evmSigners = new Map<
    ChainName,
    Map<string, Promise<Signer>>
  >();
  private readonly altVmSigners = new Map<
    ChainName,
    Map<string, Promise<AltVmSigner>>
  >();
  private readonly altVmChainSigners = new Map<
    ChainName,
    { submitter: KeyedJsonRpcSubmitter; signer: AltVmSigner }
  >();
  private readonly httpClients = new Map<string, HttpSignerClient>();
  private readonly httpSignerChecks = new Map<string, Promise<void>>();

  constructor(
    private readonly multiProvider: MultiProvider,
    private readonly multiProtocolProvider: MultiProtocolProvider,
    private readonly protocolRegistry: AltVmProtocolRegistry = {
      getProtocolProvider,
      hasProtocol,
    },
  ) {}

  /**
   * Makes `signer`, the AltVM chain signer created from the chain's top-level
   * jsonRpc `submitter`, the signer of the submitters with the same signer
   * settings.
   */
  registerAltVmChainSigner(
    submitter: KeyedJsonRpcSubmitter,
    signer: AltVmSigner,
  ): void {
    this.altVmChainSigners.set(submitter.chain, { submitter, signer });
  }

  async getEvmSigner(
    chain: ChainName,
    setting: JsonRpcSignerSetting,
  ): Promise<Signer> {
    const protocol = this.multiProvider.getProtocol(chain);
    assert(isEVMLike(protocol), `Chain ${chain} is not an EVM-like chain`);
    const cacheKey = JSON.stringify([setting.field, setting.value]);
    const signers = this.cachedSigners(this.evmSigners, chain);
    const cached = signers.get(cacheKey);
    if (cached) return cached;

    let strategy = this.evmSignerStrategies.get(protocol);
    if (!strategy) {
      strategy = MultiProtocolSignerFactory.getSignerStrategy(
        protocol,
        this.multiProtocolProvider,
      );
      this.evmSignerStrategies.set(protocol, strategy);
    }
    const signer = strategy.getSigner(
      setting.field === SignerSettingField.SignerUrl
        ? { chain, signerUrl: setting.value }
        : { chain, privateKey: setting.value },
    );
    this.cacheUntilRejected(signers, cacheKey, signer);
    return signer;
  }

  /**
   * A Starknet signer other than the chain signer sends from the account
   * contract at the submitter's accountAddress, else its userAddress.
   */
  async getAltVmSigner(submitter: KeyedJsonRpcSubmitter): Promise<AltVmSigner> {
    const { chain, signer: setting } = submitter;
    const metadata = this.multiProvider.getChainMetadata(chain);
    const chainSigner = this.altVmChainSigners.get(chain);
    if (
      chainSigner &&
      hasSameSigner(metadata.protocol, chainSigner.submitter, submitter)
    ) {
      return chainSigner.signer;
    }

    assert(
      this.protocolRegistry.hasProtocol(metadata.protocol),
      `No protocol provider is registered for ${metadata.protocol} chain ${chain}`,
    );
    let accountAddress: Address | undefined;
    if (metadata.protocol === ProtocolType.Starknet) {
      accountAddress = getStarknetAccount(submitter);
      assert(
        accountAddress,
        `${TxSubmitterType.JSON_RPC} submitter on Starknet chain ${chain} has a ${setting.field} but no accountAddress or userAddress for its account`,
      );
    }
    const cacheKey = JSON.stringify([
      setting.field,
      setting.value,
      normalizeStarknetAccount(accountAddress),
    ]);
    const signers = this.cachedSigners(this.altVmSigners, chain);
    const cached = signers.get(cacheKey);
    if (cached) return cached;

    // A privateKey is never an HTTP signer URL (see toKeyedJsonRpcSubmitter),
    // so the shared parser reads each setting as the source it names.
    const signer = createAltVmSignerFromKey({
      metadata,
      key: setting.value,
      accountAddress,
      httpClients: this.httpClients,
      protocolRegistry: this.protocolRegistry,
    });
    this.cacheUntilRejected(signers, cacheKey, signer);
    return signer;
  }

  async getSignerAddress(submitter: KeyedJsonRpcSubmitter): Promise<Address> {
    if (isEVMLike(this.multiProvider.getProtocol(submitter.chain))) {
      const signer = await this.getEvmSigner(submitter.chain, submitter.signer);
      return signer.getAddress();
    }
    const signer = await this.getAltVmSigner(submitter);
    return signer.getSignerAddress();
  }

  /**
   * Asserts that the HTTP signer of a submitter with a signerUrl signs on its
   * chain as the address of the URL fragment, once per chain and URL. The
   * signer only reports its address when signing, so a wrong server is
   * caught here before anything is sent.
   */
  async assertHttpSignerAccount(
    submitter: KeyedJsonRpcSubmitter,
  ): Promise<void> {
    const { chain, signer: setting } = submitter;
    if (setting.field !== SignerSettingField.SignerUrl) return;
    const { url, expectedAddress } = parseHttpSignerUrl(setting.value);
    const checkKey = JSON.stringify([chain, url.href, expectedAddress]);
    const cached = this.httpSignerChecks.get(checkKey);
    if (cached) return cached;

    let client = this.httpClients.get(url.href);
    if (!client) {
      client = new HttpSignerClient(url);
      this.httpClients.set(url.href, client);
    }
    const protocol = this.multiProvider.getProtocol(chain);
    const check = client.getAccount(chain).then(({ address }) => {
      assert(
        eqSenderAddress(protocol, address, expectedAddress),
        `HTTP signer at ${url.origin} signs on ${chain} as ${address}, but the signerUrl of a ${TxSubmitterType.JSON_RPC} submitter on ${chain} is for ${expectedAddress}`,
      );
    });
    this.httpSignerChecks.set(checkKey, check);
    check.catch(() => this.httpSignerChecks.delete(checkKey));
    return check;
  }

  // A failed creation is evicted so a retried submission creates it again;
  // its caller still receives the rejection.
  private cacheUntilRejected<T>(
    signers: Map<string, Promise<T>>,
    cacheKey: string,
    signer: Promise<T>,
  ): void {
    signers.set(cacheKey, signer);
    signer.catch(() => signers.delete(cacheKey));
  }

  private cachedSigners<T>(
    cache: Map<ChainName, Map<string, Promise<T>>>,
    chain: ChainName,
  ): Map<string, Promise<T>> {
    let signers = cache.get(chain);
    if (!signers) {
      signers = new Map();
      cache.set(chain, signers);
    }
    return signers;
  }
}

/** Asserts that a keyed submitter with a userAddress signs as it. */
function assertSignerMatchesUserAddress(
  multiProvider: MultiProvider,
  { chain, signer, userAddress }: KeyedJsonRpcSubmitter,
  signerAddress: Address,
): void {
  if (isNullish(userAddress)) return;
  assert(
    eqSenderAddress(
      multiProvider.getProtocol(chain),
      signerAddress,
      userAddress,
    ),
    `${TxSubmitterType.JSON_RPC} submitter on ${chain} has a ${signer.field} for ${signerAddress}, but its userAddress is ${userAddress}`,
  );
}

function getKeyedJsonRpcSubmitter(
  metadata: SubmitterMetadata,
): KeyedJsonRpcSubmitter | undefined {
  assert(
    metadata.type === TxSubmitterType.JSON_RPC,
    `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.JSON_RPC}`,
  );
  return toKeyedJsonRpcSubmitter(metadata);
}

/**
 * The jsonRpc submitter factory of EVM-like chains: a submitter with a
 * privateKey or signerUrl signs with it, any other with the chain signer.
 */
export function buildEvmJsonRpcSubmitterFactory(
  resolver: SubmitterSignerResolver,
): SubmitterFactory {
  return async (multiProvider, metadata) => {
    const keyed = getKeyedJsonRpcSubmitter(metadata);
    if (!keyed) return new EV5JsonRpcTxSubmitter(multiProvider, metadata);

    const signer = await resolver.getEvmSigner(keyed.chain, keyed.signer);
    assertSignerMatchesUserAddress(
      multiProvider,
      keyed,
      await signer.getAddress(),
    );
    return new EV5JsonRpcTxSubmitter(multiProvider, metadata, signer);
  };
}

/**
 * The jsonRpc submitter factory of an AltVM chain: a submitter with a
 * privateKey or signerUrl signs with it, any other with `chainSigner`.
 */
export function buildAltVmJsonRpcSubmitterFactory(
  resolver: SubmitterSignerResolver,
  chainSigner: AltVmSigner,
): (
  multiProvider: MultiProvider,
  metadata: SubmitterMetadata,
) => Promise<AltVMJsonRpcSubmitter> {
  return async (multiProvider, metadata) => {
    const keyed = getKeyedJsonRpcSubmitter(metadata);
    if (!keyed) {
      return new AltVMJsonRpcSubmitter(chainSigner, { chain: metadata.chain });
    }

    const signer = await resolver.getAltVmSigner(keyed);
    assertSignerMatchesUserAddress(
      multiProvider,
      keyed,
      signer.getSignerAddress(),
    );
    return new AltVMJsonRpcSubmitter(signer, { chain: keyed.chain });
  };
}

type StrategySubmitter =
  | ExtendedSubmissionStrategy['submitter']
  | ExtendedNestedSubmitterMetadata;

/** The jsonRpc submitters of a submitter tree, at any depth. */
function collectJsonRpcSubmitters(
  submitter: StrategySubmitter,
): JsonRpcSignerFields[] {
  switch (submitter.type) {
    case TxSubmitterType.JSON_RPC:
      return [submitter];
    case TxSubmitterType.ROUTING_SENDER:
      return [
        ...Object.values(submitter.submitters).flatMap(
          collectJsonRpcSubmitters,
        ),
        ...collectJsonRpcSubmitters(submitter.fallbackSubmitter),
      ];
    case TxSubmitterType.INTERCHAIN_ACCOUNT:
      return collectJsonRpcSubmitters(submitter.internalSubmitter);
    case TxSubmitterType.TIMELOCK_CONTROLLER:
    case TxSubmitterType.ACCESS_MANAGER:
      return collectJsonRpcSubmitters(submitter.proposerSubmitter);
    default:
      return [];
  }
}

/**
 * Asserts that every jsonRpc child of a routingSender with a privateKey or
 * signerUrl signs as its sender, so no bucket is sent by another account.
 */
export async function assertRoutingChildSigners(
  multiProvider: MultiProvider,
  submitter: ExtendedSubmissionStrategy['submitter'],
  resolver: SubmitterSignerResolver,
): Promise<void> {
  if (submitter.type !== TxSubmitterType.ROUTING_SENDER) return;
  const protocol = multiProvider.getProtocol(submitter.chain);
  for (const [sender, child] of Object.entries(submitter.submitters)) {
    if (child.type !== TxSubmitterType.JSON_RPC) continue;
    const keyed = toKeyedJsonRpcSubmitter(child);
    if (!keyed) continue;
    const signerAddress = await resolver.getSignerAddress(keyed);
    assert(
      eqSenderAddress(protocol, sender, signerAddress),
      `routingSender submitter on ${submitter.chain} has a ${TxSubmitterType.JSON_RPC} submitter for ${sender} whose ${keyed.signer.field} is for ${signerAddress}`,
    );
  }
}

/**
 * Asserts the signers of every jsonRpc submitter of a submitter tree that has
 * a privateKey or signerUrl, before anything is planned or sent: its signer
 * can be built on its chain, signs as its userAddress, its HTTP signer signs
 * as its signerUrl says, and a routingSender child signs as its sender.
 */
export async function assertStrategySigners(
  multiProvider: MultiProvider,
  submitter: ExtendedSubmissionStrategy['submitter'],
  resolver: SubmitterSignerResolver,
): Promise<void> {
  const keyedSubmitters: KeyedJsonRpcSubmitter[] = [];
  for (const fields of collectJsonRpcSubmitters(submitter)) {
    const keyed = toKeyedJsonRpcSubmitter(fields);
    if (keyed) keyedSubmitters.push(keyed);
  }
  for (const keyed of keyedSubmitters) {
    const signerAddress = await resolver.getSignerAddress(keyed);
    assertSignerMatchesUserAddress(multiProvider, keyed, signerAddress);
  }
  await assertRoutingChildSigners(multiProvider, submitter, resolver);
  // The HTTP signers are only asked once every offline check passed.
  for (const keyed of keyedSubmitters) {
    await resolver.assertHttpSignerAccount(keyed);
  }
}
