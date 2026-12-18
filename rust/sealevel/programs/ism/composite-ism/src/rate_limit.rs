use hyperlane_core::U256;

/// Token bucket rate limiting, mirroring the algorithm in RateLimited.sol.
pub const DURATION_SECS: i64 = 86_400;

/// Computes the current filled level after time-based refill.
///
/// Mirrors `calculateCurrentLevel` in RateLimited.sol:
/// - If `elapsed >= 24h`: bucket fully resets to `max_capacity`
/// - Otherwise: refill proportionally to elapsed time at `max_capacity / DURATION_SECS` tokens/sec
///
/// `elapsed * max_capacity` can exceed `U256::MAX`, so the refill is computed as
/// `elapsed * (max_capacity / D) + elapsed * (max_capacity % D) / D`, which equals
/// `floor(elapsed * max_capacity / D)` without overflow because `elapsed < D`.
pub fn calculate_current_level(
    filled_level: U256,
    last_updated: i64,
    now: i64,
    max_capacity: U256,
) -> U256 {
    let elapsed = (now - last_updated).max(0);
    if elapsed >= DURATION_SECS {
        return max_capacity;
    }
    let elapsed = U256::from(elapsed);
    let duration = U256::from(DURATION_SECS);
    let refill =
        elapsed * (max_capacity / duration) + elapsed * (max_capacity % duration) / duration;
    filled_level.saturating_add(refill).min(max_capacity)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn level(filled_level: u64, last_updated: i64, now: i64, max_capacity: u64) -> U256 {
        calculate_current_level(
            U256::from(filled_level),
            last_updated,
            now,
            U256::from(max_capacity),
        )
    }

    #[test]
    fn test_full_reset_at_duration() {
        assert_eq!(level(0, 0, DURATION_SECS, 1_000), U256::from(1_000));
    }

    #[test]
    fn test_full_reset_past_duration() {
        assert_eq!(level(0, 0, DURATION_SECS + 1, 1_000), U256::from(1_000));
    }

    #[test]
    fn test_no_elapsed_no_refill() {
        assert_eq!(level(500, 100, 100, 1_000), U256::from(500));
    }

    #[test]
    fn test_partial_refill_half_day() {
        // Half a day elapsed: refill = 1000 * 43200 / 86400 = 500
        assert_eq!(level(0, 0, DURATION_SECS / 2, 1_000), U256::from(500));
    }

    #[test]
    fn test_caps_at_max_capacity() {
        // filled_level near max + refill would exceed max: should cap
        assert_eq!(level(900, 0, DURATION_SECS / 2, 1_000), U256::from(1_000));
    }

    #[test]
    fn test_max_capacity_below_duration_no_partial_refill() {
        // max_capacity = 1 < DURATION_SECS → refill_rate truncates to 0 per second
        // No partial refill, but full reset after 24h still works.
        assert_eq!(level(0, 0, 1, 1), U256::zero());
        assert_eq!(level(0, 0, DURATION_SECS, 1), U256::one());
    }

    #[test]
    fn test_refill_matches_exact_floor() {
        // floor(elapsed * max / D) for values where the naive product fits in U256.
        let token = U256::exp10(18);
        for (max, elapsed) in [
            (U256::from(1_000), 1i64),
            (U256::from(86_401), 43_199),
            (U256::from(1_000_000) * token, 12_345),
        ] {
            let expected = U256::from(elapsed) * max / U256::from(DURATION_SECS);
            assert_eq!(
                calculate_current_level(U256::zero(), 0, elapsed, max),
                expected
            );
        }
    }

    #[test]
    fn test_large_values_no_overflow() {
        // elapsed * U256::MAX overflows U256; the split refill must not.
        let max = U256::MAX;
        let result = calculate_current_level(U256::zero(), 0, DURATION_SECS / 2, max);
        assert_eq!(result, max / 2);
    }

    #[test]
    fn test_large_values_saturates_not_wraps() {
        // filled_level = max_capacity, partial refill: the sum would exceed U256::MAX.
        let max = U256::MAX;
        assert_eq!(calculate_current_level(max, 0, 1, max), max);
    }

    #[test]
    fn test_negative_elapsed_clamped_to_zero() {
        // Clock went backwards: elapsed clamped to 0, no change.
        assert_eq!(level(500, 200, 100, 1_000), U256::from(500));
    }
}
