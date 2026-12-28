use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex};
use url::Url;

use crate::error::DesktopError;
use crate::installer::build_ssrf_safe_client;
use crate::state::{
    ActiveSessionInfo, DesktopState, GameExitedEvent, ManagedChild, PlaytimeUpdateEvent,
    ProcessTreeGuard, ZeroizingToken,
};

pub const DESKTOP_CLIENT_VERSION: &str = "forkplay-desktop/0.1.0";

#[derive(Debug, Clone, Copy)]
pub struct TelemetryIntervals {
    pub poll_interval: Duration,
    pub heartbeat_interval: Duration,
    pub min_flush_seconds: u64,
}

impl Default for TelemetryIntervals {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(1),
            heartbeat_interval: Duration::from_secs(30),
            min_flush_seconds: 10,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartSessionResponse {
    pub session_id: Option<String>,
    pub session_token: ZeroizingToken,
    pub heartbeat_interval_seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatResponse {
    pub duration_seconds: u64,
    pub accepted_delta_seconds: u64,
    pub verified: bool,
    pub project_verified_playtime_seconds: Option<u64>,
}

pub trait TelemetryEventSink: Send + Sync + 'static {
    fn emit_playtime_update(&self, event: PlaytimeUpdateEvent);
    fn emit_game_exited(&self, event: GameExitedEvent);
}

#[derive(Default)]
pub struct NoopTelemetrySink;

impl TelemetryEventSink for NoopTelemetrySink {
    fn emit_playtime_update(&self, _event: PlaytimeUpdateEvent) {}
    fn emit_game_exited(&self, _event: GameExitedEvent) {}
}

pub async fn start_remote_session(
    client: &reqwest::Client,
    api_base: &Url,
    project_slug: &str,
    auth_token: Option<&str>,
) -> Result<StartSessionResponse, DesktopError> {
    let url = api_base
        .join("/api/telemetry/sessions/start")
        .map_err(|e| DesktopError::UnsafeUrl(e.to_string()))?;

    let mut req = client.post(url).json(&serde_json::json!({
        "projectSlug": project_slug,
        "clientVersion": DESKTOP_CLIENT_VERSION,
    }));
    if let Some(token) = auth_token.filter(|t| !t.trim().is_empty()) {
        req = req.bearer_auth(token.trim());
    }

    let resp = req.send().await?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(DesktopError::NetworkError(format!(
            "Telemetry start failed ({status}): {body}"
        )));
    }
    Ok(resp.json::<StartSessionResponse>().await?)
}

pub async fn send_remote_heartbeat(
    client: &reqwest::Client,
    api_base: &Url,
    session_token: &str,
    auth_token: Option<&str>,
) -> Result<HeartbeatResponse, DesktopError> {
    let url = api_base
        .join("/api/telemetry/sessions/heartbeat")
        .map_err(|e| DesktopError::UnsafeUrl(e.to_string()))?;

    let mut req = client.post(url).json(&serde_json::json!({
        "sessionToken": session_token,
    }));
    if let Some(token) = auth_token.filter(|t| !t.trim().is_empty()) {
        req = req.bearer_auth(token.trim());
    }

    let resp = req.send().await?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(DesktopError::NetworkError(format!(
            "Telemetry heartbeat failed ({status}): {body}"
        )));
    }
    Ok(resp.json::<HeartbeatResponse>().await?)
}

#[allow(clippy::too_many_arguments)]
pub async fn monitor_child_and_telemetry(
    state: Arc<DesktopState>,
    slug: String,
    mut child: ManagedChild,
    session_info: Arc<Mutex<ActiveSessionInfo>>,
    tree_guard: Arc<Mutex<Option<ProcessTreeGuard>>>,
    mut stop_rx: watch::Receiver<bool>,
    api_base_url: String,
    auth_token: Option<ZeroizingToken>,
    remote_session: Option<StartSessionResponse>,
    intervals: TelemetryIntervals,
    sink: Arc<dyn TelemetryEventSink>,
) {
    let started = Instant::now();
    let mut last_heartbeat_at = Instant::now();
    let mut last_heartbeat_elapsed_secs: u64 = 0;

    let api_url = Url::parse(api_base_url.trim()).ok();
    let client = api_url
        .as_ref()
        .and_then(|u| build_ssrf_safe_client(u).ok());

    let mut exit_code: Option<i32> = None;

    loop {
        if *stop_rx.borrow() {
            {
                let mut guard = tree_guard.lock().await;
                if let Some(mut g) = guard.take() {
                    g.terminate_tree();
                }
            }
            if let Ok(code) = child.kill_and_wait().await {
                exit_code = code;
            }
            break;
        }

        match child.try_wait() {
            Ok(Some(code)) => {
                exit_code = code;
                break;
            }
            Ok(None) => {}
            Err(_) => {
                break;
            }
        }

        let elapsed_secs = started.elapsed().as_secs();
        {
            let mut info = session_info.lock().await;
            info.elapsed_seconds = elapsed_secs;
        }

        if last_heartbeat_at.elapsed() >= intervals.heartbeat_interval {
            last_heartbeat_at = Instant::now();
            let mut verified_total: Option<u64> = None;
            let mut heartbeat_succeeded = false;

            if let (Some(session), Some(c), Some(base)) =
                (remote_session.as_ref(), client.as_ref(), api_url.as_ref())
            {
                if let Ok(hb) =
                    send_remote_heartbeat(c, base, &session.session_token, auth_token.as_deref())
                        .await
                {
                    verified_total = Some(hb.duration_seconds);
                    last_heartbeat_elapsed_secs = elapsed_secs;
                    heartbeat_succeeded = true;
                }
            }

            let update_event = {
                let mut info = session_info.lock().await;
                if heartbeat_succeeded {
                    info.heartbeats_sent += 1;
                }
                if let Some(v) = verified_total {
                    info.verified_playtime_seconds = v;
                }
                PlaytimeUpdateEvent {
                    slug: slug.clone(),
                    session_id: info.session_id.clone(),
                    elapsed_seconds: elapsed_secs,
                    heartbeats_sent: info.heartbeats_sent,
                    verified_playtime_seconds: info.verified_playtime_seconds,
                }
            };
            sink.emit_playtime_update(update_event);
        }

        tokio::select! {
            _ = tokio::time::sleep(intervals.poll_interval) => {}
            _ = stop_rx.changed() => {}
        }
    }

    let total_elapsed = started.elapsed().as_secs();

    // Terminate the child process tree BEFORE final telemetry flush to avoid PID-reuse races
    {
        let mut guard = tree_guard.lock().await;
        if let Some(mut g) = guard.take() {
            g.terminate_tree();
        }
    }

    // Final flush on exit if elapsed >= min_flush_seconds (default 10s) and un-flushed time exists
    if total_elapsed >= intervals.min_flush_seconds && total_elapsed > last_heartbeat_elapsed_secs {
        if let (Some(session), Some(c), Some(base)) =
            (remote_session.as_ref(), client.as_ref(), api_url.as_ref())
        {
            if let Ok(hb) =
                send_remote_heartbeat(c, base, &session.session_token, auth_token.as_deref()).await
            {
                let mut info = session_info.lock().await;
                info.heartbeats_sent += 1;
                info.verified_playtime_seconds = hb.duration_seconds;
            }
        }
    }

    {
        let mut running = state.running_games.lock().await;
        running.remove(&slug);
    }

    let final_event = {
        let mut info = session_info.lock().await;
        info.elapsed_seconds = total_elapsed;
        GameExitedEvent {
            slug: slug.clone(),
            session_id: info.session_id.clone(),
            exit_code,
            elapsed_seconds: total_elapsed,
            heartbeats_sent: info.heartbeats_sent,
            verified_playtime_seconds: info.verified_playtime_seconds,
        }
    };
    sink.emit_game_exited(final_event);
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::State, routing::post, Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Mutex as TokioMutex;

    #[derive(Clone)]
    struct MockTelemetryServerState {
        starts: Arc<AtomicUsize>,
        heartbeats: Arc<AtomicUsize>,
        last_auth: Arc<TokioMutex<Option<String>>>,
        total_duration: Arc<AtomicUsize>,
    }

    #[derive(Default)]
    struct RecordingSink {
        updates: TokioMutex<Vec<PlaytimeUpdateEvent>>,
        exits: TokioMutex<Vec<GameExitedEvent>>,
    }

    impl TelemetryEventSink for RecordingSink {
        fn emit_playtime_update(&self, event: PlaytimeUpdateEvent) {
            if let Ok(mut guard) = self.updates.try_lock() {
                guard.push(event);
            }
        }
        fn emit_game_exited(&self, event: GameExitedEvent) {
            if let Ok(mut guard) = self.exits.try_lock() {
                guard.push(event);
            }
        }
    }

    #[tokio::test]
    async fn telemetry_sends_start_heartbeats_while_alive_and_final_flush_on_exit() {
        let server_state = MockTelemetryServerState {
            starts: Arc::new(AtomicUsize::new(0)),
            heartbeats: Arc::new(AtomicUsize::new(0)),
            last_auth: Arc::new(TokioMutex::new(None)),
            total_duration: Arc::new(AtomicUsize::new(0)),
        };

        let app =
            Router::new()
                .route(
                    "/api/telemetry/sessions/start",
                    post(
                        |State(st): State<MockTelemetryServerState>,
                         headers: axum::http::HeaderMap| async move {
                            st.starts.fetch_add(1, Ordering::SeqCst);
                            if let Some(auth) = headers.get(axum::http::header::AUTHORIZATION) {
                                *st.last_auth.lock().await =
                                    auth.to_str().ok().map(ToString::to_string);
                            }
                            Json(serde_json::json!({
                                "sessionId": "sess-123",
                                "sessionToken": "tok-abc-123456",
                                "heartbeatIntervalSeconds": 30
                            }))
                        },
                    ),
                )
                .route(
                    "/api/telemetry/sessions/heartbeat",
                    post(|State(st): State<MockTelemetryServerState>| async move {
                        st.heartbeats.fetch_add(1, Ordering::SeqCst);
                        let total = st.total_duration.fetch_add(15, Ordering::SeqCst) + 15;
                        Json(serde_json::json!({
                            "durationSeconds": total,
                            "acceptedDeltaSeconds": 15,
                            "verified": true,
                            "projectVerifiedPlaytimeSeconds": total
                        }))
                    }),
                )
                .with_state(server_state.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let api_base_str = format!("http://{addr}");
        let api_base = Url::parse(&api_base_str).expect("url");
        let client = build_ssrf_safe_client(&api_base).expect("client");

        let started =
            start_remote_session(&client, &api_base, "eyes-of-a-squirrel", Some("bearer-xyz"))
                .await
                .expect("start session");
        assert_eq!(server_state.starts.load(Ordering::SeqCst), 1);
        assert_eq!(
            server_state.last_auth.lock().await.as_deref(),
            Some("Bearer bearer-xyz")
        );

        // Spawn a real Python child process that lives ~1.2s
        let mut cmd = tokio::process::Command::new("python");
        cmd.args(["-c", "import time; time.sleep(1.2)"]);
        let child = cmd.spawn().expect("spawn python child");

        let desktop_state = Arc::new(DesktopState::new(
            crate::state::DesktopConfig::default_from_env(),
        ));
        let session_info = Arc::new(Mutex::new(ActiveSessionInfo {
            slug: "eyes-of-a-squirrel".to_string(),
            runtime: crate::state::NativeRuntime::Python,
            pid: child.id(),
            session_id: started.session_id.clone(),
            started_at: crate::state::now_iso8601(),
            elapsed_seconds: 0,
            heartbeats_sent: 0,
            verified_playtime_seconds: 0,
        }));
        let tree_guard = Arc::new(Mutex::new(ProcessTreeGuard::attach_child(&child).ok()));
        let (_tx, rx) = watch::channel(false);
        let sink = Arc::new(RecordingSink::default());

        monitor_child_and_telemetry(
            desktop_state.clone(),
            "eyes-of-a-squirrel".to_string(),
            child.into(),
            session_info.clone(),
            tree_guard,
            rx,
            api_base_str,
            Some(ZeroizingToken::new("bearer-xyz")),
            Some(started),
            TelemetryIntervals {
                poll_interval: Duration::from_millis(100),
                heartbeat_interval: Duration::from_millis(450),
                min_flush_seconds: 1,
            },
            sink.clone(),
        )
        .await;

        let hb_count = server_state.heartbeats.load(Ordering::SeqCst);
        assert!(
            hb_count >= 2,
            "expected at least 2 heartbeats (periodic + final flush), got {hb_count}"
        );
        let exits = sink.exits.lock().await;
        assert_eq!(exits.len(), 1);
        assert_eq!(exits[0].slug, "eyes-of-a-squirrel");
        assert_eq!(exits[0].exit_code, Some(0));

        // Ensure no heartbeats arrive after process exited
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(server_state.heartbeats.load(Ordering::SeqCst), hb_count);

        server_handle.abort();
    }

    #[tokio::test]
    async fn heartbeats_sent_does_not_increment_on_non_2xx_responses() {
        let heartbeat_attempts = Arc::new(AtomicUsize::new(0));
        let attempts_clone = heartbeat_attempts.clone();

        let app = Router::new().route(
            "/api/telemetry/sessions/heartbeat",
            post(move || {
                let attempts = attempts_clone.clone();
                async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    (
                        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                        Json(serde_json::json!({ "error": "upstream failure" })),
                    )
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let api_base_str = format!("http://{addr}");

        let mut cmd = tokio::process::Command::new("python");
        cmd.args(["-c", "import time; time.sleep(0.8)"]);
        let child = cmd.spawn().expect("spawn python child");

        let desktop_state = Arc::new(DesktopState::new(
            crate::state::DesktopConfig::default_from_env(),
        ));
        let session_info = Arc::new(Mutex::new(ActiveSessionInfo {
            slug: "eyes-of-a-squirrel".to_string(),
            runtime: crate::state::NativeRuntime::Python,
            pid: child.id(),
            session_id: Some("sess-err".to_string()),
            started_at: crate::state::now_iso8601(),
            elapsed_seconds: 0,
            heartbeats_sent: 0,
            verified_playtime_seconds: 0,
        }));
        let tree_guard = Arc::new(Mutex::new(ProcessTreeGuard::attach_child(&child).ok()));
        let (_tx, rx) = watch::channel(false);
        let sink = Arc::new(RecordingSink::default());

        monitor_child_and_telemetry(
            desktop_state,
            "eyes-of-a-squirrel".to_string(),
            child.into(),
            session_info.clone(),
            tree_guard,
            rx,
            api_base_str,
            Some(ZeroizingToken::new("bearer-xyz")),
            Some(StartSessionResponse {
                session_id: Some("sess-err".to_string()),
                session_token: ZeroizingToken::new("tok-err-123"),
                heartbeat_interval_seconds: Some(1),
            }),
            TelemetryIntervals {
                poll_interval: Duration::from_millis(50),
                heartbeat_interval: Duration::from_millis(200),
                min_flush_seconds: 1,
            },
            sink.clone(),
        )
        .await;

        assert!(
            heartbeat_attempts.load(Ordering::SeqCst) >= 1,
            "expected at least one failed heartbeat attempt"
        );
        assert_eq!(
            session_info.lock().await.heartbeats_sent,
            0,
            "heartbeats_sent must remain 0 when server returns non-2xx"
        );
        let updates = sink.updates.lock().await;
        assert!(updates.iter().all(|u| u.heartbeats_sent == 0));
        let exits = sink.exits.lock().await;
        assert_eq!(exits.len(), 1);
        assert_eq!(exits[0].heartbeats_sent, 0);

        server_handle.abort();
    }

    #[tokio::test]
    async fn monitor_exits_and_releases_running_games_when_child_is_killed_externally() {
        let mut cmd = tokio::process::Command::new("python");
        cmd.args(["-c", "import time; time.sleep(10)"]);
        #[cfg(unix)]
        // SAFETY: pre_exec runs in the forked child before exec; setpgid(0, 0) is async-signal-safe.
        unsafe {
            cmd.pre_exec(|| {
                extern "C" {
                    fn setpgid(pid: i32, pgid: i32) -> i32;
                }
                if setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn().expect("spawn python child");
        let pid = child.id();

        let desktop_state = Arc::new(DesktopState::new(
            crate::state::DesktopConfig::default_from_env(),
        ));
        let session_info = Arc::new(Mutex::new(ActiveSessionInfo {
            slug: "killed-child-game".to_string(),
            runtime: crate::state::NativeRuntime::Python,
            pid,
            session_id: None,
            started_at: crate::state::now_iso8601(),
            elapsed_seconds: 0,
            heartbeats_sent: 0,
            verified_playtime_seconds: 0,
        }));
        let tree_guard = Arc::new(Mutex::new(ProcessTreeGuard::attach_child(&child).ok()));
        let (stop_tx, stop_rx) = watch::channel(false);

        {
            let mut running = desktop_state.running_games.lock().await;
            running.insert(
                "killed-child-game".to_string(),
                crate::state::RunningGameEntry {
                    session: session_info.clone(),
                    stop_tx,
                    tree_guard: tree_guard.clone(),
                },
            );
        }

        let sink = Arc::new(RecordingSink::default());
        let monitor_handle = tokio::spawn(monitor_child_and_telemetry(
            desktop_state.clone(),
            "killed-child-game".to_string(),
            child.into(),
            session_info,
            tree_guard.clone(),
            stop_rx,
            "http://127.0.0.1:1".to_string(),
            None,
            None,
            TelemetryIntervals {
                poll_interval: Duration::from_millis(25),
                heartbeat_interval: Duration::from_secs(30),
                min_flush_seconds: 60,
            },
            sink.clone(),
        ));

        // Kill the child via ProcessTreeGuard without signalling stop_rx,
        // so monitor_child_and_telemetry must observe termination via try_wait()
        // (including signal termination on Unix where ExitStatus::code() is None).
        tokio::time::sleep(Duration::from_millis(100)).await;
        if let Some(mut g) = tree_guard.lock().await.take() {
            g.terminate_tree();
        }

        tokio::time::timeout(Duration::from_secs(3), monitor_handle)
            .await
            .expect("monitor_child_and_telemetry must exit promptly after child termination")
            .expect("monitor task should not panic");

        assert!(
            desktop_state.running_games.lock().await.is_empty(),
            "running_games slot must be released when child is killed"
        );
        let exits = sink.exits.lock().await;
        assert_eq!(exits.len(), 1);
        assert_eq!(exits[0].slug, "killed-child-game");
        #[cfg(unix)]
        assert!(exits[0].exit_code.is_none());
    }
}
