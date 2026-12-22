//! The correct settings shape is defined in the TypeScript SDK metadata. While the exact shape
//! and validations it defines are not applied here, we should mirror them.
//! ANY CHANGES HERE NEED TO BE REFLECTED IN THE TYPESCRIPT SDK.

use std::{
    cell::LazyCell,
    fmt,
    fmt::{Debug, Display, Formatter},
    marker::PhantomData,
};

use derive_new::new;
use regex::Regex;
use serde::{
    de::{Error, SeqAccess, Visitor},
    Deserialize, Deserializer,
};

use crate::{
    config::StrOrInt, utils::hex_or_base58_or_bech32_to_h256, HyperlaneMessage, PendingOperation,
    H256,
};

/// Defines a set of patterns for determining if a message should or should not
/// be relayed. This is useful for determine if a message matches a given set or
/// rules.
///
/// Valid options for each of the tuple elements are
/// - wildcard "*"
/// - single value in decimal or hex (must start with `0x`) format
/// - list of values in decimal or hex format
#[derive(Debug, Default, Clone)]
pub struct MatchingList(pub Option<Vec<ListElement>>);

/// Filter enum for matching list elements
#[derive(Debug, Clone, PartialEq)]
pub enum Filter<T> {
    /// Matches any value
    Wildcard,
    /// Matches one of the enumerated values
    Enumerated(Vec<T>),
}

impl<T> Default for Filter<T> {
    fn default() -> Self {
        Self::Wildcard
    }
}

impl<T: PartialEq> Filter<T> {
    fn matches(&self, v: &T) -> bool {
        match self {
            Filter::Wildcard => true,
            Filter::Enumerated(list) => list.iter().any(|i| i == v),
        }
    }
}

impl<T: Debug> Display for Filter<T> {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match self {
            Self::Wildcard => write!(f, "*"),
            Self::Enumerated(l) if l.len() == 1 => write!(f, "{:?}", l[0]),
            Self::Enumerated(l) => {
                write!(f, "[")?;
                for i in l {
                    write!(f, "{i:?},")?;
                }
                write!(f, "]")
            }
        }
    }
}

struct MatchingListVisitor;
impl<'de> Visitor<'de> for MatchingListVisitor {
    type Value = MatchingList;

    fn expecting(&self, fmt: &mut Formatter) -> fmt::Result {
        write!(fmt, "an optional list of matching rules")
    }

    fn visit_none<E>(self) -> Result<Self::Value, E>
    where
        E: Error,
    {
        Ok(MatchingList(None))
    }

    fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        let list: Vec<ListElement> = deserializer.deserialize_seq(MatchingListArrayVisitor)?;
        Ok(if list.is_empty() {
            // this allows for empty matching lists to be treated as if no matching list was set
            MatchingList(None)
        } else {
            MatchingList(Some(list))
        })
    }
}

struct MatchingListArrayVisitor;
impl<'de> Visitor<'de> for MatchingListArrayVisitor {
    type Value = Vec<ListElement>;

    fn expecting(&self, fmt: &mut Formatter) -> fmt::Result {
        write!(fmt, "a list of matching rules")
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let mut rules = seq.size_hint().map(Vec::with_capacity).unwrap_or_default();
        while let Some(rule) = seq.next_element::<ListElement>()? {
            rules.push(rule);
        }
        Ok(rules)
    }
}

struct FilterVisitor<T>(PhantomData<T>);
impl<'de> Visitor<'de> for FilterVisitor<u32> {
    type Value = Filter<u32>;

    fn expecting(&self, fmt: &mut Formatter) -> fmt::Result {
        write!(fmt, "Expecting either a wildcard \"*\", decimal/hex value string, or list of decimal/hex value strings")
    }

    fn visit_u32<E>(self, v: u32) -> Result<Self::Value, E>
    where
        E: Error,
    {
        Ok(Self::Value::Enumerated(vec![v]))
    }

    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E>
    where
        E: Error,
    {
        if v <= u32::MAX as u64 {
            Ok(Self::Value::Enumerated(vec![v as u32]))
        } else {
            Err(E::custom("Domain Id must fit within a u32 value"))
        }
    }

    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E>
    where
        E: Error,
    {
        Ok(if v == "*" {
            Self::Value::Wildcard
        } else {
            Self::Value::Enumerated(vec![v.parse::<u32>().map_err(to_serde_err)?])
        })
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let mut values = Vec::new();
        while let Some(i) = seq.next_element::<StrOrInt>()? {
            values.push(i.try_into().map_err(to_serde_err)?);
        }
        Ok(Self::Value::Enumerated(values))
    }
}

impl<'de> Visitor<'de> for FilterVisitor<H256> {
    type Value = Filter<H256>;

    fn expecting(&self, fmt: &mut Formatter) -> fmt::Result {
        write!(
            fmt,
            "Expecting either a wildcard \"*\", hex/base58 address string, or list of hex/base58 address strings"
        )
    }

    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E>
    where
        E: Error,
    {
        Ok(if v == "*" {
            Self::Value::Wildcard
        } else {
            Self::Value::Enumerated(vec![parse_addr(v)?])
        })
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let mut values = Vec::new();
        while let Some(i) = seq.next_element::<String>()? {
            values.push(parse_addr(&i)?)
        }
        Ok(Self::Value::Enumerated(values))
    }
}

impl Visitor<'_> for FilterVisitor<RegexWrapper> {
    type Value = RegexWrapper;

    fn expecting(&self, fmt: &mut Formatter) -> fmt::Result {
        write!(fmt, "Expecting a valid regex pattern string")
    }

    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E>
    where
        E: Error,
    {
        Regex::new(v)
            .map(RegexWrapper)
            .map_err(|err| E::custom(err.to_string()))
    }
}

impl<'de> Deserialize<'de> for MatchingList {
    fn deserialize<D>(d: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        d.deserialize_option(MatchingListVisitor)
    }
}

impl<'de> Deserialize<'de> for Filter<u32> {
    fn deserialize<D>(d: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        d.deserialize_any(FilterVisitor::<u32>(Default::default()))
    }
}

impl<'de> Deserialize<'de> for Filter<H256> {
    fn deserialize<D>(d: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        d.deserialize_any(FilterVisitor::<H256>(Default::default()))
    }
}

/// Wrapper around Regex so we can impl traits for it
#[derive(Clone, Debug)]
pub struct RegexWrapper(pub Regex);

impl<'de> Deserialize<'de> for RegexWrapper {
    fn deserialize<D>(d: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        d.deserialize_any(FilterVisitor::<RegexWrapper>(Default::default()))
    }
}

impl PartialEq for RegexWrapper {
    fn eq(&self, other: &Self) -> bool {
        self.0.as_str() == other.0.as_str()
    }
}

/// A single element in a matching list
#[derive(Debug, Deserialize, Clone, PartialEq, new)]
#[serde(tag = "type", deny_unknown_fields)]
pub struct ListElement {
    #[serde(default, rename = "messageid", alias = "messageId")]
    message_id: Filter<H256>,
    #[serde(default, rename = "origindomain", alias = "originDomain")]
    origin_domain: Filter<u32>,
    #[serde(default, rename = "senderaddress", alias = "senderAddress")]
    sender_address: Filter<H256>,
    #[serde(default, rename = "destinationdomain", alias = "destinationDomain")]
    destination_domain: Filter<u32>,
    #[serde(default, rename = "recipientaddress", alias = "recipientAddress")]
    recipient_address: Filter<H256>,
    #[serde(default, rename = "bodyregex", alias = "bodyRegex")]
    body_regex: Option<RegexWrapper>,
}

impl ListElement {
    /// Whether any field other than `bodyregex` is set to specific values.
    /// Missing fields are wildcards, so an element without one can match far
    /// more than intended (e.g. a `bodyregex` of `.*` matches every message).
    pub fn constrains_exact_field(&self) -> bool {
        [
            matches!(self.message_id, Filter::Enumerated(_)),
            matches!(self.origin_domain, Filter::Enumerated(_)),
            matches!(self.sender_address, Filter::Enumerated(_)),
            matches!(self.destination_domain, Filter::Enumerated(_)),
            matches!(self.recipient_address, Filter::Enumerated(_)),
        ]
        .contains(&true)
    }

    /// Whether any field is an empty list. Every field must match, so such
    /// an element matches nothing.
    pub fn has_empty_filter(&self) -> bool {
        fn empty<T>(filter: &Filter<T>) -> bool {
            matches!(filter, Filter::Enumerated(values) if values.is_empty())
        }
        empty(&self.message_id)
            || empty(&self.origin_domain)
            || empty(&self.sender_address)
            || empty(&self.destination_domain)
            || empty(&self.recipient_address)
    }

    /// Match rules against one message, computing its ID and hex body at most once.
    pub fn message_matcher(message: &HyperlaneMessage) -> impl Fn(&Self) -> bool + '_ {
        Self::matcher(
            message.origin,
            &message.sender,
            message.destination,
            &message.recipient,
            &message.body,
            || message.id(),
        )
    }

    /// Match rules against one operation, using its own ID and destination domain.
    pub fn operation_matcher(op: &dyn PendingOperation) -> impl Fn(&Self) -> bool + '_ {
        Self::matcher(
            op.origin_domain_id(),
            op.sender_address(),
            op.destination_domain().id(),
            op.recipient_address(),
            op.body(),
            || op.id(),
        )
    }

    fn matcher<'a>(
        src_domain: u32,
        src_addr: &'a H256,
        dst_domain: u32,
        dst_addr: &'a H256,
        body: &'a [u8],
        message_id: impl FnOnce() -> H256 + 'a,
    ) -> impl Fn(&Self) -> bool + 'a {
        let message_id = LazyCell::new(message_id);
        let body = LazyCell::new(move || hex::encode(body));
        move |rule| {
            rule.matches_route(src_domain, src_addr, dst_domain, dst_addr)
                && match &rule.message_id {
                    Filter::Wildcard => true,
                    Filter::Enumerated(ids) => !ids.is_empty() && ids.contains(&message_id),
                }
                && rule
                    .body_regex
                    .as_ref()
                    .is_none_or(|regex| regex.0.is_match(&body))
        }
    }

    fn matches_route(
        &self,
        src_domain: u32,
        src_addr: &H256,
        dst_domain: u32,
        dst_addr: &H256,
    ) -> bool {
        self.origin_domain.matches(&src_domain)
            && self.sender_address.matches(src_addr)
            && self.destination_domain.matches(&dst_domain)
            && self.recipient_address.matches(dst_addr)
    }
}

impl Display for ListElement {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{{messageId: {}, originDomain: {}, senderAddress: {}, destinationDomain: {}, recipientAddress: {}}}",
            self.message_id,
            self.origin_domain,
            self.sender_address,
            self.destination_domain,
            self.recipient_address
        )
    }
}

/// Info extracted from a message or operation for matching
#[derive(Clone, Debug)]
pub struct MatchInfo<'a> {
    /// Source message ID
    pub src_msg_id: H256,
    /// Source domain
    pub src_domain: u32,
    /// Source address
    pub src_addr: &'a H256,
    /// Destination domain
    pub dst_domain: u32,
    /// Destination address
    pub dst_addr: &'a H256,
    /// Hex-encoded message body
    pub body: String,
}

impl<'a> From<&'a HyperlaneMessage> for MatchInfo<'a> {
    fn from(msg: &'a HyperlaneMessage) -> Self {
        Self {
            src_msg_id: msg.id(),
            src_domain: msg.origin,
            src_addr: &msg.sender,
            dst_domain: msg.destination,
            dst_addr: &msg.recipient,
            body: hex::encode(&msg.body),
        }
    }
}

impl MatchingList {
    /// Create a matching list that matches a specific message ID
    pub fn with_message_id(message_id: H256) -> Self {
        Self(Some(vec![ListElement {
            message_id: Filter::Enumerated(vec![message_id]),
            origin_domain: Default::default(),
            sender_address: Default::default(),
            destination_domain: Default::default(),
            recipient_address: Default::default(),
            body_regex: Default::default(),
        }]))
    }

    /// Create a matching list that matches a specific destination domain
    pub fn with_destination_domain(destination_domain: u32) -> Self {
        Self(Some(vec![ListElement {
            message_id: Default::default(),
            origin_domain: Default::default(),
            sender_address: Default::default(),
            destination_domain: Filter::Enumerated(vec![destination_domain]),
            recipient_address: Default::default(),
            body_regex: Default::default(),
        }]))
    }

    /// Check if a message matches any of the rules.
    /// - `default`: What to return if the matching list is empty.
    pub fn msg_matches(&self, msg: &HyperlaneMessage, default: bool) -> bool {
        let Some(rules) = &self.0 else {
            return default;
        };
        rules.iter().any(ListElement::message_matcher(msg))
    }

    /// Check if a match info matches any of the rules.
    /// - `default`: What to return if the matching list is empty.
    pub fn matches(&self, info: MatchInfo, default: bool) -> bool {
        if let Some(rules) = &self.0 {
            matches_any_rule(rules.iter(), info)
        } else {
            default
        }
    }
}

fn matches_any_rule<'a>(mut rules: impl Iterator<Item = &'a ListElement>, info: MatchInfo) -> bool {
    rules.any(|rule| {
        rule.message_id.matches(&info.src_msg_id)
            && rule.matches_route(
                info.src_domain,
                info.src_addr,
                info.dst_domain,
                info.dst_addr,
            )
            && rule
                .body_regex
                .as_ref()
                .map(|regex| regex.0.is_match(&info.body))
                .unwrap_or(true)
    })
}

impl Display for MatchingList {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        if let Some(wl) = &self.0 {
            write!(f, "[")?;
            for i in wl {
                write!(f, "{i},")?;
            }
            write!(f, "]")
        } else {
            write!(f, "null")
        }
    }
}

fn to_serde_err<IE: ToString, OE: Error>(e: IE) -> OE {
    OE::custom(e.to_string())
}

fn parse_addr<E: Error>(addr_str: &str) -> Result<H256, E> {
    hex_or_base58_or_bech32_to_h256(addr_str).map_err(to_serde_err)
}

#[cfg(test)]
mod test {
    use crate::{H160, H256};

    use super::{Filter::*, MatchInfo, MatchingList};

    #[test]
    fn message_matching_preserves_eager_results() {
        let messages: Vec<_> = [vec![], vec![0, 0xab, 0xff], vec![0x42; 4096]]
            .into_iter()
            .flat_map(|body| {
                [0, 1]
                    .into_iter()
                    .map(move |origin| crate::HyperlaneMessage {
                        origin,
                        destination: 2,
                        sender: H256::repeat_byte(3),
                        recipient: H256::repeat_byte(4),
                        body: body.clone(),
                        ..Default::default()
                    })
            })
            .collect();
        let mut lists = vec![MatchingList(None), MatchingList(Some(vec![]))];
        for config in [
            r"[{}]",
            r#"[{"origindomain":1,"destinationdomain":2}]"#,
            r#"[{"bodyregex":"^00abff$"}]"#,
            r#"[{"bodyregex":"^$"}]"#,
            r#"[{"bodyregex":"^0x00abff$"}]"#,
            r#"[{"bodyregex":"^no$"},{"bodyregex":"^00abff$"}]"#,
            r#"[{"origindomain":99,"bodyregex":".*"}, {"destinationdomain":2}]"#,
            r#"[{}, {"bodyregex":".*"}]"#,
            r#"[{"messageid":[]}]"#,
        ] {
            lists.push(serde_json::from_str(config).unwrap());
        }
        for field in ["senderaddress", "recipientaddress"] {
            for address in [H256::repeat_byte(3), H256::repeat_byte(4)] {
                lists.push(
                    serde_json::from_value(serde_json::json!([
                        {field: format!("{address:?}")}
                    ]))
                    .unwrap(),
                );
            }
        }
        lists.push(MatchingList::with_message_id(messages[0].id()));
        lists.push(MatchingList::with_message_id(messages[3].id()));
        lists.push(serde_json::from_str(&format!(
            r#"[{{"messageid":"{:?}","bodyregex":"^no$"}},{{"messageid":"{:?}","bodyregex":"^00abff$"}}]"#,
            messages[3].id(), messages[3].id(),
        )).unwrap());
        for list in lists {
            for message in &messages {
                for default in [false, true] {
                    assert_eq!(
                        list.msg_matches(message, default),
                        list.matches(message.into(), default),
                        "list {list:?}, message {message:?}, default {default}",
                    );
                }
            }
        }
    }

    #[test]
    fn basic_config() {
        let list: MatchingList = serde_json::from_str(r#"[{"messageid": "*", "origindomain": "*", "senderaddress": "*", "destinationdomain": "*", "recipientaddress": "*"}, {}]"#).unwrap();
        assert!(list.0.is_some());
        assert_eq!(list.0.as_ref().unwrap().len(), 2);
        let elem = &list.0.as_ref().unwrap()[0];
        assert_eq!(elem.destination_domain, Wildcard);
        assert_eq!(elem.message_id, Wildcard);
        assert_eq!(elem.recipient_address, Wildcard);
        assert_eq!(elem.origin_domain, Wildcard);
        assert_eq!(elem.sender_address, Wildcard);

        let elem = &list.0.as_ref().unwrap()[1];
        assert_eq!(elem.destination_domain, Wildcard);
        assert_eq!(elem.message_id, Wildcard);
        assert_eq!(elem.recipient_address, Wildcard);
        assert_eq!(elem.origin_domain, Wildcard);
        assert_eq!(elem.sender_address, Wildcard);

        assert!(list.matches(
            MatchInfo {
                src_msg_id: H256::random(),
                src_domain: 0,
                src_addr: &H256::default(),
                dst_domain: 0,
                dst_addr: &H256::default(),
                body: "".into(),
            },
            false
        ));

        assert!(list.matches(
            MatchInfo {
                src_msg_id: H256::random(),
                src_domain: 34,
                src_addr: &"0x9d4454B023096f34B160D6B654540c56A1F81688"
                    .parse::<H160>()
                    .unwrap()
                    .into(),
                dst_domain: 5456,
                dst_addr: &H256::default(),
                body: "".into(),
            },
            false
        ))
    }

    #[test]
    fn config_with_address() {
        let list: MatchingList = serde_json::from_str(r#"[{"senderaddress": "0x9d4454B023096f34B160D6B654540c56A1F81688", "recipientaddress": "0x9d4454B023096f34B160D6B654540c56A1F81688"}]"#).unwrap();
        assert!(list.0.is_some());
        assert_eq!(list.0.as_ref().unwrap().len(), 1);
        let elem = &list.0.as_ref().unwrap()[0];
        assert_eq!(elem.destination_domain, Wildcard);
        assert_eq!(elem.message_id, Wildcard);
        assert_eq!(
            elem.recipient_address,
            Enumerated(vec!["0x9d4454B023096f34B160D6B654540c56A1F81688"
                .parse::<H160>()
                .unwrap()
                .into()])
        );
        assert_eq!(elem.origin_domain, Wildcard);
        assert_eq!(
            elem.sender_address,
            Enumerated(vec!["0x9d4454B023096f34B160D6B654540c56A1F81688"
                .parse::<H160>()
                .unwrap()
                .into()])
        );

        assert!(list.matches(
            MatchInfo {
                src_msg_id: H256::default(),
                src_domain: 34,
                src_addr: &"0x9d4454B023096f34B160D6B654540c56A1F81688"
                    .parse::<H160>()
                    .unwrap()
                    .into(),
                dst_domain: 5456,
                dst_addr: &"9d4454B023096f34B160D6B654540c56A1F81688"
                    .parse::<H160>()
                    .unwrap()
                    .into(),
                body: "".into(),
            },
            false
        ));

        assert!(!list.matches(
            MatchInfo {
                src_msg_id: H256::default(),
                src_domain: 34,
                src_addr: &"0x9d4454B023096f34B160D6B654540c56A1F81688"
                    .parse::<H160>()
                    .unwrap()
                    .into(),
                dst_domain: 5456,
                dst_addr: &H256::default(),
                body: "".into(),
            },
            false
        ));
    }

    #[test]
    fn config_with_multiple_domains() {
        let whitelist: MatchingList =
            serde_json::from_str(r#"[{"destinationdomain": ["9913372", "9913373"]}]"#).unwrap();
        assert!(whitelist.0.is_some());
        assert_eq!(whitelist.0.as_ref().unwrap().len(), 1);
        let elem = &whitelist.0.as_ref().unwrap()[0];
        assert_eq!(elem.destination_domain, Enumerated(vec![9913372, 9913373]));
        assert_eq!(elem.message_id, Wildcard);
        assert_eq!(elem.recipient_address, Wildcard);
        assert_eq!(elem.origin_domain, Wildcard);
        assert_eq!(elem.sender_address, Wildcard);
    }

    #[test]
    fn config_with_empty_list_is_none() {
        let whitelist: MatchingList = serde_json::from_str(r#"[]"#).unwrap();
        assert!(whitelist.0.is_none());
    }

    #[test]
    fn matches_empty_list() {
        let info = MatchInfo {
            src_msg_id: H256::default(),
            src_domain: 0,
            src_addr: &H256::default(),
            dst_domain: 0,
            dst_addr: &H256::default(),
            body: "".into(),
        };
        // whitelist use
        assert!(MatchingList(None).matches(info.clone(), true));
        // blacklist use
        assert!(!MatchingList(None).matches(info, false));
    }

    #[test]
    fn rejects_unknown_fields() {
        // A typo must not silently become a wildcard.
        for config in [
            r#"[{"messageID": "0x01"}]"#,
            r#"[{"destinationdomain": 1, "recipient": "0x01"}]"#,
        ] {
            assert!(
                serde_json::from_str::<MatchingList>(config).is_err(),
                "{config}"
            );
        }
        serde_json::from_str::<MatchingList>(r#"[{"destinationdomain": 1}]"#).unwrap();
        serde_json::from_str::<MatchingList>(r#"[{}]"#).unwrap();
    }

    #[test]
    fn accepts_camel_case_keys() {
        // The relayer's HTTP endpoints take raw JSON; camelCase matches the TS SDK.
        let camel: MatchingList = serde_json::from_str(
            r#"[{"messageId": "*", "originDomain": 1, "senderAddress": "*", "destinationDomain": 2, "recipientAddress": "*", "bodyRegex": "ab"}]"#,
        )
        .unwrap();
        let lower: MatchingList = serde_json::from_str(
            r#"[{"messageid": "*", "origindomain": 1, "senderaddress": "*", "destinationdomain": 2, "recipientaddress": "*", "bodyregex": "ab"}]"#,
        )
        .unwrap();
        assert_eq!(camel.0, lower.0);
    }

    #[test]
    fn supports_base58() {
        serde_json::from_str::<MatchingList>(
            r#"[{"messageid": "*", "origindomain":1399811151,"senderaddress":"DdTMkk9nuqH5LnD56HLkPiKMV3yB3BNEYSQfgmJHa5i7","destinationdomain":11155111,"recipientaddress":"0x6AD4DEBA8A147d000C09de6465267a9047d1c217"}]"#,
        ).unwrap();
    }

    #[test]
    fn test_matching_list_regex() {
        let list: MatchingList = serde_json::from_str(r#"[{"bodyregex": "0x([0-9]*)$"}]"#).unwrap();
        assert!(list.matches(
            MatchInfo {
                src_msg_id: H256::default(),
                src_domain: 34,
                src_addr: &"0x9d4454B023096f34B160D6B654540c56A1F81688"
                    .parse::<H160>()
                    .unwrap()
                    .into(),
                dst_domain: 5456,
                dst_addr: &"9d4454B023096f34B160D6B654540c56A1F81688"
                    .parse::<H160>()
                    .unwrap()
                    .into(),
                body: "0x123456789".into(),
            },
            false
        ));

        assert!(!list.matches(
            MatchInfo {
                src_msg_id: H256::default(),
                src_domain: 34,
                src_addr: &"0x9d4454B023096f34B160D6B654540c56A1F81688"
                    .parse::<H160>()
                    .unwrap()
                    .into(),
                dst_domain: 5456,
                dst_addr: &H256::default(),
                body: "0xdefg".into(),
            },
            false
        ));
    }

    #[test]
    fn test_ica_body_matching_list_regex() {
        // ICA owner-based matching pattern from app-contexts/mainnet_config.json (superswap_ica_v2)
        // Pattern matches: COMMITMENT type + specific owner (Velodrome Universal Router) + any ISM + arbitrary suffix
        // Owner: 0x01D40099fCD87C018969B0e8D4aB1633Fb34763C
        let ica_commitment_owner_pattern =
            r#"^01000000000000000000000001d40099fcd87c018969b0e8d4ab1633fb34763c.{64}"#;
        let commitment_list: MatchingList = serde_json::from_str(&format!(
            r#"[{{"bodyregex": "{}"}}]"#,
            ica_commitment_owner_pattern
        ))
        .unwrap();

        // Test 1: COMMITMENT message with matching owner should match
        // Format: type(01) + owner + ism + salt + commitment
        let commitment_message_body = "01000000000000000000000001d40099fcd87c018969b0e8d4ab1633fb34763c000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000000000000000000000000000000000000000000000000000000001abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890";

        assert!(
            commitment_list.matches(
                MatchInfo {
                    src_msg_id: H256::default(),
                    src_domain: 8453, // Base
                    src_addr: &H256::default(),
                    dst_domain: 10, // Optimism
                    dst_addr: &H256::default(),
                    body: commitment_message_body.into(),
                },
                false
            ),
            "COMMITMENT message with matching owner should match"
        );

        // Test 2: CALLS message should NOT match (wrong type)
        let calls_message_body = "00000000000000000000000001d40099fcd87c018969b0e8d4ab1633fb34763c000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000000000000000000000000000000000000000000000000000000001deadbeef";

        assert!(
            !commitment_list.matches(
                MatchInfo {
                    src_msg_id: H256::default(),
                    src_domain: 8453,
                    src_addr: &H256::default(),
                    dst_domain: 10,
                    dst_addr: &H256::default(),
                    body: calls_message_body.into(),
                },
                false
            ),
            "CALLS message should NOT match COMMITMENT pattern"
        );

        // Test 3: REVEAL message should NOT match (different layout, no owner field)
        // Real REVEAL message from https://gist.github.com/yorhodes/e4b19fa63c6195cb725efbc3011e3abb
        // Format: type(02) + ism + commitment
        let reveal_message_body = "020000000000000000000000000000000000000000000000000000000000000000002cd4f1bbd58a9c7fc481e3b8d319cea8795011b9dde770fa122c2e585fa01f69";

        assert!(
            !commitment_list.matches(
                MatchInfo {
                    src_msg_id: H256::default(),
                    src_domain: 10, // Optimism
                    src_addr: &H256::default(),
                    dst_domain: 1135, // Lisk
                    dst_addr: &H256::default(),
                    body: reveal_message_body.into(),
                },
                false
            ),
            "REVEAL message should NOT match COMMITMENT+owner pattern"
        );

        // Test 4: COMMITMENT message with different owner should NOT match
        let different_owner_commitment = "01000000000000000000000002d40099fcd87c018969b0e8d4ab1633fb34763c000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000000000000000000000000000000000000000000000000000000001abcdef";

        assert!(
            !commitment_list.matches(
                MatchInfo {
                    src_msg_id: H256::default(),
                    src_domain: 8453,
                    src_addr: &H256::default(),
                    dst_domain: 10,
                    dst_addr: &H256::default(),
                    body: different_owner_commitment.into(),
                },
                false
            ),
            "COMMITMENT message with different owner should NOT match"
        );

        // Test 5: Pattern should match arbitrary suffixes (no end anchor)
        let commitment_with_extra_data = "01000000000000000000000001d40099fcd87c018969b0e8d4ab1633fb34763c000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000000000000000000000000000000000000000000000000000000001abcdefcafebabe1234567890extradatahere";

        assert!(
            commitment_list.matches(
                MatchInfo {
                    src_msg_id: H256::default(),
                    src_domain: 8453,
                    src_addr: &H256::default(),
                    dst_domain: 42220, // Celo
                    dst_addr: &H256::default(),
                    body: commitment_with_extra_data.into(),
                },
                false
            ),
            "Pattern should match messages with arbitrary suffixes"
        );

        // Test 6: REVEAL type matching (no owner filtering)
        let reveal_pattern = r#"^02.{64}"#;
        let reveal_list: MatchingList =
            serde_json::from_str(&format!(r#"[{{"bodyregex": "{}"}}]"#, reveal_pattern)).unwrap();

        assert!(
            reveal_list.matches(
                MatchInfo {
                    src_msg_id: H256::default(),
                    src_domain: 10,
                    src_addr: &H256::default(),
                    dst_domain: 1135,
                    dst_addr: &H256::default(),
                    body: reveal_message_body.into(),
                },
                false
            ),
            "REVEAL message should match type-based pattern"
        );

        // Test 7: REVEAL pattern should NOT match CALLS or COMMITMENT
        assert!(
            !reveal_list.matches(
                MatchInfo {
                    src_msg_id: H256::default(),
                    src_domain: 8453,
                    src_addr: &H256::default(),
                    dst_domain: 10,
                    dst_addr: &H256::default(),
                    body: calls_message_body.into(),
                },
                false
            ),
            "CALLS message should NOT match REVEAL pattern"
        );

        assert!(
            !reveal_list.matches(
                MatchInfo {
                    src_msg_id: H256::default(),
                    src_domain: 8453,
                    src_addr: &H256::default(),
                    dst_domain: 10,
                    dst_addr: &H256::default(),
                    body: commitment_message_body.into(),
                },
                false
            ),
            "COMMITMENT message should NOT match REVEAL pattern"
        );
    }
}
