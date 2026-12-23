//! An exec channel that stays open, with the remote program's standard input
//! and output as streams. The Windows host shell keeps one PowerShell per
//! connection and talks to it in lines over such a channel (host platforms
//! spec 2026-12-12 §3.1).
use super::{close_channel, signalled, step, Core, Operations, StepError, CLEANUP};
use crate::transport::russh_transport::pty_output::MAX_PACKET;
use crate::transport::{ExecError, ExecPhase, ExecReason, OperationControl, Submission};
use russh::ChannelMsg;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot, watch, OwnedSemaphorePermit};
use tokio::time::{timeout, Instant};

/// Standard error is kept only for messages: its first bytes are enough.
const STDERR_LIMIT: usize = 64 * 1024;
/// Chunks of standard output that may wait for the reader. A reader that
/// falls this far behind ends the stream instead of growing the queue.
const QUEUED_CHUNKS: usize = 256;

/// The caller's side of an open stream. Dropping it closes the channel; the
/// remote program then sees the end of its standard input.
pub struct StreamHandle {
    input: mpsc::Sender<Vec<u8>>,
    output: mpsc::Receiver<Vec<u8>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    ended: watch::Receiver<bool>,
}

impl StreamHandle {
    /// Queues bytes for the remote standard input. Fails once the stream has
    /// ended.
    pub async fn write(&self, bytes: Vec<u8>) -> anyhow::Result<()> {
        self.input
            .send(bytes)
            .await
            .map_err(|_| anyhow::anyhow!("the stream has ended"))
    }

    /// The next chunk of standard output, or `None` once the stream has ended
    /// and every chunk before the end was read.
    pub async fn read(&mut self) -> Option<Vec<u8>> {
        self.output.recv().await
    }

    pub fn is_ended(&self) -> bool {
        *self.ended.borrow()
    }

    /// A signal that turns true when the stream ends, for a holder that
    /// keeps the handle itself behind a lock.
    pub fn ended_signal(&self) -> watch::Receiver<bool> {
        self.ended.clone()
    }

    /// The first bytes the remote program wrote to standard error.
    pub fn stderr(&self) -> Vec<u8> {
        self.stderr.lock().unwrap().clone()
    }
}

/// russh joins data that waits for the owner into one message (since 0.67).
/// Split into packets again, `QUEUED_CHUNKS` keeps bounding the bytes that
/// wait for the reader, not only the number of messages.
fn queue_output(
    output: &mpsc::Sender<Vec<u8>>,
    data: &[u8],
) -> Result<(), mpsc::error::TrySendError<Vec<u8>>> {
    data.chunks(MAX_PACKET)
        .try_for_each(|piece| output.try_send(piece.to_vec()))
}

fn keep_stderr(stderr: &Mutex<Vec<u8>>, data: &[u8]) {
    let mut kept = stderr.lock().unwrap();
    let room = STDERR_LIMIT.saturating_sub(kept.len());
    kept.extend_from_slice(&data[..data.len().min(room)]);
}

impl Operations {
    /// Opens an exec channel, starts `line` in it and hands its standard
    /// input and output over. `control` covers the open and the exec request
    /// only; the stream itself lives until the handle is dropped, the remote
    /// program ends or the transport ends.
    pub(in crate::transport::russh_transport) async fn open_stream(
        &self,
        line: String,
        control: OperationControl,
    ) -> anyhow::Result<StreamHandle> {
        let error = |reason| ExecError {
            phase: ExecPhase::Admission,
            reason,
            submission: Submission::NotSubmitted,
        };
        let mut lease = control.caller_lease();
        let result = async {
            control.with_active(|| ()).map_err(|e| error(e.into()))?;
            let permit = self
                .stream_slots
                .clone()
                .try_acquire_owned()
                .map_err(|_| error(ExecReason::Capacity))?;
            let (reply, receiver) = oneshot::channel();
            if !self.spawn(stream_actor(
                self.core.clone(),
                line,
                control.clone(),
                permit,
                reply,
            )) {
                return Err(error(ExecReason::Unavailable).into());
            }
            match control.wait(receiver).await {
                Ok(Ok(result)) => result.map_err(anyhow::Error::from),
                Ok(Err(_)) => Err(error(ExecReason::Transport).into()),
                Err(stopped) => Err(error(stopped.into()).into()),
            }
        }
        .await;
        lease.disarm();
        result
    }
}

async fn stream_actor(
    core: Arc<Core>,
    line: String,
    control: OperationControl,
    _slot: OwnedSemaphorePermit,
    reply: oneshot::Sender<Result<StreamHandle, ExecError>>,
) {
    let end_core = core.clone();
    async {
        let error = |phase, reason, submission| ExecError {
            phase,
            reason,
            submission,
        };
        // As in `exec_actor`: an Open that was sent stays owned after a
        // cancellation or a deadline, and a late Open ACK is closed.
        let started = Arc::new(Mutex::new(false));
        let open = {
            let started = started.clone();
            let core = core.clone();
            async move {
                *started.lock().unwrap() = true;
                core.handle.channel_open_session().await
            }
        };
        tokio::pin!(open);
        let channel = match step(&core, &control, open.as_mut()).await {
            Ok(Ok(channel)) => channel,
            Ok(Err(russh::Error::ChannelOpenFailure(_))) => {
                let _ = reply.send(Err(error(
                    ExecPhase::Open,
                    ExecReason::Rejected,
                    Submission::NotSubmitted,
                )));
                return;
            }
            Ok(Err(_)) => {
                core.abort();
                let _ = reply.send(Err(error(
                    ExecPhase::Open,
                    ExecReason::Transport,
                    Submission::NotSubmitted,
                )));
                return;
            }
            Err(StepError::Operation(stopped)) if *started.lock().unwrap() => {
                let _ = reply.send(Err(error(
                    ExecPhase::Open,
                    stopped.into(),
                    Submission::NotSubmitted,
                )));
                let late = tokio::select! {
                    biased;
                    _ = core.stopped() => return,
                    late = timeout(CLEANUP, open) => late,
                };
                match late {
                    Ok(Ok(channel)) => {
                        let (mut read, write) = channel.split();
                        if !close_channel(&core, &mut read, &write, Some(Instant::now() + CLEANUP))
                            .await
                        {
                            core.abort();
                        }
                    }
                    Ok(Err(russh::Error::ChannelOpenFailure(_))) => {}
                    Ok(Err(_)) | Err(_) => core.abort(),
                }
                return;
            }
            Err(stopped) => {
                if *started.lock().unwrap() {
                    core.abort();
                }
                let _ = reply.send(Err(error(
                    ExecPhase::Open,
                    stopped.into(),
                    Submission::NotSubmitted,
                )));
                return;
            }
        };
        let (mut read, write) = channel.split();
        let stderr = Arc::new(Mutex::new(Vec::new()));
        let (out_tx, out_rx) = mpsc::channel(QUEUED_CHUNKS);
        // The exec request and its reply. Output that arrives before the
        // reply is kept for the reader.
        let accepted = async {
            step(&core, &control, write.exec(true, line))
                .await
                .map_err(ExecReason::from)?
                .map_err(|_| ExecReason::Transport)?;
            loop {
                match step(&core, &control, read.wait())
                    .await
                    .map_err(ExecReason::from)?
                {
                    Some(ChannelMsg::Success) => return Ok(()),
                    Some(ChannelMsg::Failure) => return Err(ExecReason::Rejected),
                    Some(ChannelMsg::Data { data }) => {
                        queue_output(&out_tx, &data).map_err(|_| ExecReason::OutputLimit)?;
                    }
                    Some(ChannelMsg::ExtendedData { data, .. }) => keep_stderr(&stderr, &data),
                    Some(ChannelMsg::Close) | None => return Err(ExecReason::Transport),
                    Some(_) => {}
                }
            }
        }
        .await;
        if let Err(reason) = accepted {
            let _ = reply.send(Err(error(
                ExecPhase::Send,
                reason,
                Submission::PossiblySubmitted,
            )));
            if !close_channel(&core, &mut read, &write, Some(Instant::now() + CLEANUP)).await {
                core.abort();
            }
            return;
        }
        let (in_tx, mut in_rx) = mpsc::channel::<Vec<u8>>(16);
        let (end_tx, end_rx) = watch::channel(false);
        let handle = StreamHandle {
            input: in_tx,
            output: out_rx,
            stderr: stderr.clone(),
            ended: end_rx,
        };
        if reply.send(Ok(handle)).is_err() {
            if !close_channel(&core, &mut read, &write, Some(Instant::now() + CLEANUP)).await {
                core.abort();
            }
            return;
        }
        let mut remote_closed = false;
        loop {
            tokio::select! {
                biased;
                _ = core.stopped() => { remote_closed = true; break; }
                message = read.wait() => match message {
                    Some(ChannelMsg::Data { data }) => {
                        if queue_output(&out_tx, &data).is_err() {
                            break;
                        }
                    }
                    Some(ChannelMsg::ExtendedData { data, .. }) => keep_stderr(&stderr, &data),
                    Some(ChannelMsg::Close) | None => { remote_closed = true; break; }
                    Some(_) => {}
                },
                // Requests are single short lines, far below one channel
                // window, so a write does not wait long for window space
                // while no message is read.
                bytes = in_rx.recv() => match bytes {
                    Some(bytes) => {
                        let written = tokio::select! {
                            biased;
                            _ = core.stopped() => { remote_closed = true; break; }
                            written = write.data(&bytes[..]) => written,
                        };
                        if written.is_err() {
                            break;
                        }
                    }
                    None => break,
                },
            }
        }
        drop(out_tx);
        end_tx.send_replace(true);
        if !remote_closed
            && !close_channel(&core, &mut read, &write, Some(Instant::now() + CLEANUP)).await
        {
            core.abort();
        }
    }
    .await;
    if !end_core.usable() {
        signalled(end_core.ended.clone()).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_joined_message_takes_one_slot_per_packet() {
        let (sender, mut receiver) = mpsc::channel(3);
        let data: Vec<u8> = (0..2 * MAX_PACKET + 7).map(|i| (i % 251) as u8).collect();
        queue_output(&sender, &data).unwrap();
        assert!(queue_output(&sender, &[1]).is_err(), "all slots are taken");
        drop(sender);
        let mut seen = Vec::new();
        while let Some(chunk) = receiver.recv().await {
            assert!(chunk.len() <= MAX_PACKET);
            seen.extend_from_slice(&chunk);
        }
        assert_eq!(seen, data);
    }
}
