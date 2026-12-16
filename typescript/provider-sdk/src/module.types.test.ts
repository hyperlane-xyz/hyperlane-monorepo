/**
 * Pure compile-time type tests for TransactionWithMetadata and RawTx.
 * These tests don't require a test runner - they pass/fail at compile time
 */
import { RawTx, TransactionWithMetadata } from './module.js';

// Type equality test utility
type Equals<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2
    ? true
    : false;

type AssertTrue<T extends true> = T;

type IsAssignable<From, To> = [From] extends [To] ? true : false;

type RequiredKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K;
}[keyof T];

// ============================================================================
// Shape
// ============================================================================

// `sender` must be set explicitly, even when it is unknown
export type _Test1 = AssertTrue<
  Equals<
    RequiredKeys<TransactionWithMetadata>,
    'chain' | 'sender' | 'transaction'
  >
>;

export type _Test2 = AssertTrue<
  Equals<TransactionWithMetadata['sender'], string | undefined>
>;

export type _Test3 = AssertTrue<
  Equals<TransactionWithMetadata['annotation'], string | undefined>
>;

export type _Test4 = AssertTrue<
  Equals<TransactionWithMetadata['transaction'], RawTx>
>;

// ============================================================================
// Assignability
// ============================================================================

interface ConcreteTx {
  to: string;
  data: string;
}

// A transaction with metadata for a concrete protocol tx fits the generic slot
export type _Test5 = AssertTrue<
  IsAssignable<TransactionWithMetadata<ConcreteTx>, TransactionWithMetadata>
>;

interface AllOptionalTx {
  to?: string;
  data?: string;
  value?: bigint;
}

// The generic slot fits a protocol tx type whose fields are all optional
export type _Test6 = AssertTrue<
  IsAssignable<TransactionWithMetadata, TransactionWithMetadata<AllOptionalTx>>
>;
