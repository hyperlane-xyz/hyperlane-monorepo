use std::{str::FromStr, sync::Arc};

use ethers::{
    abi::Detokenize,
    contract::builders::ContractCall,
    providers::{Middleware, ProviderError},
    types::{
        transaction::eip2718::TypedTransaction, Block, Eip1559TransactionRequest, H160,
        H256 as TxHash,
    },
};
use ethers_core::{
    types::{BlockNumber, FeeHistory, U256 as EthersU256},
    utils::{
        eip1559_default_estimator, EIP1559_FEE_ESTIMATION_PAST_BLOCKS,
        EIP1559_FEE_ESTIMATION_REWARD_PERCENTILE,
    },
};
use futures_util::{future::join_all, try_join};
use tracing::{debug, warn};

use hyperlane_core::{ChainCommunicationError, ChainResult, HyperlaneDomain, U256};
use hyperlane_ethereum::{EvmProviderForLander, TransactionOverrides, ZksyncEstimateFeeResponse};

use crate::{adapter::EthereumTxPrecursor, LanderError};

use super::super::super::gas_price::GasPrice;

type FeeEstimator = fn(EthersU256, Vec<Vec<EthersU256>>) -> (EthersU256, EthersU256);

const EVM_RELAYER_ADDRESS: &str = "0x74cae0ecc47b02ed9b9d32e000fd70b9417970c5";

// If p5 rewards are zero, try higher percentiles up to the gas-weighted median.
// Never use p100: a block's highest tip can be an extreme MEV outlier, even when
// ordinary transactions pay little or nothing. This applies to every chain using
// this estimator.
const FALLBACK_REWARD_PERCENTILES: [f64; 4] = [10.0, 15.0, 20.0, 50.0];

/// Default priority fee ceiling for all EIP-1559 chains.
const MAX_PRIORITY_FEE_BASE_FEE_MULTIPLIER: u64 = 4;

/// The default priority fee cap never goes below this value (5 gwei).
/// This is a floor for the cap, not a minimum tip.
const MAX_PRIORITY_FEE_FLOOR_WEI: u64 = 5_000_000_000;

pub type Eip1559Fee = (
    EthersU256, // base fee
    EthersU256, // max fee
    EthersU256, // max priority fee
);

/// Estimate and escalate fees within the priority fee ceiling and the signer's balance.
/// `broadcast` is whether the transaction has been sent before (it has a hash).
///
/// A stored price is escalated whether or not it was broadcast: a send that failed
/// may still have reached the node, and a retry must be able to replace it. When the
/// escalation is held at the stored price or cannot be paid, a broadcast transaction
/// is resent at its stored price (if affordable) and an unsent one defers. An unsent
/// transaction is sent at its stored price only if that price is also the fresh
/// estimate, or if the priority fee cap blocks its escalation (see
/// `escalated_gas_price`).
pub async fn estimate_gas_price(
    provider: &Arc<dyn EvmProviderForLander>,
    tx_precursor: &EthereumTxPrecursor,
    transaction_overrides: &TransactionOverrides,
    domain: &HyperlaneDomain,
    broadcast: bool,
) -> Result<GasPrice, LanderError> {
    let price = escalated_gas_price(
        provider,
        tx_precursor,
        transaction_overrides,
        domain,
        broadcast,
    )
    .await?;
    cap_to_balance(provider, tx_precursor, price, broadcast).await
}

/// Never sends fees the signer cannot pay. An unaffordable escalation of a broadcast
/// transaction holds the old price, so it is rebroadcast unchanged instead of dropped.
/// An unaffordable unsent transaction defers, even if its stored price is affordable:
/// that price was never broadcast and is not re-checked against the overrides. A first
/// send defers before a nonce is reserved; a transaction whose send failed keeps the
/// nonce it already holds. There is no clamp to an in-between price: nodes reject
/// replacements with less than a 10% fee bump.
async fn cap_to_balance(
    provider: &Arc<dyn EvmProviderForLander>,
    tx_precursor: &EthereumTxPrecursor,
    price: GasPrice,
    broadcast: bool,
) -> Result<GasPrice, LanderError> {
    let tx = &tx_precursor.tx;
    let (Some(from), Some(gas_limit)) = (tx.from(), tx.gas()) else {
        warn!(
            ?tx,
            "No sender or gas limit to cost the transaction against"
        );
        return Ok(price);
    };
    let value = tx.value().copied().unwrap_or_default();
    let balance: EthersU256 = match provider.get_balance(from).await {
        Ok(balance) => balance.into(),
        Err(err) => {
            warn!(?err, "Failed to read the signer balance");
            return Err(LanderError::TxSubmissionDeferred);
        }
    };
    let affordable =
        |price: &GasPrice| max_cost(price, *gas_limit, value).is_some_and(|cost| cost <= balance);
    if affordable(&price) {
        return Ok(price);
    }
    let old = tx_precursor.extract_gas_price();
    if broadcast && affordable(&old) {
        warn!(
            ?price,
            ?old,
            ?balance,
            ?gas_limit,
            "Signer balance cannot cover the escalated fees; holding the old price"
        );
        return Ok(old);
    }
    warn!(
        ?price,
        ?old,
        ?balance,
        ?gas_limit,
        "Signer balance cannot cover the fees; deferring submission"
    );
    Err(LanderError::TxSubmissionDeferred)
}

/// The most the signer can be charged: max fee (or gas price) × gas limit + value.
/// `None` if there is no price or the cost overflows.
fn max_cost(price: &GasPrice, gas_limit: EthersU256, value: EthersU256) -> Option<EthersU256> {
    let per_gas = match price {
        GasPrice::None => return None,
        GasPrice::NonEip1559 { gas_price } => *gas_price,
        GasPrice::Eip1559 { max_fee, .. } => *max_fee,
    };
    EthersU256::from(per_gas)
        .checked_mul(gas_limit)?
        .checked_add(value)
}

/// The fresh estimate, escalated from the stored price if there is one.
///
/// The escalation never goes below the stored price, which replacements require. For
/// an unsent transaction, a result equal to its stored price (both fees, for EIP-1559)
/// defers instead, unless that price is also the fresh estimate. Without a gas price
/// override, a legacy estimate is the stored price itself, within the minimum price
/// and the cap.
///
/// Exception: when the priority fee cap blocks the escalation, the stored price is
/// returned if its tip is within the cap, broadcast or not. Its tip may be the cap
/// itself, since estimates are clamped to it; deferring would then repeat for as long
/// as the estimated tip stays near the cap.
async fn escalated_gas_price(
    provider: &Arc<dyn EvmProviderForLander>,
    tx_precursor: &EthereumTxPrecursor,
    transaction_overrides: &TransactionOverrides,
    domain: &HyperlaneDomain,
    broadcast: bool,
) -> Result<GasPrice, LanderError> {
    let tx = &tx_precursor.tx;
    let old = tx_precursor.extract_gas_price();
    let escalate = |estimate: GasPrice| match super::escalate_gas_price_if_needed(
        &old,
        &estimate,
        transaction_overrides,
    ) {
        GasPrice::None => Ok(estimate),
        price if !broadcast && price == old && price != estimate => {
            warn!(
                ?old,
                ?estimate,
                "Escalation holds the stored price of an unsent transaction; deferring submission"
            );
            Err(LanderError::TxSubmissionDeferred)
        }
        price => Ok(price),
    };

    if let Some(gas_price) = transaction_overrides.gas_price {
        // If the gas price is set, we treat as a non-EIP-1559 chain.
        debug!(
            ?gas_price,
            "Using gas price override for transaction, which assumes a non-EIP-1559 chain",
        );
        return escalate(GasPrice::NonEip1559 { gas_price });
    }

    let eip1559_fee_result = estimate_eip1559_fees(
        provider,
        None,
        domain,
        tx,
        transaction_overrides.priority_fee_percentile,
    )
    .await;
    let ((base_fee, max_fee, max_priority_fee), _) = match eip1559_fee_result {
        Ok(result) => result,
        Err(err) => {
            warn!(?err, "Failed to estimate EIP-1559 fees");
            // Only use legacy fees when the block confirms that fee model.
            // An RPC failure must not bypass the priority fee ceiling.
            let block = latest_block(provider)
                .await
                .map_err(|_| LanderError::TxSubmissionDeferred)?;
            if block.base_fee_per_gas.is_some_and(|fee| !fee.is_zero()) {
                return Err(LanderError::TxSubmissionDeferred);
            }
            return escalate(
                legacy_gas_price(provider, tx_precursor, transaction_overrides).await?,
            );
        }
    };

    // If the base fee is zero, just treat the chain as a non-EIP-1559 chain.
    // This is useful for BSC, where the base fee is zero, there's a minimum gas price
    // generally enforced by nodes of 3 gwei, but EIP 1559 estimation suggests a priority
    // fee lower than 3 gwei because of privileged transactions being included by block
    // producers that have a lower priority fee.
    if base_fee.is_zero() {
        debug!("Base fee is zero, assuming non-EIP-1559 chain",);
        let gas_price = legacy_gas_price(provider, tx_precursor, transaction_overrides).await?;
        return escalate(gas_price);
    }

    let cap = priority_fee_cap(base_fee, transaction_overrides);
    let (max_fee, max_priority_fee) = cap_priority_fee(max_fee, max_priority_fee, cap);

    // Apply overrides for EIP 1559 tx params if they exist.
    let (max_fee, max_priority_fee) =
        apply_1559_overrides(max_fee, max_priority_fee, transaction_overrides);

    if max_priority_fee > cap {
        warn!(?cap, ?max_priority_fee, "Priority fee overrides exceed the cap; check priorityFeeCap and priority fee overrides");
        return Err(LanderError::TxGasCapReached);
    }
    let price = escalate(GasPrice::Eip1559 {
        max_fee: max_fee.into(),
        max_priority_fee: max_priority_fee.into(),
    })?;
    if matches!(&price, GasPrice::Eip1559 { max_priority_fee, .. } if *max_priority_fee > cap.into())
    {
        // At the ceiling, resend unchanged fees; never resend fees above it. Clamping
        // a replacement's tip alone can violate the required fee bump. This applies
        // to an unsent transaction too: see the exception above.
        warn!(?cap, ?price, "Priority fee cap prevents escalation");
        return match old {
            GasPrice::Eip1559 {
                max_priority_fee, ..
            } if max_priority_fee <= cap.into() => Ok(old),
            _ => Err(LanderError::TxGasCapReached),
        };
    }
    Ok(price)
}

/// The transaction's price, or the node's for a first send, within the overrides.
/// Resolving the node's price here, rather than leaving it to ethers at send time,
/// applies the balance ceiling, the min price and the cap before a nonce is reserved.
async fn legacy_gas_price(
    provider: &Arc<dyn EvmProviderForLander>,
    tx_precursor: &EthereumTxPrecursor,
    transaction_overrides: &TransactionOverrides,
) -> Result<GasPrice, LanderError> {
    let mut gas_price = match tx_precursor.tx.gas_price() {
        Some(gas_price) => gas_price,
        None => provider
            .get_gas_price()
            .await
            .map_err(|err| {
                warn!(?err, "Failed to read the gas price");
                LanderError::TxSubmissionDeferred
            })?
            .into(),
    };

    let min_price_override = transaction_overrides
        .min_gas_price
        .map(Into::into)
        .unwrap_or(0.into());
    gas_price = gas_price.max(min_price_override);
    gas_price = apply_gas_price_cap(gas_price, transaction_overrides);

    Ok(GasPrice::NonEip1559 {
        gas_price: gas_price.into(),
    })
}

fn apply_1559_overrides(
    max_fee: EthersU256,
    max_priority_fee: EthersU256,
    transaction_overrides: &TransactionOverrides,
) -> (EthersU256, EthersU256) {
    let base_fee_allowance = max_fee.saturating_sub(max_priority_fee);
    let mut max_priority_fee = transaction_overrides
        .max_priority_fee_per_gas
        .map(Into::into)
        .unwrap_or(max_priority_fee);

    if let Some(min_priority_fee) = transaction_overrides.min_priority_fee_per_gas {
        max_priority_fee = max_priority_fee.max(min_priority_fee.into());
    }

    // A tip override must retain the estimated base-fee allowance, particularly
    // when it raises a capped tip. Explicit total-fee settings still take precedence.
    let mut max_fee = transaction_overrides
        .max_fee_per_gas
        .map(Into::into)
        .unwrap_or_else(|| base_fee_allowance.saturating_add(max_priority_fee));
    if let Some(min_fee) = transaction_overrides.min_fee_per_gas {
        max_fee = max_fee.max(min_fee.into());
    }
    max_fee = apply_gas_price_cap(max_fee, transaction_overrides);
    if max_priority_fee > max_fee {
        warn!(
            ?max_fee,
            ?max_priority_fee,
            "Priority fee override exceeds the total fee limit. Capping it to max fee."
        );
    }
    (max_fee, max_priority_fee.min(max_fee))
}

fn apply_gas_price_cap(
    gas_price: EthersU256,
    transaction_overrides: &TransactionOverrides,
) -> EthersU256 {
    if let Some(gas_price_cap) = transaction_overrides.gas_price_cap {
        if gas_price > gas_price_cap.into() {
            warn!(
                ?gas_price,
                ?gas_price_cap,
                "Gas price for transaction is higher than the gas price cap. Capping it to the gas price cap."
            );
            return gas_price_cap.into();
        }
    }
    gas_price
}

/// Use this to estimate EIP 1559 fees with some chain-specific logic.
pub(crate) async fn estimate_eip1559_fees(
    provider: &Arc<dyn EvmProviderForLander>,
    estimator: Option<FeeEstimator>,
    domain: &HyperlaneDomain,
    tx: &TypedTransaction,
    reward_percentile: Option<f64>,
) -> ChainResult<(Eip1559Fee, Block<TxHash>)> {
    if domain.is_zksync_stack() {
        estimate_eip1559_fees_zksync(provider, tx).await
    } else {
        estimate_eip1559_fees_default(provider, estimator, reward_percentile).await
    }
}

async fn estimate_eip1559_fees_zksync(
    provider: &Arc<dyn EvmProviderForLander>,
    tx: &TypedTransaction,
) -> ChainResult<(Eip1559Fee, Block<TxHash>)> {
    let block_with_base_fee = async {
        let latest_block = latest_block(provider).await?;
        let base_fee_per_gas = latest_block
            .base_fee_per_gas
            .ok_or_else(|| ProviderError::CustomError("EIP-1559 not activated".into()))?;
        Ok::<_, ChainCommunicationError>((latest_block, base_fee_per_gas))
    };
    let ((latest_block, base_fee_per_gas), response) =
        try_join!(block_with_base_fee, zksync_estimate_fee(provider, tx))?;

    let max_fee_per_gas = response.max_fee_per_gas;
    let max_priority_fee_per_gas = response.max_priority_fee_per_gas;

    Ok((
        (base_fee_per_gas, max_fee_per_gas, max_priority_fee_per_gas),
        latest_block,
    ))
}

async fn zksync_estimate_fee(
    provider: &Arc<dyn EvmProviderForLander>,
    tx: &TypedTransaction,
) -> ChainResult<ZksyncEstimateFeeResponse> {
    let mut tx = tx.clone();

    // use the sender in the provider if one is set, otherwise default to the EVM relayer address
    let signer = match provider.get_signer() {
        Some(s) => s,
        None => H160::from_str(EVM_RELAYER_ADDRESS)
            .map_err(|err| ChainCommunicationError::CustomError(err.to_string()))?,
    };
    tx.set_from(signer);

    let result = provider.zk_estimate_fee(&tx).await?;
    Ok(result)
}

/// Logic for a vanilla EVM chain to get EIP-1559 fees.
/// Pretty much a copy of the logic in ethers-rs (https://github.com/hyperlane-xyz/ethers-rs/blob/c9ced035628da59376c369be035facda1648577a/ethers-providers/src/provider.rs#L478)
/// but returns the base fee as well as the max fee and max priority fee.
/// Gets a heuristic recommendation of max fee per gas and max priority fee per gas for
/// EIP-1559 compatible transactions.
///
/// A configured reward percentile is queried as is, without the zero-reward fallback
/// percentiles; `min_priority_fee_per_gas` is the guard if its rewards are all zero.
async fn estimate_eip1559_fees_default(
    provider: &Arc<dyn EvmProviderForLander>,
    estimator: Option<FeeEstimator>,
    reward_percentile: Option<f64>,
) -> ChainResult<((EthersU256, EthersU256, EthersU256), Block<TxHash>)> {
    let latest_block = latest_block(provider);

    let percentiles = [reward_percentile.unwrap_or(EIP1559_FEE_ESTIMATION_REWARD_PERCENTILE)];
    let fee_history = provider.fee_history(
        EIP1559_FEE_ESTIMATION_PAST_BLOCKS.into(),
        BlockNumber::Latest,
        &percentiles,
    );

    let (latest_block, fee_history) = try_join!(latest_block, fee_history)?;

    let fee_history = match reward_percentile {
        Some(_) => fee_history,
        None => ensure_non_empty_rewards(provider, fee_history).await?,
    };

    let base_fee_per_gas = latest_block
        .base_fee_per_gas
        .ok_or_else(|| ProviderError::CustomError("EIP-1559 not activated".into()))?;

    // use the provided fee estimator function, or fallback to the default implementation.
    let (max_fee_per_gas, max_priority_fee_per_gas) = if let Some(es) = estimator {
        es(base_fee_per_gas, fee_history.reward)
    } else if reward_percentile.is_some() {
        // A configured percentile takes the plain median of its per-block rewards.
        // The default estimator keeps only the rewards above the largest jump in the
        // upper half: one block with a 100 gwei p50 tip among 0.01 gwei blocks made
        // a 50 gwei estimate, and ethereum deliveries went out at the 5 gwei cap.
        // Given one reward, the default estimator returns it with its usual surged
        // base fee and 100,000 wei floor.
        let median = median_nonzero_reward(&fee_history.reward);
        eip1559_default_estimator(base_fee_per_gas, vec![vec![median]])
    } else {
        eip1559_default_estimator(base_fee_per_gas, fee_history.reward)
    };

    Ok((
        (base_fee_per_gas, max_fee_per_gas, max_priority_fee_per_gas),
        latest_block,
    ))
}

/// The median of each block's first-percentile reward, skipping zeros as the default
/// estimator does. Zero when every reward is zero.
fn median_nonzero_reward(rewards: &[Vec<EthersU256>]) -> EthersU256 {
    let mut values: Vec<EthersU256> = rewards
        .iter()
        .filter_map(|block| block.first().copied())
        .filter(|reward| !reward.is_zero())
        .collect();
    values.sort();
    let upper = values.len() / 2;
    let Some(high) = values.get(upper).copied() else {
        return EthersU256::zero();
    };
    if values.len().is_multiple_of(2) {
        if let Some(low) = upper.checked_sub(1).and_then(|index| values.get(index)) {
            return low
                .saturating_add(high)
                .checked_div(2.into())
                .unwrap_or(high);
        }
    }
    high
}

fn priority_fee_cap(base_fee: EthersU256, overrides: &TransactionOverrides) -> EthersU256 {
    overrides
        .priority_fee_cap
        .map(Into::into)
        .unwrap_or_else(|| {
            base_fee
                .saturating_mul(MAX_PRIORITY_FEE_BASE_FEE_MULTIPLIER.into())
                .max(MAX_PRIORITY_FEE_FLOOR_WEI.into())
        })
}

/// Caps the estimated tip while retaining the estimated base-fee allowance.
/// The max fee is reduced by the same amount, since the estimator computes it as
/// surged base fee + priority fee.
fn cap_priority_fee(
    max_fee: EthersU256,
    max_priority_fee: EthersU256,
    cap: EthersU256,
) -> (EthersU256, EthersU256) {
    if max_priority_fee <= cap {
        return (max_fee, max_priority_fee);
    }

    let capped_max_fee = max_fee.saturating_sub(max_priority_fee.saturating_sub(cap));
    warn!(
        ?max_fee,
        ?max_priority_fee,
        ?capped_max_fee,
        capped_max_priority_fee = ?cap,
        "Estimated priority fee is above the cap. Capping it."
    );
    (capped_max_fee, cap)
}

async fn latest_block(provider: &Arc<dyn EvmProviderForLander>) -> ChainResult<Block<TxHash>> {
    let latest_block = provider
        .get_block(BlockNumber::Latest)
        .await
        .map_err(ChainCommunicationError::from_other)?
        .ok_or_else(|| ProviderError::CustomError("Latest block not found".into()))?;
    Ok(latest_block)
}

async fn ensure_non_empty_rewards(
    provider: &Arc<dyn EvmProviderForLander>,
    default_fee_history: FeeHistory,
) -> ChainResult<FeeHistory> {
    if has_rewards(&default_fee_history) {
        debug!(?default_fee_history, "default rewards non zero");
        return Ok(default_fee_history);
    }

    let fee_history_futures = FALLBACK_REWARD_PERCENTILES
        .into_iter()
        .map(|p| {
            let provider = provider.clone();
            async move {
                provider
                    .fee_history(
                        EIP1559_FEE_ESTIMATION_PAST_BLOCKS.into(),
                        BlockNumber::Latest,
                        &[p],
                    )
                    .await
                    .map_err(ChainCommunicationError::from_other)
            }
        })
        .collect::<Vec<_>>();

    // Results will be ordered by percentile, so we can just take the first non-empty one.
    let fee_histories = join_all(fee_history_futures).await;

    debug!(
        ?fee_histories,
        ?FALLBACK_REWARD_PERCENTILES,
        "fee history for each percentile"
    );

    // We return the first non-empty fee history.
    // If all are empty, we return the default fee history which is empty at this point.
    let mut chosen_fee_history = default_fee_history;
    for fee_history in fee_histories {
        let Ok(fee_history) = fee_history else {
            continue;
        };
        if has_rewards(&fee_history) {
            chosen_fee_history = fee_history;
            break;
        }
    }

    debug!(?chosen_fee_history, "chosen fee history");

    Ok(chosen_fee_history)
}

fn has_rewards(fee_history: &FeeHistory) -> bool {
    fee_history
        .reward
        .iter()
        .filter_map(|r| r.first())
        .any(|r| !r.is_zero())
}

#[cfg(test)]
mod tests {
    use hyperlane_core::{
        HyperlaneDomainProtocol, HyperlaneDomainTechnicalStack, KnownHyperlaneDomain,
    };

    use crate::adapter::chains::ethereum::tests::{
        dummy_tx_precursor, ExpectedTxType, MockEvmProvider, YieldingRpcClient,
    };

    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    const GWEI: u64 = 1_000_000_000;

    fn gwei_milli(milli_gwei: u64) -> EthersU256 {
        EthersU256::from(milli_gwei) * EthersU256::from(GWEI / 1000)
    }

    /// The 12-05 stall: one process call with this gas limit, first priced at 552 gwei.
    const GAS_LIMIT_12_05: u64 = 2_213_892;

    fn milli_eth(milli_eth: u64) -> EthersU256 {
        EthersU256::from(milli_eth) * EthersU256::from(10u64.pow(15))
    }

    fn eip1559_gwei_milli(max_fee: u64, max_priority_fee: u64) -> GasPrice {
        GasPrice::Eip1559 {
            max_fee: gwei_milli(max_fee).into(),
            max_priority_fee: gwei_milli(max_priority_fee).into(),
        }
    }

    fn set_price(precursor: &mut EthereumTxPrecursor, price: &GasPrice) {
        let (
            GasPrice::Eip1559 {
                max_fee,
                max_priority_fee,
            },
            TypedTransaction::Eip1559(request),
        ) = (price, &mut precursor.tx)
        else {
            panic!("expected an EIP-1559 price and transaction, got {price:?}");
        };
        request.max_fee_per_gas = Some((*max_fee).into());
        request.max_priority_fee_per_gas = Some((*max_priority_fee).into());
    }

    fn precursor_12_05(old: Option<&GasPrice>) -> EthereumTxPrecursor {
        let mut precursor = dummy_tx_precursor(ExpectedTxType::Eip1559, H160::random());
        precursor.tx.set_gas(GAS_LIMIT_12_05);
        if let Some(old) = old {
            set_price(&mut precursor, old);
        }
        precursor
    }

    /// The base fee is read on every call. Rewards are `flat_tip`, or else 0.5% of it.
    fn provider_with_balance(
        base_fee: Arc<AtomicU64>,
        flat_tip: Option<u64>,
        balance: Result<EthersU256, ()>,
    ) -> Arc<dyn EvmProviderForLander> {
        let mut provider = MockEvmProvider::new();
        let block_base_fee = base_fee.clone();
        provider.expect_get_block().returning(move |_| {
            Ok(Some(Block {
                base_fee_per_gas: Some(block_base_fee.load(Ordering::Relaxed).into()),
                ..Default::default()
            }))
        });
        provider.expect_fee_history().returning(move |_, _, _| {
            let base_fee = EthersU256::from(base_fee.load(Ordering::Relaxed));
            Ok(FeeHistory {
                oldest_block: 0.into(),
                reward: vec![vec![flat_tip.map_or(base_fee / 200, Into::into)]; 10],
                base_fee_per_gas: vec![base_fee; 11],
                gas_used_ratio: vec![0.5; 10],
            })
        });
        provider.expect_get_balance().returning(move |_| {
            balance
                .map(Into::into)
                .map_err(|()| ChainCommunicationError::CustomError("RPC unavailable".into()))
        });
        Arc::new(provider)
    }

    /// Fixes the fresh estimate at the 12-05 first price: 552 gwei max fee, 2 gwei tip.
    async fn estimate_12_05(
        balance: Result<EthersU256, ()>,
        old: Option<&GasPrice>,
        broadcast: bool,
    ) -> Result<GasPrice, LanderError> {
        let provider = provider_with_balance(Arc::new(AtomicU64::new(100 * GWEI)), None, balance);
        let overrides = TransactionOverrides {
            max_fee_per_gas: Some((552 * GWEI).into()),
            max_priority_fee_per_gas: Some((2 * GWEI).into()),
            ..Default::default()
        };
        estimate_gas_price(
            &provider,
            &precursor_12_05(old),
            &overrides,
            &KnownHyperlaneDomain::Ethereum.into(),
            broadcast,
        )
        .await
    }

    #[tokio::test]
    async fn test_unaffordable_escalation_holds_the_old_price() {
        // After the top-up to 3.19 ETH: the old 1,430 gwei costs 3.17 ETH, but the
        // next +10% step to 1,573 gwei costs 3.48 ETH.
        let old = eip1559_gwei_milli(1_430_000, 5_000);
        let escalated = estimate_12_05(Ok(EthersU256::MAX), Some(&old), true).await;
        assert_eq!(
            escalated.unwrap(),
            eip1559_gwei_milli(1_573_000, 5_500),
            "an ample balance escalates"
        );
        let held = estimate_12_05(Ok(milli_eth(3_190)), Some(&old), true).await;
        assert_eq!(held.unwrap(), old);
    }

    /// A stored price that was never broadcast is not reused when the new price is
    /// unaffordable: the send defers, as for a transaction without a stored price.
    #[tokio::test]
    async fn test_unaffordable_unsent_eip1559_tx_defers_instead_of_reusing_stored_price() {
        let old = eip1559_gwei_milli(1_430_000, 5_000);
        let unsent = estimate_12_05(Ok(milli_eth(3_190)), Some(&old), false).await;
        assert!(
            matches!(unsent, Err(LanderError::TxSubmissionDeferred)),
            "{unsent:?}"
        );
    }

    /// Legacy counterpart of the EIP-1559 cases above, on a zero-base-fee chain.
    #[tokio::test]
    async fn test_unaffordable_legacy_escalation_holds_only_a_broadcast_price() {
        let old = EthersU256::from(10 * GWEI);
        let estimate = |balance: EthersU256, broadcast: bool| async move {
            let mut provider = MockEvmProvider::new();
            provider.expect_get_block().returning(|_| {
                Ok(Some(Block {
                    base_fee_per_gas: Some(EthersU256::zero()),
                    ..Default::default()
                }))
            });
            provider.expect_fee_history().returning(|_, _, _| {
                Ok(FeeHistory {
                    oldest_block: 0.into(),
                    reward: vec![vec![GWEI.into()]; 10],
                    base_fee_per_gas: vec![EthersU256::zero(); 11],
                    gas_used_ratio: vec![0.5; 10],
                })
            });
            provider
                .expect_get_balance()
                .returning(move |_| Ok(balance.into()));
            let provider: Arc<dyn EvmProviderForLander> = Arc::new(provider);
            let mut precursor = dummy_tx_precursor(ExpectedTxType::Legacy, H160::random());
            precursor.tx.set_gas(GAS_LIMIT_12_05);
            precursor.tx.set_gas_price(old);
            estimate_gas_price(
                &provider,
                &precursor,
                &TransactionOverrides::default(),
                &KnownHyperlaneDomain::BinanceSmartChain.into(),
                broadcast,
            )
            .await
        };
        let old_price = GasPrice::NonEip1559 {
            gas_price: old.into(),
        };
        let escalated = estimate(EthersU256::MAX, true).await.unwrap();
        let escalated_cost = max_cost(&escalated, GAS_LIMIT_12_05.into(), 0.into()).unwrap();
        let old_cost = max_cost(&old_price, GAS_LIMIT_12_05.into(), 0.into()).unwrap();
        assert!(escalated_cost > old_cost, "{escalated:?}");
        // Covers the old price but not the escalated one.
        let balance = escalated_cost - 1;
        assert_eq!(estimate(balance, true).await.unwrap(), old_price);
        let unsent = estimate(balance, false).await;
        assert!(
            matches!(unsent, Err(LanderError::TxSubmissionDeferred)),
            "{unsent:?}"
        );
    }

    /// With an ample balance, an unsent transaction's stored price is escalated as a
    /// broadcast one's is. It is only sent unchanged if it is also the fresh estimate.
    #[tokio::test]
    async fn test_unsent_stored_price_is_sent_only_as_a_bump_or_the_fresh_estimate() {
        let legacy = |gas_price: u64| GasPrice::NonEip1559 {
            gas_price: gas_price.into(),
        };
        let price_override = |gas_price: u64| TransactionOverrides {
            gas_price: Some(gas_price.into()),
            ..Default::default()
        };
        // Without a gas price override, the estimate on this zero-base-fee chain is
        // the stored price within the cap.
        let price_cap = |cap: u64| TransactionOverrides {
            gas_price_cap: Some(cap.into()),
            ..Default::default()
        };
        // (overrides, stored price, broadcast, sent price or None if deferred)
        let cases = [
            // The escalation is capped at 3× the 10 gwei estimate, below the stored 40.
            (
                price_override(10 * GWEI),
                Some(40 * GWEI),
                true,
                Some(40 * GWEI),
            ),
            (price_override(10 * GWEI), Some(40 * GWEI), false, None),
            (price_cap(10 * GWEI), Some(40 * GWEI), true, Some(40 * GWEI)),
            (price_cap(10 * GWEI), Some(40 * GWEI), false, None),
            // Within the escalation cap, the stored price is bumped by 10%.
            (
                price_override(10 * GWEI),
                Some(10 * GWEI),
                true,
                Some(11 * GWEI),
            ),
            (
                price_override(10 * GWEI),
                Some(10 * GWEI),
                false,
                Some(11 * GWEI),
            ),
            // A zero price cannot be bumped, but it is also the fresh estimate.
            (price_override(0), Some(0), false, Some(0)),
            // Without a stored price, the estimate is sent as is.
            (price_override(10 * GWEI), None, false, Some(10 * GWEI)),
        ];
        for (overrides, stored, broadcast, expected) in cases {
            let mut provider = MockEvmProvider::new();
            provider.expect_get_block().returning(|_| {
                Ok(Some(Block {
                    base_fee_per_gas: Some(EthersU256::zero()),
                    ..Default::default()
                }))
            });
            provider.expect_fee_history().returning(|_, _, _| {
                Ok(FeeHistory {
                    oldest_block: 0.into(),
                    reward: vec![vec![GWEI.into()]; 10],
                    base_fee_per_gas: vec![EthersU256::zero(); 11],
                    gas_used_ratio: vec![0.5; 10],
                })
            });
            provider
                .expect_get_balance()
                .returning(|_| Ok(EthersU256::MAX.into()));
            let provider: Arc<dyn EvmProviderForLander> = Arc::new(provider);
            let mut precursor = dummy_tx_precursor(ExpectedTxType::Legacy, H160::random());
            precursor.tx.set_gas(21_000);
            if let Some(stored) = stored {
                precursor.tx.set_gas_price(stored);
            }
            let result = estimate_gas_price(
                &provider,
                &precursor,
                &overrides,
                &KnownHyperlaneDomain::BinanceSmartChain.into(),
                broadcast,
            )
            .await;
            let case = format!(
                "price {:?}, cap {:?}, stored {stored:?}, broadcast {broadcast}",
                overrides.gas_price, overrides.gas_price_cap
            );
            match expected {
                Some(expected) => assert_eq!(result.unwrap(), legacy(expected), "{case}"),
                None => assert!(
                    matches!(result, Err(LanderError::TxSubmissionDeferred)),
                    "{case}: {result:?}"
                ),
            }
        }
    }

    /// The escalation holds each EIP-1559 fee separately. An unsent transaction whose
    /// stored max fee is held, above 3× the fresh 552 gwei, while its tip is bumped, is
    /// sent with the stored max fee.
    #[tokio::test]
    async fn test_unsent_tx_with_one_fee_held_is_sent() {
        let old = eip1559_gwei_milli(1_700_000, 2_000);
        let price = estimate_12_05(Ok(EthersU256::MAX), Some(&old), false).await;
        assert_eq!(price.unwrap(), eip1559_gwei_milli(1_700_000, 2_200));
    }

    /// Estimates are clamped to the priority fee cap, so a first send can store a tip
    /// equal to the cap, and its 10% bump then exceeds the cap. The retry after a failed
    /// send keeps the stored price, as a broadcast transaction does, rather than
    /// deferring on every pass while the estimated tip stays near the cap.
    #[tokio::test]
    async fn test_unsent_tx_at_the_priority_fee_cap_keeps_its_stored_price() {
        // A 1 gwei base fee puts the default cap at its 5 gwei floor, below the 10 gwei tips.
        let provider = provider_with_balance(
            Arc::new(AtomicU64::new(GWEI)),
            Some(10 * GWEI),
            Ok(EthersU256::MAX),
        );
        let domain = KnownHyperlaneDomain::Ethereum.into();
        let overrides = TransactionOverrides::default();
        let mut precursor = precursor_12_05(None);
        let first = estimate_gas_price(&provider, &precursor, &overrides, &domain, false)
            .await
            .unwrap();
        assert!(
            matches!(&first, GasPrice::Eip1559 { max_priority_fee, .. } if *max_priority_fee == (5 * GWEI).into()),
            "{first:?}"
        );
        set_price(&mut precursor, &first);
        for broadcast in [false, true] {
            let retry =
                estimate_gas_price(&provider, &precursor, &overrides, &domain, broadcast).await;
            assert_eq!(retry.unwrap(), first, "broadcast {broadcast}");
        }
    }

    #[tokio::test]
    async fn test_unaffordable_old_price_defers() {
        let old = eip1559_gwei_milli(1_430_000, 5_000);
        for (balance, old) in [
            // Before the top-up, even the first 552 gwei price (1.22 ETH) is unaffordable.
            (Ok(milli_eth(497)), None),
            (Ok(milli_eth(497)), Some(&old)),
            (Ok(milli_eth(3_000)), Some(&old)),
            (Err(()), Some(&old)),
        ] {
            assert!(
                matches!(
                    estimate_12_05(balance, old, old.is_some()).await,
                    Err(LanderError::TxSubmissionDeferred)
                ),
                "{balance:?} {old:?}"
            );
        }
    }

    /// A legacy first send has no price until the node's is read. It is read before
    /// nonce assignment, so the overrides and the balance ceiling apply to it.
    #[tokio::test]
    async fn test_unpriced_legacy_send_is_priced_and_capped_to_balance() {
        let overrides = TransactionOverrides {
            min_gas_price: Some((3 * GWEI).into()),
            ..Default::default()
        };
        // Zero base fee, then a failed EIP-1559 estimate on a block without one.
        for fee_history_fails in [false, true] {
            for (balance, expected) in [
                (Ok(EthersU256::MAX), Some(3 * GWEI)),
                (Ok(milli_eth(1)), None),
                (Err(()), None),
            ] {
                let mut provider = MockEvmProvider::new();
                provider.expect_get_block().returning(move |_| {
                    Ok(Some(Block {
                        base_fee_per_gas: (!fee_history_fails).then(EthersU256::zero),
                        ..Default::default()
                    }))
                });
                provider.expect_fee_history().returning(move |_, _, _| {
                    if fee_history_fails {
                        return Err(ChainCommunicationError::CustomError("unsupported".into()));
                    }
                    Ok(FeeHistory {
                        oldest_block: 0.into(),
                        reward: vec![vec![GWEI.into()]; 10],
                        base_fee_per_gas: vec![EthersU256::zero(); 11],
                        gas_used_ratio: vec![0.5; 10],
                    })
                });
                // The node's price is below the configured minimum.
                provider
                    .expect_get_gas_price()
                    .once()
                    .returning(|| Ok(GWEI.into()));
                provider.expect_get_balance().returning(move |_| {
                    balance.map(Into::into).map_err(|()| {
                        ChainCommunicationError::CustomError("RPC unavailable".into())
                    })
                });
                let provider: Arc<dyn EvmProviderForLander> = Arc::new(provider);
                let mut precursor = dummy_tx_precursor(ExpectedTxType::Legacy, H160::random());
                precursor.tx.set_gas(GAS_LIMIT_12_05);
                let result = estimate_gas_price(
                    &provider,
                    &precursor,
                    &overrides,
                    &KnownHyperlaneDomain::BinanceSmartChain.into(),
                    false,
                )
                .await;
                match expected {
                    Some(gas_price) => assert_eq!(
                        result.unwrap(),
                        GasPrice::NonEip1559 {
                            gas_price: gas_price.into()
                        }
                    ),
                    None => assert!(
                        matches!(result, Err(LanderError::TxSubmissionDeferred)),
                        "{balance:?}: {result:?}"
                    ),
                }
            }
        }
    }

    #[tokio::test]
    async fn test_balance_ceiling_holds_or_bumps_by_at_least_ten_percent() {
        let balance = milli_eth(300);
        // Without the floor, a flat tip would hit its 3× cap in sub-10% steps, so the
        // tip rises with the base fee. With the floor, a flat 0.1 gwei tip escalates
        // freely: the floor raises its cap to 3 gwei.
        for (floor, flat_tip) in [(None, None), (Some(GWEI), Some(GWEI / 10))] {
            let overrides = TransactionOverrides {
                priority_fee_percentile: Some(50.0),
                min_priority_fee_per_gas: Some(gwei_milli(50).into()),
                priority_fee_escalation_floor: floor.map(Into::into),
                ..Default::default()
            };
            // Fees rise 5% a round, so uncapped escalation outgrows the balance.
            let base_fee = Arc::new(AtomicU64::new(20 * GWEI));
            let provider = provider_with_balance(base_fee.clone(), flat_tip, Ok(balance));
            let mut precursor = precursor_12_05(None);
            let (mut holds, mut bumps) = (0, 0);
            for round in 0..40 {
                let old = precursor.extract_gas_price();
                // Every round after the first replaces a broadcast transaction.
                let price = estimate_gas_price(
                    &provider,
                    &precursor,
                    &overrides,
                    &KnownHyperlaneDomain::Ethereum.into(),
                    round > 0,
                )
                .await
                .unwrap();
                let cost = max_cost(&price, GAS_LIMIT_12_05.into(), 0.into()).unwrap();
                assert!(cost <= balance, "{floor:?} round {round}: {price:?}");
                if let (
                    GasPrice::Eip1559 {
                        max_fee: old_fee,
                        max_priority_fee: old_tip,
                    },
                    GasPrice::Eip1559 {
                        max_fee,
                        max_priority_fee,
                    },
                ) = (&old, &price)
                {
                    if price == old {
                        holds += 1;
                    } else {
                        // Geth's replacement threshold, with its integer division.
                        let bumped = |new: &U256, old: &U256| *new >= *old * 110 / 100;
                        assert!(
                            bumped(max_fee, old_fee) && bumped(max_priority_fee, old_tip),
                            "{floor:?} round {round}: {old:?} -> {price:?}"
                        );
                        bumps += 1;
                    }
                }
                set_price(&mut precursor, &price);
                base_fee.store(
                    base_fee.load(Ordering::Relaxed) / 100 * 105,
                    Ordering::Relaxed,
                );
            }
            assert!(
                bumps > 0 && holds > 0,
                "{floor:?}: {bumps} bumps, {holds} holds"
            );
        }
    }

    #[tokio::test]
    async fn zksync_fee_and_block_are_read_concurrently() {
        let client = YieldingRpcClient::new([
            (
                "eth_getBlockByNumber",
                serde_json::to_value(Block::<TxHash> {
                    base_fee_per_gas: Some(10.into()),
                    ..Default::default()
                })
                .expect("serialize block response"),
            ),
            (
                "zks_estimateFee",
                serde_json::to_value(ZksyncEstimateFeeResponse {
                    gas_limit: 21_000.into(),
                    max_fee_per_gas: 30.into(),
                    max_priority_fee_per_gas: 2.into(),
                    gas_per_pubdata_limit: 800.into(),
                })
                .expect("serialize fee response"),
            ),
        ]);
        let provider: Arc<dyn EvmProviderForLander> =
            Arc::new(hyperlane_ethereum::EthereumProvider::new(
                Arc::new(ethers::providers::Provider::new(client.clone())),
                KnownHyperlaneDomain::Zksync.into(),
            ));
        let precursor = dummy_tx_precursor(ExpectedTxType::Eip1559, H160::zero());

        let (fees, _) = estimate_eip1559_fees_zksync(&provider, &precursor.tx)
            .await
            .expect("estimate zkSync fees concurrently with block read");

        assert_eq!(fees, (10.into(), 30.into(), 2.into()));
        assert_eq!(client.total(), 2);
        assert_eq!(client.peak(), 2);
    }

    #[tokio::test]
    async fn test_fee_history_failure_defers_instead_of_reusing_stored_fees() {
        let mut provider = MockEvmProvider::new();
        provider.expect_get_block().returning(|_| {
            Ok(Some(Block {
                base_fee_per_gas: Some(1.into()),
                ..Default::default()
            }))
        });
        provider.expect_fee_history().returning(|_, _, _| {
            Err(ChainCommunicationError::CustomError(
                "RPC unavailable".into(),
            ))
        });
        let provider: Arc<dyn EvmProviderForLander> = Arc::new(provider);
        let mut precursor = dummy_tx_precursor(ExpectedTxType::Eip1559, H160::zero());
        precursor.tx.set_gas_price(gwei_milli(100_000));
        assert!(matches!(
            estimate_gas_price(
                &provider,
                &precursor,
                &TransactionOverrides::default(),
                &KnownHyperlaneDomain::Ethereum.into(),
                true,
            )
            .await,
            Err(LanderError::TxSubmissionDeferred)
        ));
    }

    #[tokio::test]
    async fn test_zksync_uses_shared_priority_cap() {
        for custom_cap in [None, Some(20 * GWEI)] {
            let mut provider = MockEvmProvider::new();
            provider.expect_get_block().once().returning(|_| {
                Ok(Some(Block {
                    base_fee_per_gas: Some(GWEI.into()),
                    ..Default::default()
                }))
            });
            provider.expect_get_signer().returning(|| None);
            provider.expect_zk_estimate_fee().once().returning(|_| {
                Ok(ZksyncEstimateFeeResponse {
                    gas_limit: 21_000.into(),
                    gas_per_pubdata_limit: 800.into(),
                    max_fee_per_gas: (102 * GWEI).into(),
                    max_priority_fee_per_gas: (100 * GWEI).into(),
                })
            });
            let provider: Arc<dyn EvmProviderForLander> = Arc::new(provider);
            let domain = HyperlaneDomain::from_config(
                999_999,
                "testzksync",
                HyperlaneDomainProtocol::Ethereum,
                HyperlaneDomainTechnicalStack::ZkSync,
            )
            .unwrap();
            let precursor = dummy_tx_precursor(ExpectedTxType::Eip1559, H160::zero());
            let overrides = TransactionOverrides {
                priority_fee_cap: custom_cap.map(Into::into),
                ..Default::default()
            };
            let result = estimate_gas_price(&provider, &precursor, &overrides, &domain, false)
                .await
                .unwrap();
            let cap = custom_cap.unwrap_or(5 * GWEI);
            assert_eq!(
                result,
                GasPrice::Eip1559 {
                    max_fee: (2 * GWEI + cap).into(),
                    max_priority_fee: cap.into()
                }
            );
        }
    }

    async fn estimate_with_rewards(
        domain: &HyperlaneDomain,
        base_fee: EthersU256,
        reward: EthersU256,
        use_median_fallback: bool,
        overrides: &TransactionOverrides,
    ) -> Result<GasPrice, LanderError> {
        let mut provider = MockEvmProvider::new();
        provider.expect_get_block().once().returning(move |_| {
            Ok(Some(Block {
                base_fee_per_gas: Some(base_fee),
                ..Default::default()
            }))
        });
        // A zero base fee prices the first send at the node's legacy gas price.
        provider
            .expect_get_gas_price()
            .returning(|| Ok(GWEI.into()));
        let percentiles = if use_median_fallback {
            vec![5.0, 10.0, 15.0, 20.0, 50.0]
        } else {
            vec![5.0]
        };
        for percentile in percentiles {
            let reward = if use_median_fallback && percentile < 50.0 {
                EthersU256::zero()
            } else {
                reward
            };
            provider
                .expect_fee_history()
                .once()
                .withf(move |_, _, percentiles| percentiles == [percentile])
                .returning(move |_, _, _| {
                    Ok(FeeHistory {
                        oldest_block: 0.into(),
                        reward: vec![vec![reward]; 10],
                        base_fee_per_gas: vec![base_fee; 11],
                        gas_used_ratio: vec![0.5; 10],
                    })
                });
        }
        let provider: Arc<dyn EvmProviderForLander> = Arc::new(provider);
        let precursor = dummy_tx_precursor(ExpectedTxType::Eip1559, H160::zero());
        estimate_gas_price(&provider, &precursor, overrides, domain, false).await
    }

    /// Mocks exactly one fee history query, at the configured percentile. Any other
    /// query, including the default p5 and its fallbacks, fails the test.
    async fn estimate_with_configured_percentile(
        base_fee: EthersU256,
        rewards: Vec<EthersU256>,
        overrides: &TransactionOverrides,
    ) -> GasPrice {
        let percentile = overrides
            .priority_fee_percentile
            .expect("test requires a configured percentile");
        let mut provider = MockEvmProvider::new();
        provider.expect_get_block().once().returning(move |_| {
            Ok(Some(Block {
                base_fee_per_gas: Some(base_fee),
                ..Default::default()
            }))
        });
        provider
            .expect_fee_history()
            .once()
            .withf(move |_, _, percentiles| percentiles == [percentile])
            .returning(move |_, _, _| {
                Ok(FeeHistory {
                    oldest_block: 0.into(),
                    reward: rewards.iter().map(|reward| vec![*reward]).collect(),
                    base_fee_per_gas: vec![base_fee; rewards.len() + 1],
                    gas_used_ratio: vec![0.5; rewards.len()],
                })
            });
        let provider: Arc<dyn EvmProviderForLander> = Arc::new(provider);
        let precursor = dummy_tx_precursor(ExpectedTxType::Eip1559, H160::zero());
        estimate_gas_price(
            &provider,
            &precursor,
            overrides,
            &KnownHyperlaneDomain::Ethereum.into(),
            false,
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn test_configured_percentile_sets_the_tip() {
        // Per-block p50 tips from 0.04 to 0.5 gwei; the median is 0.135 gwei.
        let rewards = [40, 60, 80, 100, 120, 150, 200, 250, 300, 500]
            .into_iter()
            .map(gwei_milli)
            .collect();
        let overrides = TransactionOverrides {
            priority_fee_percentile: Some(50.0),
            min_priority_fee_per_gas: Some(gwei_milli(50).into()),
            ..Default::default()
        };
        let estimate =
            estimate_with_configured_percentile(gwei_milli(220), rewards, &overrides).await;
        assert_eq!(
            estimate,
            GasPrice::Eip1559 {
                max_fee: gwei_milli(440 + 135).into(),
                max_priority_fee: gwei_milli(135).into(),
            }
        );
    }

    #[tokio::test]
    async fn test_configured_percentile_ignores_one_outlier_block() {
        // Ethereum fee history at block 26596373: one block's p50 tip is 99.9 gwei.
        // The default estimator's jump rule priced the tip at the 5 gwei cap.
        let rewards = [0, 0, 1, 3, 8, 10, 10, 10, 69, 99_928]
            .into_iter()
            .map(gwei_milli)
            .collect();
        let overrides = TransactionOverrides {
            priority_fee_percentile: Some(50.0),
            min_priority_fee_per_gas: Some(gwei_milli(50).into()),
            ..Default::default()
        };
        let estimate =
            estimate_with_configured_percentile(gwei_milli(70), rewards, &overrides).await;
        // The median nonzero tip is 0.01 gwei, so the 0.05 gwei floor sets it.
        assert_eq!(
            estimate,
            GasPrice::Eip1559 {
                max_fee: gwei_milli(140 + 50).into(),
                max_priority_fee: gwei_milli(50).into(),
            }
        );
    }

    #[tokio::test]
    async fn test_configured_percentile_zero_rewards_use_the_floor() {
        // Zero rewards collapse the estimate to 100,000 wei, the tip that froze the
        // ethereum signer nonce. The configured floor must still apply.
        for (floor, expected_tip) in [
            (None, EthersU256::from(100_000)),
            (Some(gwei_milli(50)), gwei_milli(50)),
        ] {
            let overrides = TransactionOverrides {
                priority_fee_percentile: Some(50.0),
                min_priority_fee_per_gas: floor.map(Into::into),
                ..Default::default()
            };
            let estimate = estimate_with_configured_percentile(
                gwei_milli(220),
                vec![EthersU256::zero(); 10],
                &overrides,
            )
            .await;
            assert_eq!(
                estimate,
                GasPrice::Eip1559 {
                    max_fee: (gwei_milli(440) + expected_tip).into(),
                    max_priority_fee: expected_tip.into(),
                }
            );
        }
    }

    #[tokio::test]
    async fn priority_override_conflicts_use_the_final_fee_bounds() {
        for custom_cap in [None, Some(10 * GWEI)] {
            let cap = custom_cap.unwrap_or(5 * GWEI);
            for fixed_tip in [false, true] {
                for (max_fee, min_fee, total_cap, succeeds) in [
                    (None, None, None, false),
                    (None, None, Some(cap), true),
                    (Some(cap), None, None, true),
                    (Some(cap), Some(cap + 1), None, false),
                    (Some(cap), Some(cap + 1), Some(cap), true),
                ] {
                    let mut overrides = TransactionOverrides {
                        priority_fee_cap: custom_cap.map(Into::into),
                        max_fee_per_gas: max_fee.map(Into::into),
                        min_fee_per_gas: min_fee.map(Into::into),
                        gas_price_cap: total_cap.map(Into::into),
                        ..Default::default()
                    };
                    if fixed_tip {
                        overrides.max_priority_fee_per_gas = Some((25 * GWEI).into());
                    } else {
                        overrides.min_priority_fee_per_gas = Some((25 * GWEI).into());
                    }
                    let result = estimate_with_rewards(
                        &KnownHyperlaneDomain::Ethereum.into(),
                        GWEI.into(),
                        GWEI.into(),
                        false,
                        &overrides,
                    )
                    .await;
                    if succeeds {
                        assert!(
                            matches!(result.unwrap(), GasPrice::Eip1559 { max_priority_fee, .. } if max_priority_fee == cap.into())
                        );
                    } else {
                        assert!(matches!(result, Err(LanderError::TxGasCapReached)));
                    }
                    // These EIP-1559-only settings must not reject a legacy chain.
                    assert!(estimate_with_rewards(
                        &KnownHyperlaneDomain::BinanceSmartChain.into(),
                        0.into(),
                        GWEI.into(),
                        false,
                        &overrides
                    )
                    .await
                    .is_ok());
                }
            }
        }
    }

    #[tokio::test]
    async fn test_zero_low_percentiles_use_median_on_all_chains() {
        for (domain, tip) in [
            (KnownHyperlaneDomain::Ethereum, 2_000),
            (KnownHyperlaneDomain::Polygon, 2_000),
            (KnownHyperlaneDomain::Sepolia, 2_000),
        ] {
            // The mock expects p5/p10/p15/p20 to return zero and p50 to supply
            // the ordinary tip. Any p100 request fails the test.
            let estimate = estimate_with_rewards(
                &domain.into(),
                gwei_milli(1_000),
                gwei_milli(tip),
                true,
                &TransactionOverrides::default(),
            )
            .await
            .unwrap();
            assert_eq!(
                estimate,
                GasPrice::Eip1559 {
                    max_fee: gwei_milli(2_000 + tip).into(),
                    max_priority_fee: gwei_milli(tip).into(),
                }
            );
        }
    }

    #[tokio::test]
    async fn test_ethereum_outlier_rewards_are_capped() {
        let overrides = TransactionOverrides::default();
        for use_median_fallback in [false, true] {
            let estimate = estimate_with_rewards(
                &KnownHyperlaneDomain::Ethereum.into(),
                gwei_milli(470),
                gwei_milli(4_146_000),
                use_median_fallback,
                &overrides,
            )
            .await
            .unwrap();
            assert_eq!(
                estimate,
                GasPrice::Eip1559 {
                    max_fee: gwei_milli(5_940).into(),
                    max_priority_fee: gwei_milli(5_000).into(),
                }
            );
        }
    }

    #[tokio::test]
    async fn test_ethereum_cap_does_not_raise_low_or_zero_rewards() {
        for (reward, expected_tip) in [(0, 100_000), (2_000, 2 * GWEI), (5_000, 5 * GWEI)] {
            let estimate = estimate_with_rewards(
                &KnownHyperlaneDomain::Ethereum.into(),
                gwei_milli(1_000),
                gwei_milli(reward),
                reward == 0,
                &TransactionOverrides::default(),
            )
            .await
            .unwrap();
            assert_eq!(
                estimate,
                GasPrice::Eip1559 {
                    max_fee: (EthersU256::from(2 * GWEI) + expected_tip).into(),
                    max_priority_fee: expected_tip.into(),
                }
            );
        }
    }

    #[tokio::test]
    async fn test_all_chains_use_default_or_custom_priority_cap() {
        use KnownHyperlaneDomain::{Ethereum, Polygon};

        let flare = HyperlaneDomain::from_config(
            14,
            "flare",
            HyperlaneDomainProtocol::Ethereum,
            HyperlaneDomainTechnicalStack::Other,
        )
        .unwrap();
        for (domain, base_fee, tip, custom_cap, expected_tip) in [
            (Polygon.into(), 1_000, 25_000, None, 5_000),
            (Polygon.into(), 1_000, 300_000, Some(250_000), 250_000),
            (Polygon.into(), 100_000, 300_000, Some(250_000), 250_000),
            (flare.clone(), 500_000, 1_500_000, None, 1_500_000),
            (flare, 1_000, 1_500_000, None, 5_000),
            (Ethereum.into(), 10_000, 100_000, Some(2_000), 2_000),
            (Ethereum.into(), 1_000, 2_000, Some(0), 0),
        ] {
            let overrides = TransactionOverrides {
                priority_fee_cap: custom_cap.map(|cap| gwei_milli(cap).into()),
                ..Default::default()
            };
            for use_median_fallback in [false, true] {
                let estimate = estimate_with_rewards(
                    &domain,
                    gwei_milli(base_fee),
                    gwei_milli(tip),
                    use_median_fallback,
                    &overrides,
                )
                .await
                .unwrap();
                assert_eq!(
                    estimate,
                    GasPrice::Eip1559 {
                        max_fee: gwei_milli(base_fee * 2 + expected_tip).into(),
                        max_priority_fee: gwei_milli(expected_tip).into(),
                    }
                );
            }
        }
    }

    #[tokio::test]
    async fn test_katana_network_fees_follow_rising_base_fee() {
        let domain = KnownHyperlaneDomain::Katana.into();
        for base_fee in [50, 500] {
            let estimate = estimate_with_rewards(
                &domain,
                gwei_milli(base_fee),
                gwei_milli(5),
                false,
                &TransactionOverrides::default(),
            )
            .await
            .unwrap();
            assert_eq!(
                estimate,
                GasPrice::Eip1559 {
                    max_fee: gwei_milli(base_fee * 2 + 5).into(),
                    max_priority_fee: gwei_milli(5).into(),
                }
            );
        }
    }

    #[tokio::test]
    async fn test_katana_fixed_fee_stall_and_recovery() {
        let domain = KnownHyperlaneDomain::Katana.into();
        let pending = GasPrice::Eip1559 {
            max_fee: gwei_milli(30).into(),
            max_priority_fee: gwei_milli(30).into(),
        };
        for (max_fee, tip, expected) in [
            // The former 0.01 gwei overrides prevent any further escalation.
            (10, 10, pending.clone()),
            // Recovery must bump both fields to replace the existing tx.
            (
                200,
                50,
                GasPrice::Eip1559 {
                    max_fee: gwei_milli(200).into(),
                    max_priority_fee: gwei_milli(50).into(),
                },
            ),
        ] {
            let overrides = TransactionOverrides {
                max_fee_per_gas: Some(gwei_milli(max_fee).into()),
                max_priority_fee_per_gas: Some(gwei_milli(tip).into()),
                ..Default::default()
            };
            let estimate =
                estimate_with_rewards(&domain, gwei_milli(50), gwei_milli(5), false, &overrides)
                    .await
                    .unwrap();
            assert_eq!(
                super::super::escalate_gas_price_if_needed(&pending, &estimate, &overrides),
                expected
            );
        }
    }

    #[tokio::test]
    async fn test_priority_overrides_preserve_base_fee_headroom_after_capping() {
        for (overrides, expected_tip) in [
            (
                TransactionOverrides {
                    min_priority_fee_per_gas: Some(gwei_milli(25_000).into()),
                    priority_fee_cap: Some(gwei_milli(25_000).into()),
                    ..Default::default()
                },
                25_000,
            ),
            (
                TransactionOverrides {
                    max_priority_fee_per_gas: Some(gwei_milli(25_000).into()),
                    priority_fee_cap: Some(gwei_milli(25_000).into()),
                    ..Default::default()
                },
                25_000,
            ),
            (
                TransactionOverrides {
                    max_priority_fee_per_gas: Some(gwei_milli(1_000).into()),
                    ..Default::default()
                },
                1_000,
            ),
            (
                TransactionOverrides {
                    min_priority_fee_per_gas: Some(gwei_milli(1_000).into()),
                    ..Default::default()
                },
                5_000,
            ),
        ] {
            let estimate = estimate_with_rewards(
                &KnownHyperlaneDomain::Ethereum.into(),
                gwei_milli(1_000),
                gwei_milli(4_146_000),
                true,
                &overrides,
            )
            .await
            .unwrap();
            assert_eq!(
                estimate,
                GasPrice::Eip1559 {
                    max_fee: gwei_milli(2_000 + expected_tip).into(),
                    max_priority_fee: gwei_milli(expected_tip).into(),
                }
            );
        }
    }

    #[test]
    fn test_priority_overrides_respect_explicit_total_fee_limits() {
        for overrides in [
            TransactionOverrides {
                min_priority_fee_per_gas: Some(gwei_milli(25_000).into()),
                max_fee_per_gas: Some(gwei_milli(7_000).into()),
                ..Default::default()
            },
            TransactionOverrides {
                min_priority_fee_per_gas: Some(gwei_milli(25_000).into()),
                gas_price_cap: Some(gwei_milli(7_000).into()),
                ..Default::default()
            },
        ] {
            assert_eq!(
                apply_1559_overrides(gwei_milli(7_000), gwei_milli(5_000), &overrides),
                (gwei_milli(7_000), gwei_milli(7_000))
            );
        }
    }

    #[test]
    fn test_priority_override_does_not_overflow_total_fee() {
        let overrides = TransactionOverrides {
            min_priority_fee_per_gas: Some(U256::MAX),
            ..Default::default()
        };
        assert_eq!(
            apply_1559_overrides(gwei_milli(7_000), gwei_milli(5_000), &overrides),
            (EthersU256::MAX, EthersU256::MAX)
        );
    }

    #[test]
    fn test_cap_priority_fee_outlier_tip_on_low_base_fee() {
        // Ethereum incident: 0.47 gwei base fee, 4146 gwei estimated tip
        let base_fee = gwei_milli(470);
        let priority_fee = gwei_milli(4_146_000);
        let max_fee = base_fee * 2 + priority_fee;

        let (capped_max_fee, capped_priority_fee) = cap_priority_fee(
            max_fee,
            priority_fee,
            priority_fee_cap(base_fee, &TransactionOverrides::default()),
        );

        let cap = EthersU256::from(MAX_PRIORITY_FEE_FLOOR_WEI);
        assert_eq!(capped_priority_fee, cap);
        assert_eq!(capped_max_fee, base_fee * 2 + cap);
    }

    #[test]
    fn test_cap_priority_fee_high_tip_relative_to_high_base_fee_unchanged() {
        // Flare-like: 500 gwei base fee, 1500 gwei tip
        let base_fee = gwei_milli(500_000);
        let priority_fee = gwei_milli(1_500_000);
        let max_fee = base_fee * 2 + priority_fee;

        assert_eq!(
            cap_priority_fee(
                max_fee,
                priority_fee,
                priority_fee_cap(base_fee, &TransactionOverrides::default())
            ),
            (max_fee, priority_fee)
        );
    }

    #[test]
    fn test_cap_priority_fee_below_cap_unchanged() {
        let base_fee = gwei_milli(470);
        let priority_fee = gwei_milli(2_000);
        let max_fee = base_fee * 2 + priority_fee;

        assert_eq!(
            cap_priority_fee(
                max_fee,
                priority_fee,
                priority_fee_cap(base_fee, &TransactionOverrides::default())
            ),
            (max_fee, priority_fee)
        );
    }

    #[test]
    fn test_cap_priority_fee_relative_cap() {
        let base_fee = gwei_milli(10_000);
        let priority_fee = gwei_milli(100_000);
        let max_fee = base_fee * 2 + priority_fee;

        let (capped_max_fee, capped_priority_fee) = cap_priority_fee(
            max_fee,
            priority_fee,
            priority_fee_cap(base_fee, &TransactionOverrides::default()),
        );

        let cap = base_fee * MAX_PRIORITY_FEE_BASE_FEE_MULTIPLIER;
        assert_eq!(capped_priority_fee, cap);
        assert_eq!(capped_max_fee, base_fee * 2 + cap);
    }

    #[test]
    fn test_cap_priority_fee_huge_base_fee_no_overflow() {
        let base_fee = EthersU256::MAX;
        let priority_fee = EthersU256::MAX;
        let max_fee = EthersU256::MAX;

        assert_eq!(
            cap_priority_fee(
                max_fee,
                priority_fee,
                priority_fee_cap(base_fee, &TransactionOverrides::default())
            ),
            (max_fee, priority_fee)
        );
    }
}
