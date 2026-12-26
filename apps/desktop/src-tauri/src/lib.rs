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
    verify_installed_game_integrity, InstallGameRequest,
};
use crate::launcher::{
    launch_native_game as run_launch, stop_native_game as run_stop, LaunchOptions,
};
use crate::state::{
    ActiveSessionInfo, DesktopConfig, DesktopState, DesktopStatus, GameExitedEvent, InstallReceipt,
    InstalledGameSummary, PlaytimeUpdateEvent,
};
use crate::telemetry::{TelemetryEventSink, TelemetryIntervals};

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

pub async fn probe_url_online(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Ok(client) = reqwest::Client::builder()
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

#[tauri::command]
async fn check_platform_online(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<bool, DesktopError> {
    let web_url = {
        let cfg = state.config.read().await;
        cfg.web_base_url.clone()
    };
    Ok(probe_url_online(&web_url).await)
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
    let platform_online = probe_url_online(&web_base_url).await;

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
async fn set_desktop_auth(
    state: tauri::State<'_, Arc<DesktopState>>,
    token: Option<String>,
    api_base_url: Option<String>,
) -> Result<bool, DesktopError> {
    let mut cfg = state.config.write().await;
    if let Some(api_url) = api_base_url.filter(|s| !s.trim().is_empty()) {
        let parsed = Url::parse(api_url.trim())
            .map_err(|e| DesktopError::UnsafeUrl(format!("Invalid apiBaseUrl: {e}")))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(DesktopError::UnsafeUrl(
                "apiBaseUrl must use http or https".to_string(),
            ));
        }
        cfg.api_base_url = parsed.to_string().trim_end_matches('/').to_string();
    }
    cfg.auth_token = token.and_then(|t| {
        let trimmed = t.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    });
    Ok(cfg.auth_token.is_some())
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
    state: tauri::State<'_, Arc<DesktopState>>,
    request: InstallGameRequest,
) -> Result<InstallReceipt, DesktopError> {
    let (api_base_url, install_root, auth_token) = {
        let cfg = state.config.read().await;
        (
            cfg.api_base_url.clone(),
            cfg.install_root.clone(),
            cfg.auth_token.clone(),
        )
    };
    run_install(request, &api_base_url, &install_root, auth_token.as_deref()).await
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
    state: tauri::State<'_, Arc<DesktopState>>,
    slug: String,
    extra_args: Option<Vec<String>>,
) -> Result<ActiveSessionInfo, DesktopError> {
    let sink = Arc::new(TauriTelemetrySink { app });
    run_launch(
        state.inner().clone(),
        LaunchOptions {
            slug,
            extra_args: extra_args.unwrap_or_default(),
        },
        sink,
        TelemetryIntervals::default(),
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

    if !probe_url_online(target.as_str()).await {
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
    let state = Arc::new(DesktopState::new(DesktopConfig::default_from_env()));
    let state_for_exit = state.clone();

    let app = tauri::Builder::default()
        .manage(state)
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
        .setup(|app| {
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state_ref = handle.state::<Arc<DesktopState>>();
                let web_url = {
                    let cfg = state_ref.config.read().await;
                    cfg.web_base_url.clone()
                };
                if probe_url_online(&web_url).await {
                    if let (Ok(parsed), Some(win)) =
                        (Url::parse(&web_url), handle.get_webview_window("main"))
                    {
                        let _ = win.navigate(parsed);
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
