//! Re-exports matching list types from hyperlane-core and adds relayer-specific extensions.

pub use hyperlane_core::matching_list::*;

use hyperlane_core::QueueOperation;

/// Extension trait for relayer-specific matching on queue operations
pub trait MatchingListExt {
    /// Check if queue operation matches any of the rules.
    /// If the matching list is empty, we assume the queue operation does not match.
    fn op_matches(&self, op: &QueueOperation) -> bool;
}

impl MatchingListExt for MatchingList {
    fn op_matches(&self, op: &QueueOperation) -> bool {
        self.0.as_ref().is_some_and(|rules| {
            rules
                .iter()
                .any(ListElement::operation_matcher(op.as_ref()))
        })
    }
}
