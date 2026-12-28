use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::process::Command;
use tokio::sync::{watch, Mutex};
use url::Url;

use crate::error::DesktopError;
use crate::installer::{
    build_ssrf_safe_client, read_install_receipt, validate_cli_args,
    validate_entrypoint_for_runtime, verify_installed_game_integrity,
};
use crate::state::{
    now_iso8601, ActiveSessionInfo, DesktopState, NativeRuntime, ProcessTreeGuard, RunningGameEntry,
};
use crate::telemetry::{
    monitor_child_and_telemetry, start_remote_session, TelemetryEventSink, TelemetryIntervals,
};

const SAFE_OS_ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "PROGRAMDATA",
    "ALLUSERSPROFILE",
    "WINDIR",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "DISPLAY",
    "WAYLAND_DISPLAY",
];

pub fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
        path.to_path_buf()
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

fn populate_safe_env(cmd: &mut Command, slug: &str, runtime: NativeRuntime) {
    cmd.env_clear();
    for key in SAFE_OS_ENV_ALLOWLIST {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
    if runtime == NativeRuntime::Python {
        cmd.env("PYTHONNOUSERSITE", "1");
        cmd.env("PYTHONUTF8", "1");
        cmd.env("PYTHONDONTWRITEBYTECODE", "1");
    }
    cmd.env("FORKPLAY_PROJECT_SLUG", slug);
    cmd.env("FORKPLAY_RUNTIME", runtime.as_str());
}

fn find_executables_in_path(names: &[&str]) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let Some(path_var) = std::env::var_os("PATH") else {
        return found;
    };
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            #[cfg(windows)]
            let candidate_names = [format!("{name}.exe"), (*name).to_string()];
            #[cfg(not(windows))]
            let candidate_names = [(*name).to_string()];

            for file_name in candidate_names {
                let candidate = dir.join(&file_name);
                if candidate.is_file() {
                    if let Ok(canon) = std::fs::canonicalize(&candidate) {
                        found.push(strip_windows_verbatim_prefix(&canon));
                    } else if candidate.is_absolute() {
                        found.push(candidate);
                    }
                }
            }
        }
    }
    found
}

async fn check_python3_version(bin: &Path, prefix_args: &[&str]) -> bool {
    let mut probe = Command::new(bin);
    probe.env_clear();
    for key in SAFE_OS_ENV_ALLOWLIST {
        if let Ok(val) = std::env::var(key) {
            probe.env(key, val);
        }
    }
    for arg in prefix_args {
        probe.arg(arg);
    }
    probe.arg("--version");
    probe.stdin(Stdio::null());
    probe.stdout(Stdio::piped());
    probe.stderr(Stdio::piped());

    let Ok(output) = probe.output().await else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    stdout.trim().starts_with("Python 3.") || stderr.trim().starts_with("Python 3.")
}

pub async fn resolve_python_command() -> Result<PathBuf, DesktopError> {
    for candidate in find_executables_in_path(&["python3", "python"]) {
        if check_python3_version(&candidate, &[]).await {
            return Ok(candidate);
        }
    }

    #[cfg(windows)]
    for py_launcher in find_executables_in_path(&["py"]) {
        if check_python3_version(&py_launcher, &["-3"]).await {
            let mut probe = Command::new(&py_launcher);
            probe.env_clear();
            for key in SAFE_OS_ENV_ALLOWLIST {
                if let Ok(val) = std::env::var(key) {
                    probe.env(key, val);
                }
            }
            probe.args(["-3", "-I", "-c", "import sys; print(sys.executable)"]);
            probe.stdin(Stdio::null());
            probe.stdout(Stdio::piped());
            probe.stderr(Stdio::null());
            if let Ok(output) = probe.output().await {
                if output.status.success() {
                    let exe_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    let exe_path = PathBuf::from(&exe_str);
                    if exe_path.is_absolute()
                        && exe_path.is_file()
                        && check_python3_version(&exe_path, &[]).await
                    {
                        return Ok(strip_windows_verbatim_prefix(&exe_path));
                    }
                }
            }
        }
    }

    Err(DesktopError::ProcessError(
        "Absolute Python 3 runtime not found on PATH (tried python3, python, py -3)".to_string(),
    ))
}

fn is_safe_flag_name(flag: &str) -> bool {
    let mut chars = flag.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && flag.len() <= 48
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn is_safe_value_token(val: &str) -> bool {
    !val.is_empty()
        && val.len() <= 128
        && !val.starts_with('/')
        && !val.contains("..")
        && val.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'+' | b'-')
        })
}

pub fn validate_launch_extra_args(
    extra_args: &[String],
    receipt_args_count: usize,
) -> Result<Vec<String>, DesktopError> {
    if receipt_args_count.saturating_add(extra_args.len()) > 16 {
        return Err(DesktopError::InvalidArgument(
            "Total launch CLI arguments exceed maximum (16)".to_string(),
        ));
    }
    let cleaned = validate_cli_args(extra_args)?;
    for arg in &cleaned {
        if let Some(rest) = arg.strip_prefix("--") {
            let valid_long = match rest.split_once('=') {
                Some((flag, val)) => is_safe_flag_name(flag) && is_safe_value_token(val),
                None => is_safe_flag_name(rest),
            };
            if !valid_long {
                return Err(DesktopError::InvalidArgument(format!(
                    "Disallowed launch flag '{arg}'"
                )));
            }
        } else if arg.starts_with('-') {
            return Err(DesktopError::InvalidArgument(format!(
                "Short flags are forbidden in launch extraArgs: '{arg}'"
            )));
        } else if !is_safe_value_token(arg) {
            return Err(DesktopError::InvalidArgument(format!(
                "Disallowed value in launch extraArgs: '{arg}'"
            )));
        }
    }
    Ok(cleaned)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchOptions {
    pub slug: String,
    #[serde(default)]
    pub extra_args: Vec<String>,
}

pub async fn launch_native_game(
    state: Arc<DesktopState>,
    options: LaunchOptions,
    sink: Arc<dyn TelemetryEventSink>,
    intervals: TelemetryIntervals,
) -> Result<ActiveSessionInfo, DesktopError> {
    let slug = options.slug.trim().to_string();
    let slug_lock = state.slug_lock(&slug).await;
    let _slug_guard = slug_lock.lock().await;

    {
        let running = state.running_games.lock().await;
        if running.contains_key(&slug) {
            return Err(DesktopError::AlreadyRunning(slug));
        }
    }

    let (install_root, api_base_url, auth_token) = {
        let cfg = state.config.read().await;
        (
            cfg.install_root.clone(),
            cfg.api_base_url.clone(),
            cfg.auth_token.clone(),
        )
    };

    let initial_receipt = read_install_receipt(&install_root, &slug)?;
    let receipt_args = validate_cli_args(&initial_receipt.args)?;
    let extra_args = validate_launch_extra_args(&options.extra_args, receipt_args.len())?;

    // Resolve and validate Python 3 binary BEFORE final integrity verification & spawn
    let resolved_python_bin = if initial_receipt.runtime == NativeRuntime::Python {
        Some(resolve_python_command().await?)
    } else {
        None
    };

    // Mandatory full-manifest integrity & entrypoint verification immediately before spawn()
    let (receipt, canonical_dir, canonical_entry) =
        verify_installed_game_integrity(&install_root, &slug)?;
    let _ = validate_entrypoint_for_runtime(&receipt.entrypoint, receipt.runtime)?;
    let final_receipt_args = validate_cli_args(&receipt.args)?;
    let final_extra_args = validate_launch_extra_args(&extra_args, final_receipt_args.len())?;

    let clean_dir = strip_windows_verbatim_prefix(&canonical_dir);
    let clean_entry = strip_windows_verbatim_prefix(&canonical_entry);

    let mut merged_args = final_receipt_args;
    merged_args.extend(final_extra_args);

    let mut cmd = match receipt.runtime {
        NativeRuntime::Python => {
            let py_bin = resolved_python_bin.ok_or_else(|| {
                DesktopError::ProcessError("Resolved Python binary missing".to_string())
            })?;
            let mut c = Command::new(py_bin);
            c.arg("-I");
            c.arg("-B");
            c.arg(&clean_entry);
            c.args(&merged_args);
            c
        }
        NativeRuntime::RustBin | NativeRuntime::CppBin | NativeRuntime::Godot => {
            let mut c = Command::new(&clean_entry);
            c.args(&merged_args);
            c
        }
    };

    populate_safe_env(&mut cmd, &slug, receipt.runtime);
    cmd.current_dir(&clean_dir);
    cmd.kill_on_drop(true);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());

    let child = cmd
        .spawn()
        .map_err(|e| DesktopError::ProcessError(format!("Failed to spawn '{slug}': {e}")))?;

    let tree_guard = ProcessTreeGuard::attach_child(&child).map_err(|e| {
        DesktopError::ProcessError(format!("Failed to attach process tree guard: {e}"))
    })?;
    let pid = tree_guard.pid();

    let remote_session = if let Ok(api_base) = Url::parse(api_base_url.trim()) {
        if let Ok(client) = build_ssrf_safe_client(&api_base) {
            start_remote_session(&client, &api_base, &slug, auth_token.as_deref())
                .await
                .ok()
        } else {
            None
        }
    } else {
        None
    };

    let info = ActiveSessionInfo {
        slug: slug.clone(),
        runtime: receipt.runtime,
        pid,
        session_id: remote_session.as_ref().and_then(|s| s.session_id.clone()),
        started_at: now_iso8601(),
        elapsed_seconds: 0,
        heartbeats_sent: 0,
        verified_playtime_seconds: 0,
    };

    let session_arc = Arc::new(Mutex::new(info.clone()));
    let tree_arc = Arc::new(Mutex::new(Some(tree_guard)));
    let (stop_tx, stop_rx) = watch::channel(false);

    {
        let mut running = state.running_games.lock().await;
        if running.contains_key(&slug) {
            if let Some(mut g) = tree_arc.lock().await.take() {
                g.terminate_tree();
            }
            return Err(DesktopError::AlreadyRunning(slug));
        }
        running.insert(
            slug.clone(),
            RunningGameEntry {
                session: session_arc.clone(),
                stop_tx,
                tree_guard: tree_arc.clone(),
            },
        );
    }

    tokio::spawn(monitor_child_and_telemetry(
        state,
        slug,
        child,
        session_arc,
        tree_arc,
        stop_rx,
        api_base_url,
        auth_token,
        remote_session,
        intervals,
        sink,
    ));

    Ok(info)
}

pub async fn stop_native_game(state: &DesktopState, slug: &str) -> Result<bool, DesktopError> {
    let entry_stop = {
        let running = state.running_games.lock().await;
        running
            .get(slug)
            .map(|entry| (entry.stop_tx.clone(), entry.tree_guard.clone()))
    };

    let Some((stop_tx, tree_guard)) = entry_stop else {
        return Ok(false);
    };

    let _ = stop_tx.send(true);
    {
        let mut guard = tree_guard.lock().await;
        if let Some(mut g) = guard.take() {
            g.terminate_tree();
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::installer::{
        extract_zip_safe, sha256_file_hex, write_authenticated_install_receipt,
    };
    use crate::state::{ArchiveType, DesktopConfig, InstallReceipt};
    use crate::telemetry::NoopTelemetrySink;
    use std::fs;
    use tempfile::tempdir;

    fn squirrel_zip_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("api")
            .join("assets")
            .join("eyes-of-a-squirrel-native")
            .join("eyes-of-a-squirrel-native-v0.9.0.zip")
    }

    fn install_squirrel_locally(install_root: &Path) -> InstallReceipt {
        let zip_path = squirrel_zip_path();
        assert!(
            zip_path.is_file(),
            "Expected native bundle at {}",
            zip_path.display()
        );
        let zip_sha = sha256_file_hex(&zip_path).expect("zip sha");
        let game_dir = install_root.join("eyes-of-a-squirrel");
        extract_zip_safe(&zip_path, &game_dir).expect("extract squirrel zip");
        let entry_sha =
            sha256_file_hex(&game_dir.join("squirrel_world/main.py")).expect("entry sha");

        let receipt = InstallReceipt {
            slug: "eyes-of-a-squirrel".to_string(),
            asset_id: Some("seed-asset".to_string()),
            version: "v0.9.0".to_string(),
            runtime: NativeRuntime::Python,
            archive_type: ArchiveType::Zip,
            sha256: zip_sha,
            entrypoint: "squirrel_world/main.py".to_string(),
            entrypoint_sha256: entry_sha,
            args: vec![],
            installed_at: now_iso8601(),
        };
        write_authenticated_install_receipt(install_root, &receipt, &game_dir)
            .expect("write authenticated receipt");
        receipt
    }

    #[test]
    fn enforces_runtime_extension_allowlist_and_verbatim_stripping() {
        assert!(validate_entrypoint_for_runtime("game/main.py", NativeRuntime::Python).is_ok());
        assert!(validate_entrypoint_for_runtime("game/run.bat", NativeRuntime::Python).is_err());
        assert!(validate_entrypoint_for_runtime("game/run.bat", NativeRuntime::RustBin).is_err());
        assert!(validate_entrypoint_for_runtime("game/run.ps1", NativeRuntime::CppBin).is_err());
        assert!(validate_entrypoint_for_runtime("game/run.sh", NativeRuntime::Godot).is_err());
        assert!(validate_entrypoint_for_runtime("bin/game.exe", NativeRuntime::RustBin).is_ok());

        #[cfg(windows)]
        {
            let p = PathBuf::from(r"\\?\C:\Users\Test\game\main.py");
            assert_eq!(
                strip_windows_verbatim_prefix(&p),
                PathBuf::from(r"C:\Users\Test\game\main.py")
            );
        }
    }

    #[test]
    fn env_clear_strips_host_secrets_and_preserves_safe_allowlist() {
        std::env::set_var("FORKPLAY_TEST_SECRET_TOKEN", "do-not-leak-me");
        let mut cmd = Command::new("python");
        populate_safe_env(&mut cmd, "eyes-of-a-squirrel", NativeRuntime::Python);
        let std_cmd = cmd.as_std();
        let envs: std::collections::HashMap<_, _> = std_cmd
            .get_envs()
            .filter_map(|(k, v)| {
                Some((
                    k.to_string_lossy().into_owned(),
                    v?.to_string_lossy().into_owned(),
                ))
            })
            .collect();
        assert!(!envs.contains_key("FORKPLAY_TEST_SECRET_TOKEN"));
        assert_eq!(envs.get("PYTHONNOUSERSITE").map(String::as_str), Some("1"));
        assert_eq!(
            envs.get("FORKPLAY_PROJECT_SLUG").map(String::as_str),
            Some("eyes-of-a-squirrel")
        );
        assert_eq!(
            envs.get("FORKPLAY_RUNTIME").map(String::as_str),
            Some("PYTHON")
        );

        #[cfg(windows)]
        {
            if let Ok(sys_drive) = std::env::var("SYSTEMDRIVE") {
                assert_eq!(envs.get("SYSTEMDRIVE"), Some(&sys_drive));
            }
            if let Ok(prog_data) = std::env::var("PROGRAMDATA") {
                assert_eq!(envs.get("PROGRAMDATA"), Some(&prog_data));
            }
            if let Ok(all_users) = std::env::var("ALLUSERSPROFILE") {
                assert_eq!(envs.get("ALLUSERSPROFILE"), Some(&all_users));
            }
        }

        std::env::remove_var("FORKPLAY_TEST_SECRET_TOKEN");
    }

    #[tokio::test]
    async fn launches_real_squirrel_python_process_and_blocks_tampering() {
        let tmp = tempdir().expect("tempdir");
        let install_root = tmp.path().join("games");
        install_squirrel_locally(&install_root);

        let state = Arc::new(DesktopState::new(DesktopConfig {
            web_base_url: "http://127.0.0.1:1".to_string(),
            api_base_url: "http://127.0.0.1:1".to_string(),
            install_root: install_root.clone(),
            auth_token: Some("secret-token-must-not-leak".to_string()),
        }));

        // 1. Launch real squirrel_world/main.py --play-seconds 2 and stop cleanly via JobObject
        let session = launch_native_game(
            state.clone(),
            LaunchOptions {
                slug: "eyes-of-a-squirrel".to_string(),
                extra_args: vec!["--play-seconds".to_string(), "3".to_string()],
            },
            Arc::new(NoopTelemetrySink),
            TelemetryIntervals {
                poll_interval: std::time::Duration::from_millis(50),
                heartbeat_interval: std::time::Duration::from_secs(30),
                min_flush_seconds: 10,
            },
        )
        .await
        .expect("real python child launch succeeds");
        assert!(session.pid.is_some());

        // Stopping terminates the process tree cleanly
        let stopped = stop_native_game(&state, "eyes-of-a-squirrel")
            .await
            .expect("stop call");
        assert!(stopped);

        for _ in 0..40 {
            if state.running_games.lock().await.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(state.running_games.lock().await.is_empty());
        assert!(
            !install_root
                .join("eyes-of-a-squirrel/%SystemDrive%")
                .exists(),
            "Launching Python must not create stray %SystemDrive% directory inside install_dir"
        );

        // 2. Tamper with squirrel_world/main.py -> MUST fail closed with CHECKSUM_MISMATCH
        let main_py = install_root.join("eyes-of-a-squirrel/squirrel_world/main.py");
        let mut content = fs::read(&main_py).expect("read main.py");
        content.extend_from_slice(b"\n# tampered\n");
        fs::write(&main_py, content).expect("tamper main.py");

        let err = launch_native_game(
            state.clone(),
            LaunchOptions {
                slug: "eyes-of-a-squirrel".to_string(),
                extra_args: vec!["--headless-check".to_string()],
            },
            Arc::new(NoopTelemetrySink),
            TelemetryIntervals::default(),
        )
        .await
        .expect_err("tampered entrypoint must be rejected");
        assert_eq!(err.code(), "CHECKSUM_MISMATCH");
    }

    #[tokio::test]
    async fn blocks_dangerous_extra_args_and_resolves_absolute_python3() {
        for bad_args in [
            vec!["--script".to_string(), "evil.gd".to_string()],
            vec!["--script=evil.gd".to_string()],
            vec!["--main-pack".to_string(), "evil.pck".to_string()],
            vec!["--path".to_string(), "/tmp".to_string()],
            vec!["-c".to_string(), "import os".to_string()],
            vec!["-m".to_string(), "http.server".to_string()],
            vec!["-e".to_string(), "process.exit(1)".to_string()],
            vec!["--eval".to_string(), "1+1".to_string()],
            vec!["--exec".to_string(), "cmd".to_string()],
            vec!["--unknown_snake".to_string()],
        ] {
            assert_eq!(
                validate_launch_extra_args(&bad_args, 0)
                    .expect_err(&format!("must reject {:?}", bad_args))
                    .code(),
                "INVALID_ARGUMENT"
            );
        }

        // Combined receipt_args + extra_args > 16 must fail
        let sixteen_ok: Vec<String> = (0..16).map(|i| format!("arg{i}")).collect();
        assert!(validate_launch_extra_args(&sixteen_ok, 0).is_ok());
        assert_eq!(
            validate_launch_extra_args(&sixteen_ok, 1)
                .expect_err("total args > 16 must fail")
                .code(),
            "INVALID_ARGUMENT"
        );

        // Safe game flags allowed
        assert!(validate_launch_extra_args(
            &[
                "--play-seconds".to_string(),
                "3".to_string(),
                "--headless-check".to_string()
            ],
            0
        )
        .is_ok());

        // Python resolver returns an absolute path to Python 3.x
        let py_path = resolve_python_command()
            .await
            .expect("python3 must resolve on host");
        assert!(
            py_path.is_absolute(),
            "Resolved python path must be absolute: {}",
            py_path.display()
        );
    }
}
