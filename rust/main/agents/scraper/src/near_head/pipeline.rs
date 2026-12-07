//! Observe canonical history, ingest complete event ranges, then publish confirmed history.
use std::{collections::BTreeMap, time::Duration};

use eyre::{ensure, Result};
use futures::{stream, StreamExt, TryStreamExt};
use hyperlane_core::ReorgPeriod;
use tracing::warn;

use super::{
    source::{self, BlockSelector, Header, Source},
    store::{State, Store},
};

pub(super) async fn observe(source: &dyn Source, store: &Store) -> Result<State> {
    let state = store
        .state()
        .await?
        .ok_or_else(|| eyre::eyre!("Missing head state"))?;
    ensure!(
        !state.halted,
        "Reorg crossed published history; operator repair required"
    );
    let head = source.header(BlockSelector::Latest).await?;
    if head.height < state.indexed {
        // A lagging RPC can report an older head without disproving our stored
        // chain. Pause until it catches up; only a hash mismatch proves a reorg.
        store.pause(false).await?;
        eyre::bail!("RPC head is behind indexed history; waiting for a current observation");
    }
    let mut height = store.checkpoint(state.indexed.min(head.height)).await?;
    let ancestor = loop {
        let header = if height == head.height {
            head.clone()
        } else {
            source.header(BlockSelector::Height(height)).await?
        };
        if store.hash(height).await? == Some(header.hash) {
            break header;
        }
        store.pause(height == state.confirmed).await?;
        ensure!(
            height > state.confirmed,
            "Reorg crossed published history; operator repair required"
        );
        height = store
            .checkpoint(
                height
                    .checked_sub(1)
                    .ok_or_else(|| eyre::eyre!("Missing common ancestor"))?,
            )
            .await?;
    };
    if ancestor.hash != head.hash {
        verify(source, &head).await?;
    }
    store.observe(&state, &ancestor, &head).await?;
    store
        .state()
        .await?
        .ok_or_else(|| eyre::eyre!("Missing observed state"))
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct CountCache {
    pub(super) boundary: Option<(ethers::types::H256, [u32; 4])>,
    /// Highest indexed height through which stored dispatches and insertions
    /// matched hash-pinned contract counts in this process. Counts are
    /// cumulative, so a match proves every earlier range complete, including
    /// ranges appended while counts were unavailable.
    pub(super) proven_through: Option<u64>,
    /// Latest indexed slots for dispatch, delivery, and gas payment.
    pub(super) event_slots: [u64; 3],
}

/// Sequence sources page by nonce internally. Only block-indexed reads need
/// their height range limited by the configured chunk size.
fn page_end(source: &dyn Source, after: u64, head: u64, chunk_size: u64) -> u64 {
    if source.indexes_by_sequence() {
        head
    } else {
        head.min(after.saturating_add(chunk_size))
    }
}

/// Returns (more indexing work, appended events).
pub(super) async fn ingest_cached(
    source: &dyn Source,
    store: &Store,
    state: &State,
    chunk_size: u64,
    count_cache: &mut CountCache,
) -> Result<(bool, bool)> {
    ensure!(chunk_size > 0, "Empty indexing range");
    if state.indexed == state.head {
        return Ok((false, false));
    }
    let available_head = source
        .indexing_tip()
        .await?
        .unwrap_or(state.head)
        .min(state.head);
    if available_head <= state.indexed {
        return Ok((false, false));
    }
    let start_counts = match count_cache
        .boundary
        .as_ref()
        .filter(|(hash, _)| *hash == state.hash)
    {
        Some((_, counts)) => *counts,
        None => {
            let counts = store.sequence_counts().await?;
            count_cache.boundary = Some((state.hash, counts));
            counts
        }
    };
    let requested_end = page_end(source, state.indexed, available_head, chunk_size);
    if source.has_events_after(start_counts).await? == Some(false) {
        let boundary = source
            .range_end(state.indexed, requested_end, available_head)
            .await?;
        ensure!(
            source
                .fresh_header(BlockSelector::Height(state.indexed))
                .await?
                .hash
                == state.hash,
            "Indexed boundary changed during range fetch"
        );
        verify(source, &boundary).await?;
        store.append(state, &[(boundary.clone(), vec![])]).await?;
        count_cache.boundary = Some((boundary.hash, start_counts));
        return Ok((boundary.height < state.head, false));
    }
    let mut boundary = source
        .range_end(state.indexed, requested_end, available_head)
        .await?;
    let mut end = boundary.height;
    let mut by_block = BTreeMap::<u64, Vec<source::Event>>::new();
    // Retain exact range validation where historical state is available, but do
    // not let a pruned-state RPC prevent catch-up from durable sequence counts.
    let end_counts = async {
        match source.counts(boundary.hash).await {
            Ok(counts) => Ok::<_, eyre::Report>(counts),
            Err(error) => {
                warn!(
                    domain = store.domain,
                    height = boundary.height,
                    ?error,
                    "Historical sequence counts unavailable; using durable continuity"
                );
                Ok(None)
            }
        }
    };
    let (batch, end_counts) = tokio::try_join!(
        source.events_after(state.indexed.saturating_add(1), end, start_counts),
        end_counts,
    )?;
    // Native sequence pages can reveal a late event behind the block cursor.
    let overlaps_indexed = batch.events.iter().any(|e| e.block_number <= state.indexed);
    ensure!(
        !overlaps_indexed || source.indexes_by_sequence(),
        "Event outside requested block range"
    );
    let sequences = advance_sequences(&batch.events, start_counts);
    let replay_provisional = overlaps_indexed
        || sequences.is_err()
        || count_cache.proven_through.unwrap_or(state.confirmed) < state.indexed;
    let validated_counts = match sequences.and_then(|counts| {
        ensure!(!overlaps_indexed, "Sequence page overlaps indexed history");
        ensure!(
            end_counts.is_none_or(|end| end == [counts[0], counts[3]]),
            "Incomplete event range"
        );
        Ok(counts)
    }) {
        Ok(counts) => counts,
        Err(error) => {
            if state.indexed == state.confirmed || replay_provisional {
                count_cache
                    .retry_gap(source, store, state, chunk_size)
                    .await?;
            } else if !matches!(
                source.counts(state.hash).await,
                Ok(Some(counts)) if counts == [start_counts[0], start_counts[3]]
            ) {
                // A forward omission can coexist with a complete, publishable prefix.
                // Invalidate its cached proof only if the indexed boundary fails revalidation.
                count_cache.proven_through = None;
            }
            return Err(error);
        }
    };
    ensure!(
        batch.through > state.indexed,
        "Event batch made no block progress"
    );
    if batch.through < end {
        boundary = source
            .range_end(state.indexed, batch.through, available_head)
            .await?;
        end = boundary.height;
    }
    let events = batch.events;
    let event_count = events.len();
    let mut event_slots = count_cache.event_slots;
    for event in events {
        ensure!(
            event.block_number > state.indexed && event.block_number <= end,
            "Event outside requested range"
        );
        let slot = match &event.data {
            source::EventData::Dispatch(_) => Some(&mut event_slots[0]),
            source::EventData::Delivery(_) => Some(&mut event_slots[1]),
            source::EventData::Gas { .. } => Some(&mut event_slots[2]),
            source::EventData::Insertion { .. } => None,
        };
        if let Some(slot) = slot {
            *slot = (*slot).max(event.block_number);
        }
        by_block.entry(event.block_number).or_default().push(event);
    }
    // Empty ranges still advance, using only their end header as a checkpoint.
    by_block.entry(end).or_default();
    let blocks: Vec<_> = stream::iter(by_block)
        .map(|(height, mut events)| {
            let boundary = &boundary;
            async move {
                let header = if height == end {
                    boundary.clone()
                } else {
                    source.header(BlockSelector::Height(height)).await?
                };
                ensure!(
                    events
                        .iter()
                        .all(|event| event.block_hash.is_zero() || event.block_hash == header.hash),
                    "Range contains logs from another fork"
                );
                for event in &mut events {
                    event.block_hash = header.hash;
                }
                Ok::<_, eyre::Report>((header, events))
            }
        })
        .buffered(8)
        .try_collect()
        .await?;
    ensure!(
        source
            .fresh_header(BlockSelector::Height(state.indexed))
            .await?
            .hash
            == state.hash,
        "Indexed boundary changed during range fetch"
    );
    verify(source, &boundary).await?;
    store.append(state, &blocks).await?;
    count_cache.event_slots = event_slots;
    count_cache.boundary = Some((boundary.hash, validated_counts));
    if end_counts.is_some() {
        count_cache.proven_through = Some(end);
    }
    Ok((end < state.head, event_count > 0))
}

impl CountCache {
    /// A forward retry cannot see a sequence behind its confirmed cursor. Reread
    /// the retained empty suffix only on a gap, using the source's native paging.
    pub(super) async fn retry_gap(
        &mut self,
        source: &dyn Source,
        store: &Store,
        state: &State,
        chunk_size: u64,
    ) -> Result<()> {
        self.boundary = None;
        self.proven_through = None;
        let confirmed;
        let state = if state.indexed > state.confirmed {
            store.rewind_to_confirmed(state).await?;
            confirmed = store
                .state()
                .await?
                .ok_or_else(|| eyre::eyre!("Missing rewound head"))?;
            &confirmed
        } else {
            state
        };
        let Some(height) = store.empty_suffix_anchor(state.confirmed).await? else {
            return Ok(());
        };
        let sequences = store.sequence_counts().await?;
        let mut cursor = height;
        while cursor < state.confirmed {
            let end = page_end(source, cursor, state.confirmed, chunk_size);
            let batch = source
                .events_after(cursor.saturating_add(1), end, sequences)
                .await?;
            ensure!(
                cursor < batch.through && batch.through <= end,
                "Invalid gap retry range"
            );
            for event in &batch.events {
                ensure!(
                    event.block_number > cursor && event.block_number <= batch.through,
                    "Event outside gap retry range"
                );
                if advance_sequences(std::slice::from_ref(event), sequences)? == sequences {
                    continue;
                }
                let header = source.fresh_header(event.block_number.into()).await?;
                ensure!(
                    event.block_hash.is_zero() || event.block_hash == header.hash,
                    "Cannot verify historical sequence on the canonical chain"
                );
                let anchor = source.fresh_header(height.into()).await?;
                ensure!(
                    source.fresh_header(state.confirmed.into()).await?.hash == state.hash,
                    "Confirmed block changed during gap retry"
                );
                store.rewind(state, Some(&anchor)).await?;
                warn!(
                    domain = store.domain,
                    height,
                    missing_at = event.block_number,
                    "Replaying missing sequence behind confirmed cursor"
                );
                return Ok(());
            }
            cursor = batch.through;
        }
        Ok(())
    }
}

pub(super) fn advance_sequences(events: &[source::Event], mut next: [u32; 4]) -> Result<[u32; 4]> {
    const STREAMS: [&str; 4] = ["dispatch", "delivery", "gas payment", "insertion"];
    for event in events {
        let (stream, index) = match &event.data {
            source::EventData::Dispatch(message) => (0, Some(message.nonce)),
            source::EventData::Delivery(_) => (1, event.sequence),
            source::EventData::Gas { .. } => (2, event.sequence),
            source::EventData::Insertion { index, .. } => (3, Some(*index)),
        };
        let Some(index) = index else { continue };
        ensure!(
            index == next[stream],
            "Missing or unordered {} sequence: expected {}, received {}",
            STREAMS[stream],
            next[stream],
            index
        );
        next[stream] = index
            .checked_add(1)
            .ok_or_else(|| eyre::eyre!("Event sequence overflow"))?;
    }
    Ok(next)
}

async fn verify(source: &dyn Source, header: &Header) -> Result<()> {
    ensure!(
        source
            .fresh_header(BlockSelector::Height(header.height))
            .await?
            .hash
            == header.hash,
        "Chain changed during RPC reads"
    );
    Ok(())
}

/// Shortest lease on a head observation that confirmation will accept.
pub(super) const MIN_CONFIRMATION_LEASE: Duration = Duration::from_secs(60);

/// Confirmation needs a recent healthy observation: pauses clear `healthy`, so a
/// lagging or reorging RPC stops publication. It does not need
/// a fresh one: confirmation rechecks ancestry against the RPC before
/// committing, and an older head only lowers the depth/tag boundary. The lease
/// therefore spans one poll plus database latency rather than equalling it.
pub(super) fn confirmation_lease(poll_interval: Duration) -> Duration {
    poll_interval.saturating_mul(2).max(MIN_CONFIRMATION_LEASE)
}

#[derive(Default)]
pub(super) struct Confirmation {
    pub(super) counts: [u64; 4],
    pub(super) page_limited: bool,
}

pub(super) async fn confirm_leased_through(
    source: &dyn Source,
    store: &Store,
    period: &ReorgPeriod,
    lease: Duration,
    publishable: u64,
) -> Result<Confirmation> {
    let state = store
        .state()
        .await?
        .ok_or_else(|| eyre::eyre!("Missing head state"))?;
    ensure!(!state.halted, "Confirmed history requires operator repair");
    if state.indexed == state.confirmed || publishable <= state.confirmed {
        return Ok(Confirmation::default());
    }
    let tagged = match period {
        ReorgPeriod::Tag(tag) if tag != "latest" => Some(source.header(tag_selector(tag)?).await?),
        _ => None,
    };
    let through = match period {
        ReorgPeriod::Blocks(depth) => state.head.saturating_sub(u64::from(depth.get())),
        _ => tagged
            .as_ref()
            .map(|header| header.height)
            .unwrap_or(state.head),
    };
    // A tag read after the head observation can be newer than it. Everything up
    // to the observed head is then final; confirm only that observed history.
    let through = through.min(state.head);
    if through <= state.confirmed {
        return Ok(Confirmation::default());
    }
    let target = through.min(state.indexed).min(publishable);
    let through = store.confirmation_boundary(state.confirmed, target).await?;
    if through <= state.confirmed {
        return Ok(Confirmation::default());
    }
    let checkpoint = store.checkpoint_between(state.confirmed, through).await?;
    let boundary = match tagged {
        Some(header) if header.height == through => header,
        _ => {
            let after = checkpoint.map_or(state.confirmed, |height| height.saturating_sub(1));
            source.fresh_range_end(after, through, through).await?
        }
    };
    let through = boundary.height;
    if let Some(hash) = store.hash(through).await? {
        ensure!(
            hash == boundary.hash,
            "Confirmation boundary is on another fork"
        );
    }
    // A sparse boundary must be checked against the indexed range's canonical tip.
    let indexed_hash = source
        .fresh_header(BlockSelector::Height(state.indexed))
        .await?
        .hash;
    ensure!(
        indexed_hash == state.hash,
        "Indexed fork changed before confirmation"
    );
    Ok(Confirmation {
        counts: store.confirm(&state, &boundary, lease).await?,
        page_limited: through < target,
    })
}

pub(super) fn tag_selector(tag: &str) -> Result<BlockSelector> {
    match tag {
        "latest" => Ok(BlockSelector::Latest),
        "safe" => Ok(BlockSelector::Safe),
        "finalized" => Ok(BlockSelector::Finalized),
        _ => eyre::bail!("Unsupported reorgPeriod tag"),
    }
}
