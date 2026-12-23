//! The system notification for sessions that start to wait (notification
//! spec 2026-12-23). Windows only, and only with "Notify when a session
//! starts waiting", which is off by default. The frontend decides when to
//! show it and when to take it away (`src/views/announcements.ts`).

/// Longest title or text in characters. Windows cuts both off anyway; a
/// session name can be of any length.
const MAX_TEXT_CHARS: usize = 120;

/// A text as the notification shows it. Session names come from the host: no
/// control characters, and no invisible or bidi characters, which would make
/// a name look like another one.
pub(crate) fn displayed(text: &str) -> String {
    let mut shown = text.chars().filter(|&c| !is_invisible(c));
    let mut result: String = shown.by_ref().take(MAX_TEXT_CHARS).collect();
    if shown.next().is_some() {
        result.push('…');
    }
    result
}

/// More than `is_invisible_format`, the rule for links: also the soft hyphen,
/// the Arabic letter mark, the word joiner and the invisible operators.
fn is_invisible(c: char) -> bool {
    c.is_control()
        || crate::commands::is_invisible_format(c)
        || matches!(c, '\u{AD}' | '\u{61C}' | '\u{2060}'..='\u{2064}')
}

pub(crate) mod toast {
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows::core::{Result, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

    /// Fixed on purpose: a name from the host never becomes markup. In this
    /// XML an attribute can name a link that a click opens, past
    /// `commands::validate_link`. Silent, because the sign is meant for the
    /// corner of the eye.
    const TEMPLATE: &str = r#"<toast><visual><binding template="ToastGeneric"><text/><text/></binding></visual><audio silent="true"/></toast>"#;

    const GROUP: &str = "waiting";

    /// One notification at a time for each running app: the same tag replaces
    /// the one before. A second window is a process of its own, and its
    /// notification is not ours.
    fn tag() -> HSTRING {
        HSTRING::from(std::process::id().to_string())
    }

    /// Whether this run of the app has shown one.
    static SHOWN: AtomicBool = AtomicBool::new(false);

    fn document(title: &str, body: &str) -> Result<XmlDocument> {
        let document = XmlDocument::new()?;
        document.LoadXml(&HSTRING::from(TEMPLATE))?;
        let texts = document.GetElementsByTagName(&HSTRING::from("text"))?;
        texts.Item(0)?.SetInnerText(&HSTRING::from(title))?;
        texts.Item(1)?.SetInnerText(&HSTRING::from(body))?;
        Ok(document)
    }

    /// Shows the notification. `app_id` is the identifier from
    /// `tauri.conf.json`: the installers write it to the Start menu entry,
    /// from which Windows takes the name and the icon. Without that entry
    /// Windows shows nothing, and reports no error either. A `quiet` one only
    /// replaces: what the user has dismissed does not come back for it.
    pub(crate) fn show(
        app_id: &str,
        title: &str,
        body: &str,
        quiet: bool,
        on_click: impl Fn() + Send + 'static,
    ) -> Result<()> {
        if quiet && !is_listed(app_id)? {
            return Ok(());
        }
        let toast = ToastNotification::CreateToastNotification(&document(title, body)?)?;
        toast.SetTag(&tag())?;
        toast.SetGroup(&HSTRING::from(GROUP))?;
        toast.SetSuppressPopup(quiet)?;
        toast.SetExpiresOnReboot(true)?;
        toast.Activated(&TypedEventHandler::new(move |_, _| {
            on_click();
            Ok(())
        }))?;
        SHOWN.store(true, Ordering::Relaxed);
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?.Show(&toast)
    }

    fn is_listed(app_id: &str) -> Result<bool> {
        let own = tag();
        let listed =
            ToastNotificationManager::History()?.GetHistoryWithId(&HSTRING::from(app_id))?;
        Ok(listed
            .into_iter()
            .any(|toast| toast.Tag().is_ok_and(|tag| tag == own)))
    }

    /// Takes the notification away, from the notification center too.
    pub(crate) fn clear(app_id: &str) -> Result<()> {
        ToastNotificationManager::History()?.RemoveGroupedTagWithId(
            &tag(),
            &HSTRING::from(GROUP),
            &HSTRING::from(app_id),
        )
    }

    /// When the app ends: a notification that stays in the notification
    /// center does nothing on a click any more.
    pub(crate) fn clear_on_exit(app_id: &str) {
        if SHOWN.load(Ordering::Relaxed) {
            let _ = clear(app_id);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn a_name_from_the_host_stays_text() {
            let name =
                r#"</text><action activationType="protocol" arguments="https://example.com"/>"#;
            let xml = document(name, "a & b <c>").unwrap();

            let actions = xml.GetElementsByTagName(&HSTRING::from("action")).unwrap();
            assert_eq!(actions.Length().unwrap(), 0);
            let texts = xml.GetElementsByTagName(&HSTRING::from("text")).unwrap();
            assert_eq!(texts.Length().unwrap(), 2);
            assert_eq!(texts.Item(0).unwrap().InnerText().unwrap(), name);
            assert_eq!(texts.Item(1).unwrap().InnerText().unwrap(), "a & b <c>");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_displayed_text_has_no_control_or_invisible_characters() {
        assert_eq!(
            displayed("train\u{1b}[31m-\u{202E}eval\n\u{200B}2\u{AD}\u{61C}\u{2060}3"),
            "train[31m-eval23"
        );
    }

    #[test]
    fn a_displayed_text_is_cut_by_characters_not_bytes() {
        let whole = "ü".repeat(MAX_TEXT_CHARS);
        assert_eq!(displayed(&whole), whole);
        assert_eq!(displayed(&format!("{whole}ü")), format!("{whole}…"));
    }
}
