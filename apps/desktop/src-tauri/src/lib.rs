pub mod error;
pub mod installer;
pub mod launcher;
pub mod state;
pub mod telemetry;

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tauri::{Emitter, Manager, RunEvent};
use url::Url;

use crate::error::DesktopError;
use crate::installer::{
    install_native_game as run_install, list_installed_games as scan_installed_games,
    validate_cli_args, validate_entrypoint_for_runtime, validate_mandatory_asset_id,
    validate_resolved_url, validate_slug, verify_installed_game_integrity, InstallGameRequest,
    SsrfSafeDnsResolver,
};
use crate::launcher::{
    launch_native_game as run_launch, stop_native_game as run_stop, validate_launch_extra_args,
    LaunchOptions,
};
use crate::state::{
    ActiveSessionInfo, DesktopConfig, DesktopState, DesktopStatus, GameExitedEvent, InstallReceipt,
    InstalledGameSummary, PlaytimeUpdateEvent, ZeroizingToken,
};
use crate::telemetry::{TelemetryEventSink, TelemetryIntervals};

pub trait ConfirmPrompt: Send + Sync {
    fn confirm(&self, title: &str, message: &str) -> Result<bool, DesktopError>;
}

#[derive(Debug, Default)]
pub struct OsConfirmPrompt;

impl ConfirmPrompt for OsConfirmPrompt {
    fn confirm(&self, title: &str, message: &str) -> Result<bool, DesktopError> {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let script = "Add-Type -AssemblyName System.Windows.Forms; \
                $r = [System.Windows.Forms.MessageBox]::Show(\
                    $env:FORKPLAY_CONFIRM_MESSAGE, \
                    $env:FORKPLAY_CONFIRM_TITLE, \
                    [System.Windows.Forms.MessageBoxButtons]::YesNo, \
                    [System.Windows.Forms.MessageBoxIcon]::Warning\
                ); \
                if ($r -eq [System.Windows.Forms.DialogResult]::Yes) { exit 0 } else { exit 1 }";
            let status = std::process::Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    script,
                ])
                .env("FORKPLAY_CONFIRM_TITLE", title)
                .env("FORKPLAY_CONFIRM_MESSAGE", message)
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|e| {
                    DesktopError::ProcessError(format!(
                        "Failed to show Windows confirmation prompt: {e}"
                    ))
                })?;
            Ok(status.success())
        }
        #[cfg(target_os = "macos")]
        {
            let script = "on run argv\n\
                set msg to item 1 of argv\n\
                set ttl to item 2 of argv\n\
                display dialog msg with title ttl buttons {\"Cancel\", \"Allow\"} default button \"Cancel\" with icon caution\n\
                end run";
            let status = std::process::Command::new("osascript")
                .args(["-e", script, message, title])
                .status()
                .map_err(|e| {
                    DesktopError::ProcessError(format!(
                        "Failed to show macOS confirmation prompt: {e}"
                    ))
                })?;
            Ok(status.success())
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            if let Ok(status) = std::process::Command::new("zenity")
                .args([
                    "--question",
                    "--no-markup",
                    "--title",
                    title,
                    "--text",
                    message,
                ])
                .status()
            {
                return Ok(status.success());
            }
            if let Ok(status) = std::process::Command::new("kdialog")
                .args(["--title", title, "--yesno", message])
                .status()
            {
                return Ok(status.success());
            }
            Err(DesktopError::ProcessError(
                "No OS confirmation dialog utility (zenity/kdialog) available".to_string(),
            ))
        }
    }
}

pub fn is_allowed_webview_navigation(url: &Url, web_base_url: &str) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }

    if url.scheme() == "tauri" && url.host_str() == Some("localhost") {
        return true;
    }

    if matches!(url.scheme(), "http" | "https")
        && url
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("tauri.localhost"))
    {
        return true;
    }

    let Ok(base) = Url::parse(web_base_url.trim()) else {
        return false;
    };
    if !matches!(base.scheme(), "http" | "https") {
        return false;
    }

    let same_scheme = url.scheme() == base.scheme();
    let same_host = url
        .host_str()
        .zip(base.host_str())
        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
    let same_port = url.port_or_known_default() == base.port_or_known_default();
    if !(same_scheme && same_host && same_port) {
        return false;
    }

    let lower_path = url.path().to_ascii_lowercase();
    if lower_path == "/api/sandbox"
        || lower_path.starts_with("/api/sandbox/")
        || lower_path == "/api/uploads"
        || lower_path.starts_with("/api/uploads/")
    {
        return false;
    }

    true
}

pub fn verify_caller_window_origin(
    current_url: &Url,
    web_base_url: &str,
) -> Result<(), DesktopError> {
    if is_allowed_webview_navigation(current_url, web_base_url) {
        return Ok(());
    }
    Err(DesktopError::UnsafeUrl(format!(
        "Caller WebView URL '{current_url}' is not authorized for native game operations"
    )))
}

async fn require_user_confirmation(
    prompt: Arc<dyn ConfirmPrompt>,
    title: String,
    message: String,
) -> Result<(), DesktopError> {
    let confirmed = tokio::task::spawn_blocking(move || prompt.confirm(&title, &message))
        .await
        .map_err(|e| DesktopError::ProcessError(format!("Confirmation dialog failed: {e}")))??;
    if !confirmed {
        return Err(DesktopError::ProjectBlocked(
            "Operation cancelled by user confirmation".to_string(),
        ));
    }
    Ok(())
}

pub async fn install_native_game_with_guard(
    state: &DesktopState,
    caller_url: &Url,
    confirm_prompt: Arc<dyn ConfirmPrompt>,
    request: InstallGameRequest,
) -> Result<InstallReceipt, DesktopError> {
    let (web_base_url, api_base_url, install_root, auth_token) = {
        let cfg = state.config.read().await;
        (
            cfg.web_base_url.clone(),
            cfg.api_base_url.clone(),
            cfg.install_root.clone(),
            cfg.auth_token.clone(),
        )
    };

    verify_caller_window_origin(caller_url, &web_base_url)?;
    validate_slug(&request.slug)?;
    let parsed_asset_id = validate_mandatory_asset_id(request.asset_id.as_deref())?;
    let _ = validate_entrypoint_for_runtime(&request.entrypoint, request.runtime)?;
    let _ = validate_cli_args(&request.args)?;

    require_user_confirmation(
        confirm_prompt,
        "ForkPlay Desktop — Install Native Game".to_string(),
        format!(
            "Install native cartridge '{}'?\n\nAsset: {}\nRuntime: {}\nEntrypoint: {}\n\nOnly install native builds from creators you trust.",
            request.slug,
            parsed_asset_id.hyphenated(),
            request.runtime.as_str(),
            request.entrypoint.trim()
        ),
    )
    .await?;

    let slug_lock = state.slug_lock(&request.slug).await;
    let _slug_guard = slug_lock.lock().await;
    {
        let running = state.running_games.lock().await;
        if running.contains_key(&request.slug) {
            return Err(DesktopError::AlreadyRunning(request.slug.clone()));
        }
    }

    run_install(request, &api_base_url, &install_root, auth_token.as_deref()).await
}

pub async fn launch_native_game_with_guard(
    state: Arc<DesktopState>,
    caller_url: &Url,
    confirm_prompt: Arc<dyn ConfirmPrompt>,
    sink: Arc<dyn TelemetryEventSink>,
    slug: String,
    extra_args: Option<Vec<String>>,
) -> Result<ActiveSessionInfo, DesktopError> {
    let web_base_url = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };

    verify_caller_window_origin(caller_url, &web_base_url)?;
    let clean_slug = slug.trim().to_string();
    validate_slug(&clean_slug)?;
    let clean_extra = extra_args.unwrap_or_default();
    let _ = validate_launch_extra_args(&clean_extra, 0)?;

    require_user_confirmation(
        confirm_prompt,
        "ForkPlay Desktop — Launch Native Game".to_string(),
        format!(
            "Launch installed native game '{clean_slug}'?\n\nThis will execute a verified local process on your system."
        ),
    )
    .await?;

    run_launch(
        state,
        LaunchOptions {
            slug: clean_slug,
            extra_args: clean_extra,
        },
        sink,
        TelemetryIntervals::default(),
    )
    .await
}

struct TauriTelemetrySink {
    app: tauri::AppHandle,
}

impl TelemetryEventSink for TauriTelemetrySink {
    fn emit_playtime_update(&self, event: PlaytimeUpdateEvent) {
        let _ = self.app.emit("forkplay://playtime-update", event);
    }

    fn emit_game_exited(&self, event: GameExitedEvent) {
        let _ = self.app.emit("forkplay://game-exited", event);
    }
}

async fn probe_url_with_policy(target_url: &str, allowed_origin: &Url) -> bool {
    let Ok(parsed) = Url::parse(target_url.trim()) else {
        return false;
    };
    if validate_resolved_url(&parsed, allowed_origin).is_err() {
        return false;
    }
    let resolver = Arc::new(SsrfSafeDnsResolver::from_api_base(allowed_origin));
    let Ok(client) = reqwest::Client::builder()
        .dns_resolver(resolver)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(1500))
        .build()
    else {
        return false;
    };
    match client.get(parsed).send().await {
        Ok(resp) => resp.status().as_u16() < 500,
        Err(_) => false,
    }
}

pub async fn probe_url_online(base_url: &str) -> bool {
    let Ok(strict_origin) = Url::parse("https://public-probe.forkplay.invalid") else {
        return false;
    };
    probe_url_with_policy(base_url, &strict_origin).await
}

pub async fn probe_configured_web_online(target_url: &str, web_base_url: &str) -> bool {
    let Ok(allowed_origin) = Url::parse(web_base_url.trim()) else {
        return false;
    };
    if !matches!(allowed_origin.scheme(), "http" | "https") {
        return false;
    }
    probe_url_with_policy(target_url, &allowed_origin).await
}

#[tauri::command]
async fn check_platform_online(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<bool, DesktopError> {
    let web_url = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };
    Ok(probe_configured_web_online(&web_url, &web_url).await)
}

#[tauri::command]
async fn get_desktop_status(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<DesktopStatus, DesktopError> {
    let (web_base_url, api_base_url, install_root, authenticated) = {
        let cfg = state.config.read().await;
        (
            cfg.web_base_url.clone(),
            cfg.api_base_url.clone(),
            cfg.install_root.clone(),
            cfg.auth_token
                .as_deref()
                .is_some_and(|t| !t.trim().is_empty()),
        )
    };

    let (active_session_count, running_slugs): (usize, HashSet<String>) = {
        let running = state.running_games.lock().await;
        (running.len(), running.keys().cloned().collect())
    };
    let installed_count = scan_installed_games(&install_root, &running_slugs)?.len();
    let platform_online = probe_configured_web_online(&web_base_url, &web_base_url).await;

    Ok(DesktopStatus {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        web_base_url,
        api_base_url,
        install_root: install_root.to_string_lossy().to_string(),
        authenticated,
        active_session_count,
        installed_count,
        platform_online,
    })
}

pub async fn update_desktop_auth_token(state: &DesktopState, token: Option<String>) -> bool {
    let mut cfg = state.config.write().await;
    cfg.auth_token = token.and_then(|t| {
        let trimmed = t.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(ZeroizingToken::new(trimmed))
        }
    });
    cfg.auth_token.is_some()
}

#[tauri::command]
async fn set_desktop_auth(
    state: tauri::State<'_, Arc<DesktopState>>,
    token: Option<String>,
) -> Result<bool, DesktopError> {
    Ok(update_desktop_auth_token(state.inner(), token).await)
}

#[tauri::command]
async fn list_installed_games(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<Vec<InstalledGameSummary>, DesktopError> {
    let install_root = {
        let cfg = state.config.read().await;
        cfg.install_root.clone()
    };
    let running_slugs: HashSet<String> = {
        let running = state.running_games.lock().await;
        running.keys().cloned().collect()
    };
    scan_installed_games(&install_root, &running_slugs)
}

#[tauri::command]
async fn install_native_game(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    confirm_prompt: tauri::State<'_, Arc<dyn ConfirmPrompt>>,
    request: InstallGameRequest,
) -> Result<InstallReceipt, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    install_native_game_with_guard(
        state.inner(),
        &caller_url,
        confirm_prompt.inner().clone(),
        request,
    )
    .await
}

#[tauri::command]
async fn verify_installed_game(
    state: tauri::State<'_, Arc<DesktopState>>,
    slug: String,
) -> Result<InstallReceipt, DesktopError> {
    let install_root = {
        let cfg = state.config.read().await;
        cfg.install_root.clone()
    };
    let (receipt, _, _) = verify_installed_game_integrity(&install_root, slug.trim())?;
    Ok(receipt)
}

#[tauri::command]
async fn launch_native_game(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    confirm_prompt: tauri::State<'_, Arc<dyn ConfirmPrompt>>,
    slug: String,
    extra_args: Option<Vec<String>>,
) -> Result<ActiveSessionInfo, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    let sink = Arc::new(TauriTelemetrySink { app });
    launch_native_game_with_guard(
        state.inner().clone(),
        &caller_url,
        confirm_prompt.inner().clone(),
        sink,
        slug,
        extra_args,
    )
    .await
}

#[tauri::command]
async fn stop_native_game(
    state: tauri::State<'_, Arc<DesktopState>>,
    slug: String,
) -> Result<bool, DesktopError> {
    run_stop(state.inner(), slug.trim()).await
}

#[tauri::command]
async fn get_active_sessions(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<Vec<ActiveSessionInfo>, DesktopError> {
    let arcs: Vec<Arc<tokio::sync::Mutex<ActiveSessionInfo>>> = {
        let running = state.running_games.lock().await;
        running.values().map(|e| e.session.clone()).collect()
    };
    let mut out = Vec::with_capacity(arcs.len());
    for arc in arcs {
        out.push(arc.lock().await.clone());
    }
    out.sort_by(|a, b| a.slug.cmp(&b.slug));
    Ok(out)
}

#[tauri::command]
async fn open_platform_view(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
    path: Option<String>,
) -> Result<bool, DesktopError> {
    let web_base = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };

    let base = Url::parse(&web_base)
        .map_err(|e| DesktopError::UnsafeUrl(format!("Invalid webBaseUrl: {e}")))?;
    let target = match path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        Some(rel) => {
            if !rel.starts_with('/') || rel.starts_with("//") || rel.contains("..") {
                return Err(DesktopError::UnsafeUrl(
                    "Platform view path must be a safe relative route".to_string(),
                ));
            }
            base.join(rel)
                .map_err(|e| DesktopError::UnsafeUrl(e.to_string()))?
        }
        None => base,
    };

    if !is_allowed_webview_navigation(&target, &web_base) {
        return Err(DesktopError::UnsafeUrl(format!(
            "Navigation to '{target}' is blocked by desktop security policy"
        )));
    }

    if !probe_configured_web_online(target.as_str(), &web_base).await {
        return Ok(false);
    }

    if let Some(window) = app.get_webview_window("main") {
        window
            .navigate(target)
            .map_err(|e| DesktopError::ProcessError(format!("Failed to navigate WebView: {e}")))?;
        return Ok(true);
    }
    Ok(false)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let config = DesktopConfig::default_from_env();
    let initial_web_url = config.web_base_url.clone();
    let state = Arc::new(DesktopState::new(config));
    let state_for_exit = state.clone();
    let confirm_prompt: Arc<dyn ConfirmPrompt> = Arc::new(OsConfirmPrompt);

    let app = tauri::Builder::default()
        .manage(state)
        .manage(confirm_prompt)
        .invoke_handler(tauri::generate_handler![
            get_desktop_status,
            set_desktop_auth,
            list_installed_games,
            install_native_game,
            verify_installed_game,
            launch_native_game,
            stop_native_game,
            get_active_sessions,
            check_platform_online,
            open_platform_view,
        ])
        .setup(move |app| {
            let allowed_web_base = initial_web_url.clone();
            let _main_window = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("ForkPlay Desktop")
            .inner_size(1320.0, 860.0)
            .min_inner_size(960.0, 640.0)
            .resizable(true)
            .decorations(true)
            .on_navigation(move |url| is_allowed_webview_navigation(url, &allowed_web_base))
            .build()?;

            let handle = app.handle().clone();
            let nav_web_url = initial_web_url;
            tauri::async_runtime::spawn(async move {
                if probe_configured_web_online(&nav_web_url, &nav_web_url).await {
                    if let (Ok(parsed), Some(win)) =
                        (Url::parse(&nav_web_url), handle.get_webview_window("main"))
                    {
                        if is_allowed_webview_navigation(&parsed, &nav_web_url) {
                            let _ = win.navigate(parsed);
                        }
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Failed to build ForkPlay Desktop Tauri application");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            tauri::async_runtime::block_on(state_for_exit.shutdown_all());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{ArchiveType, NativeRuntime};
    use crate::telemetry::NoopTelemetrySink;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;

    struct MockConfirmPrompt {
        allow: bool,
        calls: AtomicUsize,
    }

    impl MockConfirmPrompt {
        fn new(allow: bool) -> Self {
            Self {
                allow,
                calls: AtomicUsize::new(0),
            }
        }
    }

    impl ConfirmPrompt for MockConfirmPrompt {
        fn confirm(&self, _title: &str, _message: &str) -> Result<bool, DesktopError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.allow)
        }
    }

    #[test]
    fn on_navigation_and_caller_origin_reject_sandbox_uploads_and_foreign_origins() {
        let web_base = "http://localhost:3000";

        // Allowed origins
        assert!(is_allowed_webview_navigation(
            &Url::parse("tauri://localhost/index.html").expect("url"),
            web_base
        ));
        assert!(is_allowed_webview_navigation(
            &Url::parse("http://tauri.localhost/index.html").expect("url"),
            web_base
        ));
        assert!(is_allowed_webview_navigation(
            &Url::parse("http://localhost:3000/").expect("url"),
            web_base
        ));
        assert!(is_allowed_webview_navigation(
            &Url::parse("http://localhost:3000/projects/eyes-of-a-squirrel").expect("url"),
            web_base
        ));

        // Blocked paths & foreign origins
        for blocked in [
            "http://localhost:3000/api/sandbox/coral-drift/index.html",
            "http://localhost:3000/api/sandbox",
            "http://localhost:3000/API/SANDBOX/evil/index.html",
            "http://localhost:3000/api/uploads/files/evil.html",
            "http://localhost:3000/api/uploads",
            "http://127.0.0.1:3001/api/sandbox/coral-drift/index.html",
            "https://evil.example/install",
            "http://user:pass@localhost:3000/",
            "data:text/html,<script>alert(1)</script>",
            "file:///C:/Windows/System32/calc.exe",
        ] {
            let parsed = Url::parse(blocked).expect("valid url");
            assert!(
                !is_allowed_webview_navigation(&parsed, web_base),
                "Expected navigation guard to reject '{blocked}'"
            );
            assert_eq!(
                verify_caller_window_origin(&parsed, web_base)
                    .expect_err("must reject caller")
                    .code(),
                "UNSAFE_URL"
            );
        }
    }

    #[tokio::test]
    async fn install_and_launch_abort_when_confirmation_denied_or_caller_untrusted() {
        let tmp = tempdir().expect("tempdir");
        let state = Arc::new(DesktopState::new(DesktopConfig {
            web_base_url: "http://localhost:3000".to_string(),
            api_base_url: "http://127.0.0.1:1".to_string(),
            install_root: tmp.path().join("games"),
            auth_token: None,
        }));

        let trusted_caller =
            Url::parse("http://localhost:3000/projects/eyes-of-a-squirrel").expect("url");
        let sandbox_caller =
            Url::parse("http://localhost:3000/api/sandbox/evil/index.html").expect("url");

        // 1. Untrusted caller rejected BEFORE confirmation prompt is ever shown
        let allow_prompt = Arc::new(MockConfirmPrompt::new(true));
        let req = InstallGameRequest {
            slug: "eyes-of-a-squirrel".to_string(),
            asset_id: Some("11111111-1111-4111-8111-111111111111".to_string()),
            version: None,
            runtime: NativeRuntime::Python,
            archive_type: ArchiveType::Zip,
            entrypoint: "squirrel_world/main.py".to_string(),
            args: vec![],
        };
        let err = install_native_game_with_guard(
            &state,
            &sandbox_caller,
            allow_prompt.clone(),
            req.clone(),
        )
        .await
        .expect_err("sandbox caller must be rejected");
        assert_eq!(err.code(), "UNSAFE_URL");
        assert_eq!(allow_prompt.calls.load(Ordering::SeqCst), 0);

        let launch_untrusted = launch_native_game_with_guard(
            state.clone(),
            &sandbox_caller,
            allow_prompt.clone(),
            Arc::new(NoopTelemetrySink),
            "eyes-of-a-squirrel".to_string(),
            None,
        )
        .await
        .expect_err("sandbox caller launch must be rejected");
        assert_eq!(launch_untrusted.code(), "UNSAFE_URL");
        assert_eq!(allow_prompt.calls.load(Ordering::SeqCst), 0);

        // 2. Denied user confirmation aborts both install and launch
        let deny_prompt = Arc::new(MockConfirmPrompt::new(false));
        let install_denied =
            install_native_game_with_guard(&state, &trusted_caller, deny_prompt.clone(), req)
                .await
                .expect_err("denied confirmation must abort install");
        assert_eq!(install_denied.code(), "PROJECT_BLOCKED");
        assert_eq!(deny_prompt.calls.load(Ordering::SeqCst), 1);

        let launch_denied = launch_native_game_with_guard(
            state,
            &trusted_caller,
            deny_prompt.clone(),
            Arc::new(NoopTelemetrySink),
            "eyes-of-a-squirrel".to_string(),
            None,
        )
        .await
        .expect_err("denied confirmation must abort launch");
        assert_eq!(launch_denied.code(), "PROJECT_BLOCKED");
        assert_eq!(deny_prompt.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn set_desktop_auth_updates_token_without_mutating_api_base_url() {
        let tmp = tempdir().expect("tempdir");
        let state = DesktopState::new(DesktopConfig {
            web_base_url: "https://forkplay.example".to_string(),
            api_base_url: "https://api.forkplay.example".to_string(),
            install_root: tmp.path().join("games"),
            auth_token: None,
        });

        assert!(update_desktop_auth_token(&state, Some("  tok-abc  ".to_string())).await);
        {
            let cfg = state.config.read().await;
            assert_eq!(cfg.auth_token.as_deref(), Some("tok-abc"));
            assert_eq!(cfg.api_base_url, "https://api.forkplay.example");
        }

        assert!(!update_desktop_auth_token(&state, Some("   ".to_string())).await);
        {
            let cfg = state.config.read().await;
            assert!(cfg.auth_token.is_none());
            assert_eq!(cfg.api_base_url, "https://api.forkplay.example");
        }
    }

    #[tokio::test]
    async fn probe_url_online_rejects_private_and_ssrf_urls_and_does_not_follow_redirects() {
        use axum::{response::Redirect, routing::get, Router};

        let ssrf_target_hits = Arc::new(AtomicUsize::new(0));
        let target_hits_clone = ssrf_target_hits.clone();
        let target_app = Router::new().route(
            "/secret",
            get(move || {
                let hits = target_hits_clone.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    "secret"
                }
            }),
        );
        let target_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind target");
        let target_addr = target_listener.local_addr().expect("target addr");
        let target_handle = tokio::spawn(async move {
            let _ = axum::serve(target_listener, target_app).await;
        });

        let redirect_url = format!("http://{target_addr}/secret");
        let redirect_url_clone = redirect_url.clone();
        let source_app = Router::new().route(
            "/",
            get(move || {
                let loc = redirect_url_clone.clone();
                async move { Redirect::temporary(&loc) }
            }),
        );
        let source_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind source");
        let source_addr = source_listener.local_addr().expect("source addr");
        let source_handle = tokio::spawn(async move {
            let _ = axum::serve(source_listener, source_app).await;
        });

        // probe_url_online MUST reject private, loopback, metadata, internal, single-label, and file URLs
        let source_http = format!("http://{source_addr}/");
        for blocked in [
            source_http.as_str(),
            redirect_url.as_str(),
            "http://127.0.0.1:8080/",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/",
            "http://192.168.1.1/",
            "http://[::1]:3000/",
            "http://localhost:3000/",
            "http://metadata/",
            "http://internal.local/",
            "file:///etc/passwd",
            "ftp://example.com/",
        ] {
            assert!(
                !probe_url_online(blocked).await,
                "probe_url_online must reject '{blocked}'"
            );
        }

        // Configured origin probe may reach the explicitly configured origin,
        // but MUST NOT follow HTTP redirects to a different/SSRF target.
        assert!(probe_configured_web_online(&source_http, &source_http).await);
        assert_eq!(
            ssrf_target_hits.load(Ordering::SeqCst),
            0,
            "Redirect target must never be contacted"
        );

        target_handle.abort();
        source_handle.abort();
    }
}
