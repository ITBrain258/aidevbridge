//! Terminal output of a PTY channel, also the output before the handle is
//! handed over, under SSH flow control: the channel announces `WINDOW` and
//! gets the bytes credited back only when its reader takes them; if nobody
//! reads, the other side stalls. Every channel has its own queue.
//!
//! If the receiver goes away, the queue drops what is still waiting without
//! crediting it to the window. If the other side is already at the window
//! limit by then, no packet comes any more, and the owner learns of the loss
//! only through `request_close`. So whoever drops the receiver must always
//! close the channel; all production paths do.
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

/// The receive window of every terminal channel (the manual window of the
/// local russh patch, `vendor/russh/AGENTBRIDGE-PATCH.md`). Upper bound: eight
/// terminals of one connection times the window stay below the data russh
/// tolerates in flight during a key exchange it started itself (at least
/// `2 * client::Config::window_size` = 4 MiB, since 0.67 more if the windows
/// of all channels add up to more; beyond it `Error::Pending`
/// ends the whole connection). Lower bound: the frontend acknowledged a
/// flooded tile at about 0.8 MB/s (derived from the raw data of the load
/// measurement: 912393 bytes acknowledged in about 1.1 s,
/// `docs/messungen/fixtures/acht-kacheln/vor-flusskontrolle/page.jsonl`);
/// 384 KiB carry that up to a round trip of about 480 ms. Smaller is better
/// for the wait after Ctrl+C: at most one window is still queued here.
pub(super) const WINDOW: u32 = 384 * 1024;
/// The largest payload of a packet: the `maximum_packet_size` this client
/// announces (russh's default).
pub(super) const MAX_PACKET: usize = 32 * 1024;
/// Room per channel: the whole window and one packet. A peer that keeps to
/// its window never fills it. russh drops what a peer sends beyond the
/// window; should more arrive here all the same, the channel ends with
/// `OutputLimit`.
pub(super) const OUTPUT_LIMIT: usize = WINDOW as usize + MAX_PACKET;
/// Small packets grow into the last waiting chunk until it is this big, and
/// what russh joined into a larger message (since 0.67 it does so with data
/// that waits for the owner) is split again; so no event to the frontend gets
/// bigger than one packet.
const CHUNK: usize = MAX_PACKET;
/// Two neighbouring chunks together hold more than `CHUNK` bytes, so
/// `OUTPUT_LIMIT` bytes always fit into this many chunks.
pub(super) const FORWARD_CAPACITY: usize = 2 * OUTPUT_LIMIT / CHUNK + 1;

struct Queue {
    chunks: VecDeque<Vec<u8>>,
    bytes: usize,
    sender: bool,
    receiver: bool,
}

struct Shared {
    queue: Mutex<Queue>,
    ready: Notify,
    /// Returns consumed bytes to the channel window; never blocks.
    credit: Box<dyn Fn(usize) + Send + Sync>,
}

/// Output byte for byte. Bytes go back to the channel window when they are
/// actually taken, not when they arrive.
pub struct PtyOutputReceiver(Arc<Shared>);

impl PtyOutputReceiver {
    pub async fn recv(&mut self) -> Option<Vec<u8>> {
        loop {
            {
                let mut queue = self.0.queue.lock().unwrap();
                if let Some(chunk) = queue.chunks.pop_front() {
                    queue.bytes -= chunk.len();
                    drop(queue);
                    (self.0.credit)(chunk.len());
                    return Some(chunk);
                }
                if !queue.sender {
                    return None;
                }
            }
            self.0.ready.notified().await;
        }
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.0.queue.lock().unwrap().chunks.len()
    }

    #[cfg(test)]
    pub(crate) fn queued_bytes(&self) -> usize {
        self.0.queue.lock().unwrap().bytes
    }

    pub(super) fn empty() -> Self {
        let (output, receiver) = channel(|_| {});
        drop(output);
        receiver
    }
}

impl Drop for PtyOutputReceiver {
    fn drop(&mut self) {
        let mut queue = self.0.queue.lock().unwrap();
        queue.receiver = false;
        queue.chunks.clear();
        queue.bytes = 0;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PushError {
    Limit,
    Closed,
}

pub(super) struct Output(Arc<Shared>);

pub(super) fn channel(
    credit: impl Fn(usize) + Send + Sync + 'static,
) -> (Output, PtyOutputReceiver) {
    let shared = Arc::new(Shared {
        queue: Mutex::new(Queue {
            chunks: VecDeque::new(),
            bytes: 0,
            sender: true,
            receiver: true,
        }),
        ready: Notify::new(),
        credit: Box::new(credit),
    });
    (Output(shared.clone()), PtyOutputReceiver(shared))
}

impl Output {
    /// Never waits. Under flow control the queue is full only when the peer
    /// has broken its window; then `Limit`.
    pub(super) fn push(&self, data: &[u8]) -> Result<(), PushError> {
        let mut queue = self.0.queue.lock().unwrap();
        if !queue.receiver {
            return Err(PushError::Closed);
        }
        if data.is_empty() {
            return Ok(());
        }
        if queue.bytes + data.len() > OUTPUT_LIMIT {
            return Err(PushError::Limit);
        }
        for piece in data.chunks(CHUNK) {
            match queue.chunks.back_mut() {
                Some(last) if last.len() + piece.len() <= CHUNK => last.extend_from_slice(piece),
                _ => {
                    if queue.chunks.len() >= FORWARD_CAPACITY {
                        return Err(PushError::Limit);
                    }
                    queue.chunks.push_back(piece.to_vec());
                }
            }
            queue.bytes += piece.len();
        }
        drop(queue);
        self.0.ready.notify_one();
        Ok(())
    }

    /// Bytes the owner consumes itself without queueing them (the W line of
    /// the attach wrapper) go back to the channel window at once.
    pub(super) fn consumed(&self, bytes: usize) {
        (self.0.credit)(bytes);
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        self.0.queue.lock().unwrap().sender = false;
        self.0.ready.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn recorded() -> (Output, PtyOutputReceiver, Arc<AtomicUsize>) {
        let credited = Arc::new(AtomicUsize::new(0));
        let sink = credited.clone();
        let (output, receiver) = channel(move |bytes| {
            sink.fetch_add(bytes, Ordering::SeqCst);
        });
        (output, receiver, credited)
    }

    #[tokio::test]
    async fn tiny_packets_join_one_chunk_and_return_credit_only_on_extraction() {
        let (output, mut receiver, credited) = recorded();
        for _ in 0..10000 {
            output.push(&[]).unwrap();
        }
        assert_eq!(receiver.len(), 0);
        for byte in 0..64u8 {
            output.push(&[byte]).unwrap();
        }
        assert_eq!(receiver.len(), 1, "64 tiny packets take one slot");
        assert_eq!(
            credited.load(Ordering::SeqCst),
            0,
            "arrival credits nothing"
        );
        assert_eq!(receiver.recv().await, Some((0..64u8).collect::<Vec<_>>()));
        assert_eq!(credited.load(Ordering::SeqCst), 64);
        output.push(&[99]).unwrap();
        drop(output);
        assert_eq!(receiver.recv().await, Some(vec![99]));
        assert_eq!(receiver.recv().await, None);
        assert_eq!(credited.load(Ordering::SeqCst), 65);
    }

    #[tokio::test]
    async fn chunks_stay_within_one_packet_and_keep_byte_order() {
        let (output, mut receiver, _) = recorded();
        let mut sent = Vec::new();
        // The last two are messages that russh joined from several packets.
        for (index, len) in [
            7_000,
            20_000,
            9_000,
            MAX_PACKET,
            1,
            31_000,
            3,
            MAX_PACKET + 1,
            3 * MAX_PACKET - 5,
        ]
        .iter()
        .enumerate()
        {
            let packet = vec![index as u8; *len];
            output.push(&packet).unwrap();
            sent.extend_from_slice(&packet);
        }
        drop(output);
        let mut seen = Vec::new();
        while let Some(chunk) = receiver.recv().await {
            assert!(
                chunk.len() <= MAX_PACKET,
                "{} bytes in one chunk",
                chunk.len()
            );
            seen.extend_from_slice(&chunk);
        }
        assert_eq!(seen, sent);
    }

    #[tokio::test]
    async fn byte_limit_allows_a_window_and_one_packet_and_recovers_on_extraction() {
        let (output, mut receiver, credited) = recorded();
        assert_eq!(
            output.push(&vec![0; OUTPUT_LIMIT + 1]),
            Err(PushError::Limit)
        );
        output.push(&vec![0xff; OUTPUT_LIMIT]).unwrap();
        for _ in 0..FORWARD_CAPACITY * 2 {
            assert_eq!(output.push(&[1]), Err(PushError::Limit));
        }
        assert_eq!(receiver.queued_bytes(), OUTPUT_LIMIT);
        let mut seen = Vec::new();
        while seen.len() < OUTPUT_LIMIT {
            seen.extend_from_slice(&receiver.recv().await.unwrap());
        }
        assert_eq!(seen, vec![0xff; OUTPUT_LIMIT]);
        assert_eq!(credited.load(Ordering::SeqCst), OUTPUT_LIMIT);
        assert_eq!(receiver.queued_bytes(), 0);
        output.push(&[1]).unwrap();
    }

    /// The slots suffice for every packet sequence that keeps to the byte
    /// budget: `Limit` comes only when the next packet would make more than
    /// `OUTPUT_LIMIT` bytes, also in the worst mix of full and tiny packets.
    #[test]
    fn slots_never_run_out_before_the_byte_limit() {
        let half = CHUNK / 2 + 1;
        for pattern in [
            vec![MAX_PACKET, 1],
            vec![half],
            vec![1],
            vec![CHUNK - 1, 2],
            vec![MAX_PACKET],
            vec![half, 1, MAX_PACKET],
            vec![MAX_PACKET + 1],
            vec![1, 2 * MAX_PACKET, half],
        ] {
            let (output, receiver, _) = recorded();
            for len in pattern.iter().cycle() {
                match output.push(&vec![7; *len]) {
                    Ok(()) => assert!(receiver.len() <= FORWARD_CAPACITY),
                    Err(error) => {
                        assert_eq!(error, PushError::Limit);
                        assert!(
                            receiver.queued_bytes() + len > OUTPUT_LIMIT,
                            "{pattern:?}: slots ran out at {} bytes",
                            receiver.queued_bytes()
                        );
                        break;
                    }
                }
            }
        }
    }

    #[test]
    fn max_packet_is_what_the_client_advertises() {
        assert_eq!(
            MAX_PACKET as u32,
            russh::client::Config::default().maximum_packet_size
        );
    }

    #[tokio::test]
    async fn delayed_receiver_preserves_all_tail_bytes_after_sender_end() {
        let (output, mut receiver, _) = recorded();
        output.push(&[0, 0xff, b'\r']).unwrap();
        output.push(&[0xc3, 0x28, b'\n']).unwrap();
        drop(output);
        assert_eq!(
            receiver.recv().await,
            Some(vec![0, 0xff, b'\r', 0xc3, 0x28, b'\n'])
        );
        assert_eq!(receiver.recv().await, None);
    }

    #[test]
    fn receiver_drop_discards_without_credit_and_closes_admission() {
        let (output, receiver, credited) = recorded();
        output.push(&vec![4; OUTPUT_LIMIT]).unwrap();
        drop(receiver);
        assert_eq!(output.push(&[1]), Err(PushError::Closed));
        assert_eq!(output.0.queue.lock().unwrap().bytes, 0);
        assert_eq!(credited.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn consumed_bytes_return_to_the_window_without_queueing() {
        let (output, receiver, credited) = recorded();
        output.consumed(70);
        assert_eq!((receiver.len(), credited.load(Ordering::SeqCst)), (0, 70));
    }
}
