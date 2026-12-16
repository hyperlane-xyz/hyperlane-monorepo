import { z } from 'zod';

import { isValidCosmosBech32Address } from '../cosmos/CosmosChainClient.js';

const EVM_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const COSMOS_NATIVE_ID_REGEX = /^0x[a-fA-F0-9]{64}$/;

export { isValidCosmosBech32Address };

const EvmAddressSchema = z
  .string()
  .regex(
    EVM_ADDRESS_REGEX,
    'Must be a valid Ethereum address (0x-prefixed, 40 hex characters)',
  );

const WalletAddressSchema = z
  .string()
  .refine(
    (value) =>
      EVM_ADDRESS_REGEX.test(value) || isValidCosmosBech32Address(value),
    {
      message:
        'Must be a valid Ethereum (0x-prefixed, 40 hex characters) or Cosmos Bech32 address',
    },
  );

const IgpAddressSchema = z
  .string()
  .refine(
    (value) =>
      EVM_ADDRESS_REGEX.test(value) ||
      COSMOS_NATIVE_ID_REGEX.test(value) ||
      isValidCosmosBech32Address(value),
    {
      message:
        'Must be a valid Ethereum IGP address, 32-byte hex CosmosNative IGP ID, or CosmWasm Bech32 contract address',
    },
  );

// Requires leading digit (e.g., "0.5" not ".5") for YAML readability
const BalanceStringSchema = z
  .string()
  .regex(
    /^(?:\d+)(?:\.\d{1,18})?$/,
    'Must be a valid non-negative decimal string with leading digit (e.g., "0.5" not ".5", up to 18 decimals)',
  );

export const RoleConfigSchema = z
  .object({
    address: WalletAddressSchema.optional(),
    chainAddresses: z.record(z.string(), WalletAddressSchema).optional(),
  })
  .refine(
    (data) =>
      Boolean(data.address) ||
      Boolean(
        data.chainAddresses && Object.keys(data.chainAddresses).length > 0,
      ),
    {
      message:
        'Role config must specify at least an address or non-empty chainAddresses',
    },
  );

export const IgpConfigSchema = z.object({
  address: IgpAddressSchema,
  claimThreshold: BalanceStringSchema,
});

const MIN_TRIGGER_DIFFERENCE = 0.05;
const MIN_TARGET = 1.05;
const MIN_TRIGGER = 1.1;
const MAX_TARGET = 10.0;
const MAX_TRIGGER = 200.0;

export const SweepConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    address: WalletAddressSchema.optional(),
    targetMultiplier: z
      .number()
      .min(MIN_TARGET, `Target multiplier must be at least ${MIN_TARGET}`)
      .max(MAX_TARGET, `Target multiplier must be at most ${MAX_TARGET}`)
      .default(1.5),
    triggerMultiplier: z
      .number()
      .min(MIN_TRIGGER, `Trigger multiplier must be at least ${MIN_TRIGGER}`)
      .max(MAX_TRIGGER, `Trigger multiplier must be at most ${MAX_TRIGGER}`)
      .default(2.0),
    threshold: BalanceStringSchema.optional(),
  })
  .refine((data) => !data.enabled || Boolean(data.address), {
    message: 'Sweep address is required when sweep is enabled',
    path: ['address'],
  })
  .refine((data) => !data.enabled || Boolean(data.threshold), {
    message: 'Sweep threshold is required when sweep is enabled',
    path: ['threshold'],
  })
  .refine(
    (data) => {
      if (!data.enabled) return true;
      return (
        data.triggerMultiplier >= data.targetMultiplier + MIN_TRIGGER_DIFFERENCE
      );
    },
    {
      message: `Trigger multiplier must be at least ${MIN_TRIGGER_DIFFERENCE} greater than target multiplier`,
      path: ['triggerMultiplier'],
    },
  );

export const ChainConfigSchema = z.object({
  // Explicit opt-in: some ERC20 native-token interfaces still support native sends.
  erc20GasToken: z
    .object({
      address: EvmAddressSchema,
      decimals: z.number().int().min(0).max(255),
    })
    .optional(),
  balances: z.record(z.string(), BalanceStringSchema).optional(),
  igp: IgpConfigSchema.optional(),
  sweep: SweepConfigSchema.optional(),
});

export const MetricsConfigSchema = z.object({
  jobName: z.string().default('keyfunder'),
  labels: z.record(z.string(), z.string()).optional(),
});

export const KeyFunderConfigSchema = z
  .object({
    version: z.literal('1'),
    roles: z.record(z.string(), RoleConfigSchema),
    chains: z.record(z.string(), ChainConfigSchema),
    metrics: MetricsConfigSchema.optional(),
    chainsToSkip: z.array(z.string()).optional(),
  })
  .refine(
    (data) => {
      const definedRoles = new Set(Object.keys(data.roles));
      for (const chainConfig of Object.values(data.chains)) {
        if (!chainConfig.balances) continue;
        for (const roleName of Object.keys(chainConfig.balances)) {
          if (!definedRoles.has(roleName)) {
            return false;
          }
        }
      }
      return true;
    },
    {
      message:
        'Chain balances reference undefined roles. All roles must be defined in the roles section.',
    },
  )
  .refine(
    (data) => {
      for (const [chainName, chainConfig] of Object.entries(data.chains)) {
        if (!chainConfig.balances) continue;
        for (const roleName of Object.keys(chainConfig.balances)) {
          if (!Object.prototype.hasOwnProperty.call(data.roles, roleName)) {
            return false;
          }
          const roleConfig = data.roles[roleName];
          const resolvedAddress =
            roleConfig.chainAddresses?.[chainName] ?? roleConfig.address;
          if (!resolvedAddress) {
            return false;
          }
        }
      }
      return true;
    },
    {
      message:
        'Chain balances reference a role without an address configured for that chain.',
    },
  );

export type RoleConfig = z.infer<typeof RoleConfigSchema>;
export type IgpConfig = z.infer<typeof IgpConfigSchema>;
export type SweepConfig = z.infer<typeof SweepConfigSchema>;
export type ChainConfig = z.infer<typeof ChainConfigSchema>;
export type MetricsConfig = z.infer<typeof MetricsConfigSchema>;
export type KeyFunderConfig = z.infer<typeof KeyFunderConfigSchema>;
export type KeyFunderConfigInput = z.input<typeof KeyFunderConfigSchema>;

export interface ResolvedKeyConfig {
  address: string;
  role: string;
  desiredBalance: string;
}
