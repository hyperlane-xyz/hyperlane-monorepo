use std::sync::Arc;

use hyperlane_core::HyperlaneMessage;

use crate::{
    msg::{blacklist::AddressBlacklist, runtime_denylist::RuntimeDenylist},
    settings::matching_list::MatchingList,
};

/// The relayer's whitelist and blacklists, static and runtime.
/// Every path that admits a message checks it against these.
#[derive(Clone, Debug, Default)]
pub struct MessageFilters {
    pub whitelist: Arc<MatchingList>,
    pub blacklist: Arc<MatchingList>,
    pub address_blacklist: Arc<AddressBlacklist>,
    pub runtime_denylist: Arc<RuntimeDenylist>,
}

/// Why a message must not be relayed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Rejection {
    NotWhitelisted,
    Blacklisted,
    /// Hex-encoded blacklisted address the message involves.
    AddressBlacklisted(String),
    /// Matching runtime denylist rule on the message.
    RuntimeDenylisted(String),
    /// Matching runtime denylist rule on a cached origin transaction signer.
    OriginSignerDenylisted(String),
}

impl MessageFilters {
    /// Returns why the message must not be relayed, if it must not.
    pub async fn rejection(&self, message: &HyperlaneMessage) -> Option<Rejection> {
        if !self.whitelist.msg_matches(message, true) {
            return Some(Rejection::NotWhitelisted);
        }
        if self.blacklist.msg_matches(message, false) {
            return Some(Rejection::Blacklisted);
        }
        if let Some(address) = self.address_blacklist.find_blacklisted_address(message) {
            return Some(Rejection::AddressBlacklisted(hex::encode(address)));
        }
        if let Some(reason) = self.runtime_denylist.deny_reason_for_message(message) {
            return Some(Rejection::RuntimeDenylisted(reason));
        }
        // The queues drop the message on pop for the same reason.
        self.runtime_denylist
            .deny_reason_for_cached_signers(|| message.id())
            .await
            .map(Rejection::OriginSignerDenylisted)
    }
}
