use std::time::{Duration, Instant};
use verre_proto::OutputSpeed;

const MIN_TOKENS: u64 = 50;
const MIN_TIME: Duration = Duration::from_millis(500);

pub fn sample(
    tokens: u64,
    sent_at: Option<Instant>,
    first_output_at: Option<Instant>,
    ended_at: Instant,
) -> Option<OutputSpeed> {
    if tokens < MIN_TOKENS {
        return None;
    }
    let streamed = first_output_at
        .and_then(|start| ended_at.checked_duration_since(start))
        .filter(|elapsed| *elapsed >= MIN_TIME);
    let elapsed = streamed.or_else(|| ended_at.checked_duration_since(sent_at?))?;
    (elapsed >= MIN_TIME).then(|| OutputSpeed {
        tokens,
        ms: elapsed.as_millis() as u64,
        approximate: streamed.is_none(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_streamed_and_buffered_requests_with_kettu_thresholds() {
        let sent = Instant::now();
        let first = sent + Duration::from_secs(5);
        let end = first + Duration::from_secs(2);
        assert_eq!(
            sample(138, Some(sent), Some(first), end),
            Some(OutputSpeed {
                tokens: 138,
                ms: 2_000,
                approximate: false,
            })
        );
        assert_eq!(
            sample(138, Some(sent), Some(end), end),
            Some(OutputSpeed {
                tokens: 138,
                ms: 7_000,
                approximate: true,
            })
        );
        assert_eq!(sample(49, Some(sent), Some(first), end), None);
        assert_eq!(sample(138, Some(end), Some(end), end), None);
        assert_eq!(sample(138, None, None, end), None);
    }
}
