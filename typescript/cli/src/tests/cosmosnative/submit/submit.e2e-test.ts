import { DirectSecp256k1Wallet } from '@cosmjs/proto-signing';
import {
  GasPrice,
  SigningStargateClient,
  StargateClient,
} from '@cosmjs/stargate';
import { expect } from 'chai';
import { existsSync, rmSync, writeFileSync } from 'fs';
import { $ } from 'zx';

import { type ChainAddresses } from '@hyperlane-xyz/registry';
import {
  ChainMetadataSchema,
  type DerivedWarpRouteDeployConfig,
  IsmType,
  TokenType,
  TxSubmitterType,
  type WarpRouteDeployConfig,
  type IsmConfig,
  randomAddress,
} from '@hyperlane-xyz/sdk';
import {
  ProtocolType,
  assert,
  normalizeAddress,
  randomInt,
} from '@hyperlane-xyz/utils';

import {
  CustomTxSubmitterType,
  type ExtendedChainSubmissionStrategy,
} from '../../../submitters/types.js';
import { readYamlOrJson, writeYamlOrJson } from '../../../utils/files.js';
import { HyperlaneE2ECoreTestCommands } from '../../commands/core.js';
import { localTestRunCmdPrefix } from '../../commands/helpers.js';
import { hyperlaneSubmit } from '../../commands/submit.js';
import { HyperlaneE2EWarpTestCommands } from '../../commands/warp.js';
import {
  createAltVmSubmitRejectionTests,
  createAltVmSubmitTests,
} from '../../helpers/altvm-submit-test-factory.js';
import {
  CHAIN_1_METADATA_PATH,
  CHAIN_NAME_1,
  CORE_CONFIG_PATH,
  CORE_READ_CONFIG_PATH_1,
  DEFAULT_E2E_TEST_TIMEOUT,
  HYP_KEY,
  REGISTRY_PATH,
  TEMP_PATH,
  WARP_CORE_CONFIG_PATH_1,
  WARP_DEPLOY_1_ID,
  WARP_DEPLOY_CONFIG_PATH_1,
} from '../consts.js';

// Deterministic test-only key of the second owner, funded by the deployer.
const SECOND_OWNER_KEY =
  'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a';
const TRANSACTIONS_PATH = `${TEMP_PATH}/cosmos-submit-transactions.json`;
const FILE_STRATEGY_PATH = `${TEMP_PATH}/cosmos-submit-file-strategy.yaml`;
const SUBMIT_STRATEGY_PATH = `${TEMP_PATH}/cosmos-submit-strategy.yaml`;
const FALLBACK_OUTPUT_PATH = `${TEMP_PATH}/cosmos-submit-fallback.json`;
const RECEIPTS_DIR = `${TEMP_PATH}/cosmos-submit-receipts`;
const WARP_READ_PATH = `${TEMP_PATH}/cosmos-submit-warp-read.yaml`;
const MULTISIG_VALIDATOR = '0x10E0271ec47d55511a047516f2a7301801d55eaB';

async function cosmosAddress(key: string): Promise<string> {
  const wallet = await DirectSecp256k1Wallet.fromKey(
    Uint8Array.from(Buffer.from(key, 'hex')),
    'hyp',
  );
  const [account] = await wallet.getAccounts();
  return account.address;
}

describe('hyperlane cosmosnative submit e2e tests', function () {
  this.timeout(DEFAULT_E2E_TEST_TIMEOUT);

  it('rejects an external EVM signer before loading its config', async () => {
    const metadata = ChainMetadataSchema.parse(
      readYamlOrJson(CHAIN_1_METADATA_PATH),
    );
    const suffix = randomInt(0, 1_000_000);
    const transactionsPath = `${TEMP_PATH}/cosmos-external-transactions-${suffix}.json`;
    const signerConfigPath = `${TEMP_PATH}/cosmos-external-signer-${suffix}.json`;
    writeYamlOrJson(
      transactionsPath,
      [
        {
          chainId: metadata.domainId,
          data: '0x',
          to: randomAddress(),
        },
      ],
      'json',
    );
    writeFileSync(signerConfigPath, '{}', { mode: 0o600 });

    try {
      const output =
        await $`${localTestRunCmdPrefix()} hyperlane submit --registry ${REGISTRY_PATH} --transactions ${transactionsPath} --signer-config ${signerConfigPath} --yes`.nothrow();

      expect(output.exitCode).to.equal(1);
      expect(output.text()).to.include(
        `External EVM signers cannot submit transactions on ${CHAIN_NAME_1}`,
      );
    } finally {
      rmSync(transactionsPath, { force: true });
      rmSync(signerConfigPath, { force: true });
    }
  });

  describe('transactions exported by warp apply', () => {
    const hyperlaneCore = new HyperlaneE2ECoreTestCommands(
      ProtocolType.CosmosNative,
      CHAIN_NAME_1,
      REGISTRY_PATH,
      CORE_CONFIG_PATH,
      CORE_READ_CONFIG_PATH_1,
    );
    const hyperlaneWarp = new HyperlaneE2EWarpTestCommands(
      ProtocolType.CosmosNative,
      REGISTRY_PATH,
      WARP_CORE_CONFIG_PATH_1,
    );

    let mailbox: string;
    let owner: string;
    let secondOwner: string;
    let rpcUrl: string;

    before(async function () {
      owner = await cosmosAddress(HYP_KEY);
      secondOwner = await cosmosAddress(SECOND_OWNER_KEY);
      await hyperlaneCore.deploy(HYP_KEY);
      const chainAddresses: ChainAddresses =
        await hyperlaneCore.deployOrUseExistingCore(HYP_KEY);
      mailbox = chainAddresses.mailbox;

      const metadata = ChainMetadataSchema.parse(
        readYamlOrJson(CHAIN_1_METADATA_PATH),
      );
      const [rpc] = metadata.rpcUrls;
      rpcUrl = rpc.http;
      assert(metadata.gasPrice, 'Expected a gas price for the test chain');
      const denom = metadata.gasPrice.denom;
      const funder = await SigningStargateClient.connectWithSigner(
        rpcUrl,
        await DirectSecp256k1Wallet.fromKey(
          Uint8Array.from(Buffer.from(HYP_KEY, 'hex')),
          'hyp',
        ),
        {
          gasPrice: GasPrice.fromString(`${metadata.gasPrice.amount}${denom}`),
        },
      );
      const funding = await funder.sendTokens(
        owner,
        secondOwner,
        [{ denom, amount: '100000000' }],
        'auto',
      );
      expect(funding.code).to.equal(0);
      funder.disconnect();
    });

    beforeEach(() => {
      for (const path of [
        TRANSACTIONS_PATH,
        FILE_STRATEGY_PATH,
        SUBMIT_STRATEGY_PATH,
        FALLBACK_OUTPUT_PATH,
        RECEIPTS_DIR,
      ]) {
        rmSync(path, { recursive: true, force: true });
      }
    });

    function warpConfig(
      tokenOwner: string,
      interchainSecurityModule?: WarpRouteDeployConfig[string]['interchainSecurityModule'],
    ): WarpRouteDeployConfig {
      return {
        [CHAIN_NAME_1]: {
          type: TokenType.collateral,
          token: 'unative',
          mailbox,
          owner: tokenOwner,
          name: 'Native Token',
          symbol: 'NATIVE',
          decimals: 6,
          interchainSecurityModule,
        },
      };
    }

    async function apply(strategyUrl?: string): Promise<void> {
      const res = await hyperlaneWarp
        .applyRaw({
          warpRouteId: WARP_DEPLOY_1_ID,
          hypKey: HYP_KEY,
          strategyUrl,
          skipConfirmationPrompts: true,
        })
        .nothrow();
      expect(res.exitCode).to.equal(0);
    }

    /** Writes the staged change to TRANSACTIONS_PATH without sending it. */
    async function exportChange(config: WarpRouteDeployConfig): Promise<void> {
      writeYamlOrJson(WARP_DEPLOY_CONFIG_PATH_1, config);
      const strategy: ExtendedChainSubmissionStrategy = {
        [CHAIN_NAME_1]: {
          submitter: {
            type: CustomTxSubmitterType.FILE,
            chain: CHAIN_NAME_1,
            filepath: TRANSACTIONS_PATH,
          },
        },
      };
      writeYamlOrJson(FILE_STRATEGY_PATH, strategy);
      await apply(FILE_STRATEGY_PATH);
      expect(existsSync(TRANSACTIONS_PATH)).to.equal(true);
    }

    async function readRoute(): Promise<DerivedWarpRouteDeployConfig[string]> {
      const res = await hyperlaneWarp
        .readRaw({ warpRouteId: WARP_DEPLOY_1_ID, outputPath: WARP_READ_PATH })
        .nothrow();
      expect(res.exitCode).to.equal(0);
      const config: DerivedWarpRouteDeployConfig =
        readYamlOrJson(WARP_READ_PATH);
      return config[CHAIN_NAME_1];
    }

    function exportedSenders(): Array<string | undefined> {
      return readYamlOrJson<Array<{ sender?: string }>>(TRANSACTIONS_PATH).map(
        ({ sender }) => sender,
      );
    }

    createAltVmSubmitTests(
      {
        protocol: ProtocolType.CosmosNative,
        chainName: CHAIN_NAME_1,
        privateKey: HYP_KEY,
        get deployer() {
          return owner;
        },
        get newOwner() {
          return secondOwner;
        },
        warpRouteId: WARP_DEPLOY_1_ID,
        warpDeployPath: WARP_DEPLOY_CONFIG_PATH_1,
        warpConfig: () => warpConfig(owner),
        registryPath: REGISTRY_PATH,
      },
      hyperlaneWarp,
    );

    it('sends the exported transactions of each owner with the key of its routingSender child', async () => {
      const routingIsm = (domainIsm: IsmConfig): IsmConfig => ({
        type: IsmType.ROUTING,
        owner: secondOwner,
        domains: { [CHAIN_NAME_1]: domainIsm },
      });
      writeYamlOrJson(WARP_DEPLOY_CONFIG_PATH_1, warpConfig(owner));
      const deployed = await hyperlaneWarp
        .deployRaw({
          warpRouteId: WARP_DEPLOY_1_ID,
          privateKey: HYP_KEY,
          skipConfirmationPrompts: true,
        })
        .nothrow();
      expect(deployed.exitCode).to.equal(0);
      writeYamlOrJson(
        WARP_DEPLOY_CONFIG_PATH_1,
        warpConfig(owner, routingIsm({ type: IsmType.TEST_ISM })),
      );
      await apply();

      // The routing ISM domain change is sent by the ISM owner and the token
      // ownership transfer by the token owner.
      await exportChange(
        warpConfig(
          secondOwner,
          routingIsm({
            type: IsmType.MESSAGE_ID_MULTISIG,
            validators: [normalizeAddress(MULTISIG_VALIDATOR)],
            threshold: 1,
          }),
        ),
      );
      expect(new Set(exportedSenders())).to.deep.equal(
        new Set([owner, secondOwner]),
      );
      const client = await StargateClient.connect(rpcUrl);
      const secondOwnerSequence = await client.getSequence(secondOwner);

      const strategy: ExtendedChainSubmissionStrategy = {
        [CHAIN_NAME_1]: {
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            chain: CHAIN_NAME_1,
            submitters: {
              [owner]: {
                type: TxSubmitterType.JSON_RPC,
                chain: CHAIN_NAME_1,
                privateKey: `0x${HYP_KEY}`,
              },
              [secondOwner]: {
                type: TxSubmitterType.JSON_RPC,
                chain: CHAIN_NAME_1,
                privateKey: `0x${SECOND_OWNER_KEY}`,
              },
            },
            fallbackSubmitter: {
              type: CustomTxSubmitterType.FILE,
              chain: CHAIN_NAME_1,
              filepath: FALLBACK_OUTPUT_PATH,
            },
          },
        },
      };
      writeYamlOrJson(SUBMIT_STRATEGY_PATH, strategy);

      const res = await hyperlaneSubmit({
        registry: REGISTRY_PATH,
        transactions: TRANSACTIONS_PATH,
        strategy: SUBMIT_STRATEGY_PATH,
        receipts: RECEIPTS_DIR,
        keyArgs: ['--key.cosmosnative', HYP_KEY],
      }).nothrow();

      expect(res.exitCode).to.equal(0);
      // The chain key is passed on argv, which pnpm echoes; the key of the
      // strategy must not be printed.
      expect(res.text().includes(SECOND_OWNER_KEY)).to.equal(false);
      const route = await readRoute();
      expect(route.owner).to.equal(secondOwner);
      const ism = route.interchainSecurityModule;
      assert(
        ism && typeof ism !== 'string' && ism.type === IsmType.ROUTING,
        'Expected a routing ISM',
      );
      const domainIsm = ism.domains[CHAIN_NAME_1];
      assert(
        domainIsm &&
          typeof domainIsm !== 'string' &&
          domainIsm.type === IsmType.MESSAGE_ID_MULTISIG,
        'Expected a messageIdMultisig domain ISM',
      );
      expect(
        domainIsm.validators.map((validator) => normalizeAddress(validator)),
      ).to.deep.equal([normalizeAddress(MULTISIG_VALIDATOR)]);
      // The jsonRpc child of a sender sends all its entries as one batch
      // transaction.
      expect((await client.getSequence(secondOwner)).sequence).to.equal(
        secondOwnerSequence.sequence + 1,
      );
      client.disconnect();
      expect(existsSync(FALLBACK_OUTPUT_PATH)).to.equal(false);
    });
  });

  createAltVmSubmitRejectionTests(
    {
      protocol: ProtocolType.CosmosNative,
      chainName: CHAIN_NAME_1,
      privateKey: HYP_KEY,
      sender: 'hyp1jq304cthpx0lwhpqzrdjrcza559ukyy3sc4dw5',
      registryPath: REGISTRY_PATH,
      senderState: async () => {
        const metadata = ChainMetadataSchema.parse(
          readYamlOrJson(CHAIN_1_METADATA_PATH),
        );
        const [rpc] = metadata.rpcUrls;
        const client = await StargateClient.connect(rpc.http);
        try {
          return await client.getSequence(
            'hyp1jq304cthpx0lwhpqzrdjrcza559ukyy3sc4dw5',
          );
        } finally {
          client.disconnect();
        }
      },
    },
    [
      {
        name: 'a message of a type the chain signer does not know',
        transaction: { typeUrl: '/hyperlane.unknown.v1.MsgUnknown', value: {} },
        error: 'Unregistered type url: /hyperlane.unknown.v1.MsgUnknown',
      },
    ],
  );
});
