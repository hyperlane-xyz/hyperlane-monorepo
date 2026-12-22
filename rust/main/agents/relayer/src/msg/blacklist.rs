use aho_corasick::{AhoCorasick, BuildError};
use hyperlane_core::HyperlaneMessage;

#[derive(Clone, Default)]
pub struct AddressBlacklist {
    blacklist: Vec<Vec<u8>>,
    matcher: Option<AhoCorasick>,
}

impl std::fmt::Debug for AddressBlacklist {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AddressBlacklist")
            .field("blacklist", &self.blacklist)
            .finish()
    }
}

impl AddressBlacklist {
    pub fn new(blacklist: Vec<Vec<u8>>) -> Result<Self, BuildError> {
        if blacklist.is_empty() {
            return Ok(Self::default());
        }
        let matcher = AhoCorasick::new(&blacklist)?;
        Ok(Self {
            blacklist,
            matcher: Some(matcher),
        })
    }

    /// Return the first configured address found in any one field. Include
    /// overlapping matches so a shorter address cannot hide an earlier rule.
    pub fn find_blacklisted_address(&self, message: &HyperlaneMessage) -> Option<&[u8]> {
        let matcher = self.matcher.as_ref()?;
        let mut first = self.blacklist.len();
        for field in [
            message.sender.as_bytes(),
            message.recipient.as_bytes(),
            &message.body,
        ] {
            for hit in matcher.find_overlapping_iter(field) {
                first = first.min(hit.pattern().as_usize());
                if first == 0 {
                    return Some(&self.blacklist[0]);
                }
            }
        }
        self.blacklist.get(first).map(Vec::as_slice)
    }
}

#[cfg(test)]
mod test {
    use hyperlane_core::H256;

    use super::*;

    #[test]
    fn reports_first_rule_across_fields_and_overlapping_matches() {
        let rules = vec![b"abc".to_vec(), b"ab".to_vec(), vec![0; 20]];
        let list = AddressBlacklist::new(rules).unwrap();
        let mut message = HyperlaneMessage {
            body: b"zabc".to_vec(),
            ..Default::default()
        };
        assert_eq!(
            list.find_blacklisted_address(&message),
            Some(b"abc".as_slice())
        );
        message.body.pop();
        assert_eq!(
            list.find_blacklisted_address(&message),
            Some(b"ab".as_slice())
        );
    }

    #[test]
    fn matches_only_within_a_single_field() {
        let message = HyperlaneMessage {
            sender: H256::repeat_byte(1),
            recipient: H256::repeat_byte(2),
            body: vec![3; 20],
            ..Default::default()
        };
        for rules in [vec![], vec![vec![1, 2], vec![2, 3], vec![3; 21]]] {
            assert_eq!(
                AddressBlacklist::new(rules)
                    .unwrap()
                    .find_blacklisted_address(&message),
                None
            );
        }
    }

    #[test]
    fn matches_variable_length_addresses_anywhere_in_each_field() {
        let blocked = b"blocked";
        let list = AddressBlacklist::new(vec![blocked.to_vec()]).unwrap();
        let mut message = HyperlaneMessage::default();
        assert!(list.find_blacklisted_address(&message).is_none());

        message.sender.as_mut()[..7].copy_from_slice(blocked);
        assert_eq!(
            list.find_blacklisted_address(&message),
            Some(blocked.as_slice())
        );
        message.sender = H256::zero();
        message.recipient.as_mut()[20..27].copy_from_slice(blocked);
        assert_eq!(
            list.find_blacklisted_address(&message),
            Some(blocked.as_slice())
        );
        message.recipient = H256::zero();
        message.body = b"prefix-blocked".to_vec();
        assert_eq!(
            list.find_blacklisted_address(&message),
            Some(blocked.as_slice())
        );
    }
}
