// AgentBridge local modifications to russh 0.67.1, 2026-12-23.
// Apache-2.0, the same license as russh. Included inside client::tests.

const MANUAL_WINDOW: u32 = 1024;

/// An open session channel with a manual window of `MANUAL_WINDOW` bytes.
fn manual_window_insert(
    session: &mut Session,
) -> (ChannelId, crate::channels::QueueReceiver, WindowCredit) {
    let (id, receiver, _) = end_patch_insert(session, true);
    let manual = crate::channels::ManualWindow::new(MANUAL_WINDOW);
    let credit = manual.credit(|| {});
    let channel_ref = session.channels.remove(&id).unwrap();
    session
        .channels
        .insert(id, channel_ref.with_manual_window(manual));
    (id, receiver, credit)
}

fn manual_window_data(id: ChannelId, extended: bool, len: usize) -> Vec<u8> {
    let mut packet = vec![if extended {
        crate::msg::CHANNEL_EXTENDED_DATA
    } else {
        crate::msg::CHANNEL_DATA
    }];
    id.encode(&mut packet).unwrap();
    if extended {
        1u32.encode(&mut packet).unwrap();
    }
    vec![b'x'; len].as_slice().encode(&mut packet).unwrap();
    packet
}

/// The receive window and the unread bytes as the session counts them.
fn manual_window_state(session: &Session, id: ChannelId) -> (u32, u32) {
    let channel = &session.common.encrypted.as_ref().unwrap().channels[&id];
    (channel.sender_window_size, channel.unread)
}

fn manual_window_written(session: &Session) -> usize {
    session.common.encrypted.as_ref().unwrap().write.len()
}

/// russh refills the window of every other channel as its messages are taken
/// out, up to the configured window. A manual window must grow neither by
/// that nor when the read half is gone, only by the returned credit.
#[tokio::test]
async fn manual_window_grows_only_by_returned_credit() {
    let mut session = close_patch_session();
    let (id, mut receiver, credit) = manual_window_insert(&mut session);
    let mut handler = ClosePatchProbe::default();
    session
        .process_packet(&mut handler, &manual_window_data(id, false, 1000))
        .await
        .unwrap();
    assert!(matches!(receiver.try_recv(), Ok(ChannelMsg::Data { data }) if data.len() == 1000));
    assert_eq!(manual_window_state(&session, id), (24, 0));

    for read in [Some(1000), Some(u32::MAX), None] {
        assert!(!session.return_read_window(id, read).unwrap());
        assert_eq!(manual_window_state(&session, id), (24, 0), "{read:?}");
        assert_eq!(manual_window_written(&session), 0, "{read:?}");
    }

    // More credit than was used never exceeds the advertised size.
    credit.credit(5000);
    session
        .handle_msg(Msg::ChannelWindowCredit { id })
        .unwrap();
    assert_eq!(manual_window_state(&session, id), (MANUAL_WINDOW, 0));
    assert!(manual_window_written(&session) > 0);

    // The same report does refill a channel without a manual window.
    let (automatic, _receiver, _) = end_patch_insert(&mut session, true);
    assert!(session.return_read_window(automatic, None).unwrap());
}

/// The queue joins consecutive data in one slot, so only the window bounds
/// what a peer can make the client hold.
#[tokio::test]
async fn manual_window_refuses_data_beyond_the_window() {
    for extended in [false, true] {
        let mut session = close_patch_session();
        let (id, mut receiver, _credit) = manual_window_insert(&mut session);
        let mut handler = ClosePatchProbe::default();
        for len in [1000, 25, 24, 1] {
            session
                .process_packet(&mut handler, &manual_window_data(id, extended, len))
                .await
                .unwrap();
        }
        assert_eq!(manual_window_state(&session, id), (0, 0));
        let queued = match receiver.try_recv() {
            Ok(ChannelMsg::Data { data }) if !extended => data.len(),
            Ok(ChannelMsg::ExtendedData { data, ext: 1 }) if extended => data.len(),
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(queued, MANUAL_WINDOW as usize);
        assert!(receiver.try_recv().is_err());
        assert_eq!(manual_window_written(&session), 0);
    }
}
