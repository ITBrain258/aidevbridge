// Crate name `aidevbridge_lib`, not `aidevbridge` (see common/mod.rs).
use aidevbridge_lib::preflight;
use aidevbridge_lib::transport::Transport;
mod common;

/// Checks `run()` against a real test host (`common::spec()`) that has tmux,
/// base64 and a writable socket folder: all three blocking requirements of
/// spec 2026-07-25 §6.9 must be met there. Without `AIDEVBRIDGE_TEST_HOST`
/// the test is skipped, like the other live tests, so that runners without a
/// test host stay green (`.github/workflows/ci.yml`).
#[tokio::test]
async fn run_finds_all_three_blocking_requirements_satisfied_on_the_real_vm() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let report = preflight::run(&t).await.unwrap();
    assert!(
        report.tmux_version.is_some(),
        "tmux -V lieferte keine Version: {report:?}"
    );
    assert!(report.has_base64, "base64 fehlt auf dem Testhost");
    assert!(
        report.socket_dir_writable,
        "Socket-Verzeichnis (${{TMUX_TMPDIR:-${{TMPDIR:-/tmp}}}}) ist nicht beschreibbar"
    );
    assert!(
        report.blocking_problem().is_none(),
        "blockierendes Problem trotz erfuellter Voraussetzungen: {:?}",
        report.blocking_problem()
    );
    t.dispose().await;
}
