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
    fetch_and_verify_release_manifest, install_verified_native_game,
    list_installed_games as scan_installed_games, validate_mandatory_asset_id,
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
            use std::ffi::OsStr;
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                MessageBoxW, IDYES, MB_ICONWARNING, MB_SETFOREGROUND, MB_TOPMOST, MB_YESNO,
            };

            let clean_title = title.replace('\0', " ");
            let clean_msg = message.replace('\0', " ");
            let title_w: Vec<u16> = OsStr::new(&clean_title)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let msg_w: Vec<u16> = OsStr::new(&clean_msg)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            // SAFETY: Both pointers reference valid null-terminated UTF-16 buffers for the duration of MessageBoxW.
            let res = unsafe {
                MessageBoxW(
                    std::ptr::null_mut(),
                    msg_w.as_ptr(),
                    title_w.as_ptr(),
                    MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND | MB_TOPMOST,
                )
            };
            if res == 0 {
                return Err(DesktopError::ProcessError(format!(
                    "Failed to show Windows confirmation prompt: {}",
                    std::io::Error::last_os_error()
                )));
            }
            Ok(res == IDYES)
        }
        #[cfg(target_os = "macos")]
        {
            let osascript = std::path::Path::new("/usr/bin/osascript");
            if !osascript.is_file() {
                return Err(DesktopError::ProcessError(
                    "macOS confirmation utility /usr/bin/osascript is missing".to_string(),
                ));
            }
            let script = "on run argv\n\
                set msg to item 1 of argv\n\
                set ttl to item 2 of argv\n\
                display dialog msg with title ttl buttons {\"Cancel\", \"Allow\"} default button \"Cancel\" with icon caution\n\
                end run";
            let status = std::process::Command::new(osascript)
                .env_clear()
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
            const GUI_ENV_ALLOWLIST: &[&str] = &[
                "DISPLAY",
                "WAYLAND_DISPLAY",
                "XDG_RUNTIME_DIR",
                "DBUS_SESSION_BUS_ADDRESS",
                "XAUTHORITY",
            ];
            let zenity = std::path::Path::new("/usr/bin/zenity");
            if zenity.is_file() {
                let mut cmd = std::process::Command::new(zenity);
                cmd.env_clear();
                for key in GUI_ENV_ALLOWLIST {
                    if let Ok(val) = std::env::var(key) {
                        cmd.env(key, val);
                    }
                }
                if let Ok(status) = cmd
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
            }
            let kdialog = std::path::Path::new("/usr/bin/kdialog");
            if kdialog.is_file() {
                let mut cmd = std::process::Command::new(kdialog);
                cmd.env_clear();
                for key in GUI_ENV_ALLOWLIST {
                    if let Ok(val) = std::env::var(key) {
                        cmd.env(key, val);
                    }
                }
                if let Ok(status) = cmd.args(["--title", title, "--yesno", message]).status() {
                    return Ok(status.success());
                }
            }
            Err(DesktopError::ProcessError(
                "No OS confirmation dialog utility (/usr/bin/zenity or /usr/bin/kdialog) available"
                    .to_string(),
            ))
        }
    }
}

fn percent_decode_once(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            let val = ((hi << 4) | lo) as u8;
            if val == 0 {
                return None;
            }
            out.push(val);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return None;
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_safe_normalized_webview_path(raw_path: &str) -> bool {
    let mut current = raw_path.to_string();
    for _ in 0..3 {
        let Some(decoded) = percent_decode_once(&current) else {
            return false;
        };
        if decoded.contains('\0') || decoded.contains('\\') {
            return false;
        }
        if decoded == current {
            break;
        }
        current = decoded;
    }

    let mut collapsed = String::with_capacity(current.len());
    let mut prev_slash = false;
    for ch in current.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
            }
            prev_slash = true;
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }

    if collapsed.split('/').any(|seg| seg == "." || seg == "..") {
        return false;
    }

    let lower_path = collapsed.to_ascii_lowercase();
    if lower_path == "/api" || lower_path.starts_with("/api/") {
        return false;
    }
    true
}

pub fn is_allowed_webview_navigation(url: &Url, web_base_url: &str) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }

    if !is_safe_normalized_webview_path(url.path()) {
        return false;
    }

    if url.scheme() == "tauri" && url.host_str() == Some("localhost") {
        return url.port().is_none();
    }

    if matches!(url.scheme(), "http" | "https")
        && url
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("tauri.localhost"))
    {
        return url.port().is_none();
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
    same_scheme && same_host && same_port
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
    let (web_base_url, api_base_url, install_root) = {
        let cfg = state.config.read().await;
        (
            cfg.web_base_url.clone(),
            cfg.api_base_url.clone(),
            cfg.install_root.clone(),
        )
    };

    verify_caller_window_origin(caller_url, &web_base_url)?;
    validate_slug(&request.slug)?;
    let parsed_asset_id = validate_mandatory_asset_id(request.asset_id.as_deref())?;
    let canonical_asset_id = parsed_asset_id.hyphenated().to_string();

    let access_auth_token = {
        let cfg = state.config.read().await;
        cfg.auth_token.clone()
    };
    let verified = fetch_and_verify_release_manifest(
        &request.slug,
        Some(&canonical_asset_id),
        &api_base_url,
        access_auth_token.as_deref(),
    )
    .await?;
    drop(access_auth_token);

    let args_display = if verified.args.is_empty() {
        "(none)".to_string()
    } else {
        verified.args.join(" ")
    };
    let download_host = verified.download_url.host_str().unwrap_or("unknown");

    require_user_confirmation(
        confirm_prompt,
        "ForkPlay Desktop — Install Native Game".to_string(),
        format!(
            "Install verified native cartridge '{}'?\n\nAsset: {}\nTrust Tier: {}\nRuntime: {}\nEntrypoint: {}\nArgs: {}\nSHA-256: {}\nDownload Host: {}\n\nOnly install native builds from creators you trust.",
            verified.slug,
            verified.asset_id,
            verified.trust_tier,
            verified.runtime.as_str(),
            verified.entrypoint,
            args_display,
            verified.expected_sha256,
            download_host,
        ),
    )
    .await?;

    let slug_lock = state.slug_lock(&verified.slug).await;
    let _slug_guard = slug_lock.lock().await;
    {
        let running = state.running_games.lock().await;
        if running.contains_key(&verified.slug) {
            return Err(DesktopError::AlreadyRunning(verified.slug.clone()));
        }
    }

    // Read auth_token fresh AFTER confirmation dialog rather than caching before it
    let fresh_auth_token = {
        let cfg = state.config.read().await;
        cfg.auth_token.clone()
    };

    install_verified_native_game(
        verified,
        &api_base_url,
        &install_root,
        fresh_auth_token.as_deref(),
    )
    .await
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

pub async fn check_platform_online_with_guard(
    state: &DesktopState,
    caller_url: &Url,
) -> Result<bool, DesktopError> {
    let web_url = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };
    verify_caller_window_origin(caller_url, &web_url)?;
    Ok(probe_configured_web_online(&web_url, &web_url).await)
}

#[tauri::command]
async fn check_platform_online(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<bool, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    check_platform_online_with_guard(state.inner(), &caller_url).await
}

pub async fn get_desktop_status_with_guard(
    state: &DesktopState,
    caller_url: &Url,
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
    verify_caller_window_origin(caller_url, &web_base_url)?;

    let (active_session_count, running_slugs): (usize, HashSet<String>) = {
        let running = state.running_games.lock().await;
        (running.len(), running.keys().cloned().collect())
    };
    let scan_root = install_root.clone();
    let installed_count = tokio::task::spawn_blocking(move || {
        scan_installed_games(&scan_root, &running_slugs).map(|items| items.len())
    })
    .await
    .map_err(|e| DesktopError::ProcessError(format!("Installed games scan task failed: {e}")))??;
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

#[tauri::command]
async fn get_desktop_status(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<DesktopStatus, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    get_desktop_status_with_guard(state.inner(), &caller_url).await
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

pub async fn set_desktop_auth_with_guard(
    state: &DesktopState,
    caller_url: &Url,
    token: Option<String>,
) -> Result<bool, DesktopError> {
    let web_base_url = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };
    verify_caller_window_origin(caller_url, &web_base_url)?;
    Ok(update_desktop_auth_token(state, token).await)
}

#[tauri::command]
async fn set_desktop_auth(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    token: Option<String>,
) -> Result<bool, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    set_desktop_auth_with_guard(state.inner(), &caller_url, token).await
}

pub async fn list_installed_games_with_guard(
    state: &DesktopState,
    caller_url: &Url,
) -> Result<Vec<InstalledGameSummary>, DesktopError> {
    let (web_base_url, install_root) = {
        let cfg = state.config.read().await;
        (cfg.web_base_url.clone(), cfg.install_root.clone())
    };
    verify_caller_window_origin(caller_url, &web_base_url)?;
    let running_slugs: HashSet<String> = {
        let running = state.running_games.lock().await;
        running.keys().cloned().collect()
    };
    tokio::task::spawn_blocking(move || scan_installed_games(&install_root, &running_slugs))
        .await
        .map_err(|e| DesktopError::ProcessError(format!("Installed games scan task failed: {e}")))?
}

#[tauri::command]
async fn list_installed_games(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<Vec<InstalledGameSummary>, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    list_installed_games_with_guard(state.inner(), &caller_url).await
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

pub async fn verify_installed_game_with_guard(
    state: &DesktopState,
    caller_url: &Url,
    slug: &str,
) -> Result<InstallReceipt, DesktopError> {
    let (web_base_url, install_root) = {
        let cfg = state.config.read().await;
        (cfg.web_base_url.clone(), cfg.install_root.clone())
    };
    verify_caller_window_origin(caller_url, &web_base_url)?;
    let clean_slug = slug.trim().to_string();
    validate_slug(&clean_slug)?;

    let slug_lock = state.slug_lock(&clean_slug).await;
    let _slug_guard = slug_lock.lock().await;

    let (receipt, _, _) = tokio::task::spawn_blocking(move || {
        verify_installed_game_integrity(&install_root, &clean_slug)
    })
    .await
    .map_err(|e| DesktopError::ProcessError(format!("Integrity check task failed: {e}")))??;
    Ok(receipt)
}

#[tauri::command]
async fn verify_installed_game(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    slug: String,
) -> Result<InstallReceipt, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    verify_installed_game_with_guard(state.inner(), &caller_url, &slug).await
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

pub async fn stop_native_game_with_guard(
    state: &DesktopState,
    caller_url: &Url,
    slug: &str,
) -> Result<bool, DesktopError> {
    let web_base_url = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };
    verify_caller_window_origin(caller_url, &web_base_url)?;
    let clean_slug = slug.trim();
    validate_slug(clean_slug)?;
    run_stop(state, clean_slug).await
}

#[tauri::command]
async fn stop_native_game(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    slug: String,
) -> Result<bool, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    stop_native_game_with_guard(state.inner(), &caller_url, &slug).await
}

pub async fn get_active_sessions_with_guard(
    state: &DesktopState,
    caller_url: &Url,
) -> Result<Vec<ActiveSessionInfo>, DesktopError> {
    let web_base_url = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };
    verify_caller_window_origin(caller_url, &web_base_url)?;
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
async fn get_active_sessions(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<Vec<ActiveSessionInfo>, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    get_active_sessions_with_guard(state.inner(), &caller_url).await
}

pub async fn resolve_open_platform_target_with_guard(
    state: &DesktopState,
    caller_url: &Url,
    path: Option<&str>,
) -> Result<Option<Url>, DesktopError> {
    let web_base = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };
    verify_caller_window_origin(caller_url, &web_base)?;

    let base = Url::parse(&web_base)
        .map_err(|e| DesktopError::UnsafeUrl(format!("Invalid webBaseUrl: {e}")))?;
    let target = match path.map(str::trim).filter(|p| !p.is_empty()) {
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
        return Ok(None);
    }

    Ok(Some(target))
}

#[tauri::command]
async fn open_platform_view(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    path: Option<String>,
) -> Result<bool, DesktopError> {
    let caller_url = window.url().map_err(|e| {
        DesktopError::UnsafeUrl(format!("Failed to inspect caller WebView URL: {e}"))
    })?;
    let Some(target) =
        resolve_open_platform_target_with_guard(state.inner(), &caller_url, path.as_deref())
            .await?
    else {
        return Ok(false);
    };

    if let Some(main_window) = app.get_webview_window("main") {
        main_window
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
    use crate::installer::{dev_manifest_signing_key, ForkPlayNativeManifestV1};
    use crate::state::{ArchiveType, NativeRuntime};
    use crate::telemetry::NoopTelemetrySink;
    use ed25519_dalek::Signer;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;

    struct MockConfirmPrompt {
        allow: bool,
        calls: AtomicUsize,
        last_message: std::sync::Mutex<Option<String>>,
    }

    impl MockConfirmPrompt {
        fn new(allow: bool) -> Self {
            Self {
                allow,
                calls: AtomicUsize::new(0),
                last_message: std::sync::Mutex::new(None),
            }
        }
    }

    impl ConfirmPrompt for MockConfirmPrompt {
        fn confirm(&self, _title: &str, message: &str) -> Result<bool, DesktopError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            *self.last_message.lock().expect("lock") = Some(message.to_string());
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

        // Blocked paths (including percent-encoded, double-slash, null/malformed, port-suffixed tauri.localhost) & foreign origins
        for blocked in [
            "http://localhost:3000/api/sandbox/coral-drift/index.html",
            "http://localhost:3000/api/sandbox",
            "http://localhost:3000/API/SANDBOX/evil/index.html",
            "http://localhost:3000/api/uploads/files/evil.html",
            "http://localhost:3000/api/uploads",
            "http://localhost:3000/api",
            "http://localhost:3000/%61pi/%73andbox",
            "http://localhost:3000/%61pi/%73andbox/coral-drift/index.html",
            "http://localhost:3000/%2561pi/uploads",
            "http://localhost:3000//api//uploads",
            "http://localhost:3000//api//uploads/files/evil.html",
            "http://localhost:3000/api%00/sandbox",
            "http://localhost:3000/api/%ZZ",
            "http://tauri.localhost:9999/index.html",
            "https://tauri.localhost:3000/index.html",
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
        use axum::{routing::get, Json, Router};

        const ASSET_ID: &str = "11111111-1111-4111-8111-111111111111";
        let sha = "a".repeat(64);
        let manifest = ForkPlayNativeManifestV1 {
            v: 1,
            project_slug: "eyes-of-a-squirrel".to_string(),
            asset_id: ASSET_ID.to_string(),
            version_tag: "v0.9.0".to_string(),
            kind: "BUILD_BINARY".to_string(),
            runtime: NativeRuntime::Python,
            archive_type: ArchiveType::Zip,
            entrypoint: "squirrel_world/main.py".to_string(),
            args: vec!["--headless-check".to_string()],
            sha256: sha.clone(),
            download_url: "https://cdn.forkplay.example/squirrel.zip".to_string(),
            trust_tier: "TRUSTED_OFFICIAL".to_string(),
        };
        let manifest_payload = serde_json::to_string(&manifest).expect("canonical manifest");
        let manifest_sig = hex::encode(
            dev_manifest_signing_key()
                .sign(manifest_payload.as_bytes())
                .to_bytes(),
        );

        let app = Router::new().route(
            "/api/releases/11111111-1111-4111-8111-111111111111/access",
            get(move || {
                let sha = sha.clone();
                let payload = manifest_payload.clone();
                let sig = manifest_sig.clone();
                async move {
                    Json(serde_json::json!({
                        "assetId": ASSET_ID,
                        "projectSlug": "eyes-of-a-squirrel",
                        "versionTag": "v0.9.0",
                        "title": "Native",
                        "kind": "BUILD_BINARY",
                        "url": "https://cdn.forkplay.example/squirrel.zip",
                        "sha256": sha,
                        "trustTier": "TRUSTED_OFFICIAL",
                        "unlockStatus": "PUBLIC_FORKABLE",
                        "manifestPayload": payload,
                        "manifestSignature": sig,
                    }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempdir().expect("tempdir");
        let state = Arc::new(DesktopState::new(DesktopConfig {
            web_base_url: "http://localhost:3000".to_string(),
            api_base_url: format!("http://{addr}"),
            install_root: tmp.path().join("games"),
            auth_token: None,
        }));

        let trusted_caller =
            Url::parse("http://localhost:3000/projects/eyes-of-a-squirrel").expect("url");
        let sandbox_caller =
            Url::parse("http://localhost:3000/%61pi/%73andbox/evil/index.html").expect("url");

        // 1. Untrusted caller rejected BEFORE confirmation prompt or network is ever touched
        let allow_prompt = Arc::new(MockConfirmPrompt::new(true));
        let req = InstallGameRequest {
            slug: "eyes-of-a-squirrel".to_string(),
            asset_id: Some(ASSET_ID.to_string()),
            version: None,
            runtime: Some(NativeRuntime::Python),
            archive_type: Some(ArchiveType::Zip),
            entrypoint: Some("squirrel_world/main.py".to_string()),
            args: Some(vec![]),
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

        // Other privileged commands also reject untrusted callers
        assert_eq!(
            set_desktop_auth_with_guard(&state, &sandbox_caller, Some("tok".to_string()))
                .await
                .expect_err("set_desktop_auth must reject untrusted caller")
                .code(),
            "UNSAFE_URL"
        );
        assert_eq!(
            verify_installed_game_with_guard(&state, &sandbox_caller, "eyes-of-a-squirrel")
                .await
                .expect_err("verify_installed_game must reject untrusted caller")
                .code(),
            "UNSAFE_URL"
        );
        assert_eq!(
            stop_native_game_with_guard(&state, &sandbox_caller, "eyes-of-a-squirrel")
                .await
                .expect_err("stop_native_game must reject untrusted caller")
                .code(),
            "UNSAFE_URL"
        );

        // 2. Denied user confirmation runs AFTER verifying manifest, displays full verified params, and aborts
        let deny_prompt = Arc::new(MockConfirmPrompt::new(false));
        let install_denied =
            install_native_game_with_guard(&state, &trusted_caller, deny_prompt.clone(), req)
                .await
                .expect_err("denied confirmation must abort install");
        assert_eq!(install_denied.code(), "PROJECT_BLOCKED");
        assert_eq!(deny_prompt.calls.load(Ordering::SeqCst), 1);
        let msg = deny_prompt
            .last_message
            .lock()
            .expect("lock")
            .clone()
            .expect("prompt message recorded");
        for expected_part in [
            "eyes-of-a-squirrel",
            ASSET_ID,
            "TRUSTED_OFFICIAL",
            "PYTHON",
            "squirrel_world/main.py",
            "--headless-check",
            &"a".repeat(64),
            "cdn.forkplay.example",
        ] {
            assert!(
                msg.contains(expected_part),
                "Confirmation prompt missing '{expected_part}': {msg}"
            );
        }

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

        server_task.abort();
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

    #[tokio::test]
    async fn read_and_navigation_ipc_commands_reject_unauthorized_caller_origins() {
        let tmp = tempdir().expect("tempdir");
        let state = DesktopState::new(DesktopConfig {
            web_base_url: "https://forkplay.app".to_string(),
            api_base_url: "https://api.forkplay.app".to_string(),
            install_root: tmp.path().join("games"),
            auth_token: None,
        });

        let trusted_local = Url::parse("tauri://localhost/index.html").expect("trusted local");
        let trusted_web =
            Url::parse("https://forkplay.app/projects/coral-drift").expect("trusted web");

        for untrusted_str in [
            "https://evil.forkplay.app/",
            "https://forkplay.app/api/sandbox/evil/index.html",
            "https://forkplay.app/%61pi/uploads/files/evil.html",
            "http://localhost:3000/",
            "https://attacker.example/",
        ] {
            let untrusted = Url::parse(untrusted_str).expect("untrusted url");
            assert_eq!(
                check_platform_online_with_guard(&state, &untrusted)
                    .await
                    .expect_err("check_platform_online must reject untrusted origin")
                    .code(),
                "UNSAFE_URL"
            );
            assert_eq!(
                get_desktop_status_with_guard(&state, &untrusted)
                    .await
                    .expect_err("get_desktop_status must reject untrusted origin")
                    .code(),
                "UNSAFE_URL"
            );
            assert_eq!(
                list_installed_games_with_guard(&state, &untrusted)
                    .await
                    .expect_err("list_installed_games must reject untrusted origin")
                    .code(),
                "UNSAFE_URL"
            );
            assert_eq!(
                get_active_sessions_with_guard(&state, &untrusted)
                    .await
                    .expect_err("get_active_sessions must reject untrusted origin")
                    .code(),
                "UNSAFE_URL"
            );
            assert_eq!(
                resolve_open_platform_target_with_guard(&state, &untrusted, Some("/"))
                    .await
                    .expect_err("open_platform_view must reject untrusted origin")
                    .code(),
                "UNSAFE_URL"
            );
        }

        // Authorized local bundled UI and explicit platform origin pass origin verification
        assert!(list_installed_games_with_guard(&state, &trusted_local)
            .await
            .expect("trusted local list_installed_games")
            .is_empty());
        assert!(get_active_sessions_with_guard(&state, &trusted_web)
            .await
            .expect("trusted web get_active_sessions")
            .is_empty());
        let status = get_desktop_status_with_guard(&state, &trusted_local)
            .await
            .expect("trusted local get_desktop_status");
        assert_eq!(status.installed_count, 0);
        assert_eq!(status.active_session_count, 0);

        // Even authorized caller cannot navigate to /api/sandbox via open_platform_view
        assert_eq!(
            resolve_open_platform_target_with_guard(&state, &trusted_local, Some("/api/sandbox/a"))
                .await
                .expect_err("sandbox navigation must still be blocked")
                .code(),
            "UNSAFE_URL"
        );
    }
}
