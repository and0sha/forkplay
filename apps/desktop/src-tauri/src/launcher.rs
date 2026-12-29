use std::collections::BTreeMap;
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
    now_iso8601, ActiveSessionInfo, DesktopState, ManagedChild, NativeRuntime, ProcessTreeGuard,
    RunningGameEntry,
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
    "TEMP",
    "TMP",
    "DISPLAY",
    "WAYLAND_DISPLAY",
];

const ALLOWED_LAUNCH_LONG_FLAGS: &[&str] = &[
    "play-seconds",
    "headless-check",
    "fullscreen",
    "windowed",
    "resolution",
    "seed",
    "verbose",
    "width",
    "height",
    "fps",
    "quality",
    "lang",
    "locale",
    "mute",
    "no-audio",
    "vsync",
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

fn build_safe_env_map(slug: &str, runtime: NativeRuntime) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for key in SAFE_OS_ENV_ALLOWLIST {
        if let Ok(val) = std::env::var(key) {
            map.insert((*key).to_string(), val);
        }
    }
    if runtime == NativeRuntime::Python {
        map.insert("PYTHONNOUSERSITE".to_string(), "1".to_string());
        map.insert("PYTHONUTF8".to_string(), "1".to_string());
        map.insert("PYTHONDONTWRITEBYTECODE".to_string(), "1".to_string());
    }
    map.insert("FORKPLAY_PROJECT_SLUG".to_string(), slug.to_string());
    map.insert("FORKPLAY_RUNTIME".to_string(), runtime.as_str().to_string());
    map
}

#[cfg(any(not(windows), test))]
fn populate_safe_env(cmd: &mut Command, slug: &str, runtime: NativeRuntime) {
    cmd.env_clear();
    for (key, val) in build_safe_env_map(slug, runtime) {
        cmd.env(key, val);
    }
}

#[cfg(windows)]
fn append_windows_arg(cmd_line: &mut Vec<u16>, arg: &std::ffi::OsStr) {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = arg.encode_wide().collect();
    let needs_quotes = wide.is_empty()
        || wide
            .iter()
            .any(|&c| c == b' ' as u16 || c == b'\t' as u16 || c == b'"' as u16);
    if !needs_quotes {
        cmd_line.extend_from_slice(&wide);
        return;
    }

    cmd_line.push(b'"' as u16);
    let mut backslashes: usize = 0;
    for &unit in &wide {
        if unit == b'\\' as u16 {
            backslashes += 1;
        } else if unit == b'"' as u16 {
            cmd_line.extend(std::iter::repeat_n(b'\\' as u16, backslashes * 2 + 1));
            cmd_line.push(b'"' as u16);
            backslashes = 0;
        } else {
            cmd_line.extend(std::iter::repeat_n(b'\\' as u16, backslashes));
            cmd_line.push(unit);
            backslashes = 0;
        }
    }
    cmd_line.extend(std::iter::repeat_n(b'\\' as u16, backslashes * 2));
    cmd_line.push(b'"' as u16);
}

#[cfg(windows)]
fn build_windows_command_line(program: &Path, args: &[String]) -> Vec<u16> {
    let mut cmd_line = Vec::new();
    append_windows_arg(&mut cmd_line, program.as_os_str());
    for arg in args {
        cmd_line.push(b' ' as u16);
        append_windows_arg(&mut cmd_line, std::ffi::OsStr::new(arg));
    }
    cmd_line.push(0);
    cmd_line
}

#[cfg(windows)]
fn build_windows_env_block(env_map: &BTreeMap<String, String>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let mut entries: Vec<(&str, &str)> = env_map
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    entries.sort_by_key(|a| a.0.to_ascii_uppercase());

    let mut block = Vec::new();
    for (k, v) in entries {
        block.extend(std::ffi::OsStr::new(k).encode_wide());
        block.push(b'=' as u16);
        block.extend(std::ffi::OsStr::new(v).encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

#[cfg(windows)]
fn spawn_with_process_tree_guard(
    program: &Path,
    args: &[String],
    current_dir: &Path,
    slug: &str,
    runtime: NativeRuntime,
) -> Result<(ManagedChild, ProcessTreeGuard), DesktopError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, ResumeThread, TerminateProcess, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, STARTUPINFOW,
    };

    use crate::state::{OwnedWinProcess, WinJobObject};

    let mut app_w: Vec<u16> = program.as_os_str().encode_wide().collect();
    app_w.push(0);
    let mut cmd_line = build_windows_command_line(program, args);
    let env_map = build_safe_env_map(slug, runtime);
    let env_block = build_windows_env_block(&env_map);
    let mut dir_w: Vec<u16> = current_dir.as_os_str().encode_wide().collect();
    dir_w.push(0);

    // SAFETY: STARTUPINFOW and PROCESS_INFORMATION are plain-old-data structs initialized with cb set.
    let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
    si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };

    let flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
    // SAFETY: All pointers reference valid null-terminated UTF-16 buffers for the duration of CreateProcessW.
    let ok = unsafe {
        CreateProcessW(
            app_w.as_ptr(),
            cmd_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            flags,
            env_block.as_ptr().cast(),
            dir_w.as_ptr(),
            &si,
            &mut pi,
        )
    };
    if ok == 0 {
        let err = std::io::Error::last_os_error();
        return Err(DesktopError::ProcessError(format!(
            "Failed to spawn '{slug}': {err}"
        )));
    }

    let job = match WinJobObject::new_kill_on_close() {
        Ok(job) => job,
        Err(err) => {
            // SAFETY: Process is suspended; terminate and close handles before returning error.
            unsafe {
                TerminateProcess(pi.hProcess, 1);
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
            }
            return Err(DesktopError::ProcessError(format!(
                "Failed to create Windows JobObject: {err}"
            )));
        }
    };

    // SAFETY: pi.hProcess is a valid open process handle in suspended state.
    if let Err(err) = unsafe { job.assign_process(pi.hProcess) } {
        // SAFETY: Process is suspended; terminate and close handles before returning error.
        unsafe {
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        return Err(DesktopError::ProcessError(format!(
            "Failed to assign process to JobObject: {err}"
        )));
    }

    // SAFETY: pi.hThread is the suspended main thread handle; JobObject is already assigned.
    let resume_res = unsafe { ResumeThread(pi.hThread) };
    // SAFETY: Thread handle is no longer needed after ResumeThread.
    unsafe {
        CloseHandle(pi.hThread);
    }
    if resume_res == u32::MAX {
        let err = std::io::Error::last_os_error();
        job.terminate(1);
        // SAFETY: Clean up process handle on resume failure.
        unsafe {
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hProcess);
        }
        return Err(DesktopError::ProcessError(format!(
            "Failed to resume suspended process '{slug}': {err}"
        )));
    }

    // SAFETY: pi.hProcess is exclusively owned by OwnedWinProcess from this point.
    let owned_proc = unsafe { OwnedWinProcess::from_raw_handle(pi.hProcess, pi.dwProcessId) };
    let tree_guard = ProcessTreeGuard::from_win_job(job, pi.dwProcessId);
    Ok((ManagedChild::Win(owned_proc), tree_guard))
}

#[cfg(not(windows))]
fn spawn_with_process_tree_guard(
    program: &Path,
    args: &[String],
    current_dir: &Path,
    slug: &str,
    runtime: NativeRuntime,
) -> Result<(ManagedChild, ProcessTreeGuard), DesktopError> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    populate_safe_env(&mut cmd, slug, runtime);
    cmd.current_dir(current_dir);
    cmd.kill_on_drop(true);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());

    #[cfg(unix)]
    {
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
    }

    let child = cmd
        .spawn()
        .map_err(|e| DesktopError::ProcessError(format!("Failed to spawn '{slug}': {e}")))?;

    let tree_guard = ProcessTreeGuard::attach_child(&child).map_err(|e| {
        DesktopError::ProcessError(format!("Failed to attach process tree guard: {e}"))
    })?;

    Ok((ManagedChild::Tokio(Box::new(child)), tree_guard))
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
                Some((flag, val)) => {
                    is_safe_flag_name(flag)
                        && ALLOWED_LAUNCH_LONG_FLAGS.contains(&flag)
                        && is_safe_value_token(val)
                }
                None => is_safe_flag_name(rest) && ALLOWED_LAUNCH_LONG_FLAGS.contains(&rest),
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

struct SlotReservationGuard {
    state: Arc<DesktopState>,
    slug: String,
    armed: bool,
}

impl SlotReservationGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for SlotReservationGuard {
    fn drop(&mut self) {
        if self.armed {
            if let Ok(mut running) = self.state.running_games.try_lock() {
                running.remove(&self.slug);
            }
        }
    }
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

    let session_arc = Arc::new(Mutex::new(ActiveSessionInfo {
        slug: slug.clone(),
        runtime: NativeRuntime::RustBin,
        pid: None,
        session_id: None,
        started_at: now_iso8601(),
        elapsed_seconds: 0,
        heartbeats_sent: 0,
        verified_playtime_seconds: 0,
    }));
    let tree_arc = Arc::new(Mutex::new(None));
    let (stop_tx, stop_rx) = watch::channel(false);

    // Reserve running_games slot BEFORE integrity checks, spawn(), or remote telemetry handshake
    {
        let mut running = state.running_games.lock().await;
        if running.contains_key(&slug) {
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

    let mut reservation = SlotReservationGuard {
        state: state.clone(),
        slug: slug.clone(),
        armed: true,
    };

    let result = launch_reserved_game(
        state.clone(),
        &slug,
        &options,
        session_arc,
        tree_arc,
        stop_rx,
        sink,
        intervals,
    )
    .await;

    match result {
        Ok(info) => {
            reservation.disarm();
            Ok(info)
        }
        Err(err) => {
            state.running_games.lock().await.remove(&slug);
            reservation.disarm();
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn launch_reserved_game(
    state: Arc<DesktopState>,
    slug: &str,
    options: &LaunchOptions,
    session_arc: Arc<Mutex<ActiveSessionInfo>>,
    tree_arc: Arc<Mutex<Option<ProcessTreeGuard>>>,
    mut stop_rx: watch::Receiver<bool>,
    sink: Arc<dyn TelemetryEventSink>,
    intervals: TelemetryIntervals,
) -> Result<ActiveSessionInfo, DesktopError> {
    let (install_root, api_base_url, auth_token) = {
        let cfg = state.config.read().await;
        (
            cfg.install_root.clone(),
            cfg.api_base_url.clone(),
            cfg.auth_token.clone(),
        )
    };

    let initial_receipt = read_install_receipt(&install_root, slug)?;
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
        verify_installed_game_integrity(&install_root, slug)?;
    let _ = validate_entrypoint_for_runtime(&receipt.entrypoint, receipt.runtime)?;
    let final_receipt_args = validate_cli_args(&receipt.args)?;
    let final_extra_args = validate_launch_extra_args(&extra_args, final_receipt_args.len())?;

    let clean_dir = strip_windows_verbatim_prefix(&canonical_dir);
    let clean_entry = strip_windows_verbatim_prefix(&canonical_entry);

    let mut merged_args = final_receipt_args;
    merged_args.extend(final_extra_args);

    let (program, spawn_args) = match receipt.runtime {
        NativeRuntime::Python => {
            let py_bin = resolved_python_bin.ok_or_else(|| {
                DesktopError::ProcessError("Resolved Python binary missing".to_string())
            })?;
            let mut full_args = vec![
                "-I".to_string(),
                "-B".to_string(),
                clean_entry.to_string_lossy().into_owned(),
            ];
            full_args.extend(merged_args);
            (py_bin, full_args)
        }
        NativeRuntime::RustBin | NativeRuntime::CppBin | NativeRuntime::Godot => {
            (clean_entry, merged_args)
        }
    };

    let (mut child, tree_guard) =
        spawn_with_process_tree_guard(&program, &spawn_args, &clean_dir, slug, receipt.runtime)?;
    let pid = tree_guard.pid();

    {
        *tree_arc.lock().await = Some(tree_guard);
        let mut sess = session_arc.lock().await;
        sess.runtime = receipt.runtime;
        sess.pid = pid;
        sess.started_at = now_iso8601();
    }

    if *stop_rx.borrow() {
        if let Some(mut g) = tree_arc.lock().await.take() {
            g.terminate_tree();
        }
        let _ = child.kill_and_wait().await;
        return Err(DesktopError::ProjectBlocked(
            "Launch stopped before startup completed".to_string(),
        ));
    }

    let remote_session = if let Ok(api_base) = Url::parse(api_base_url.trim()) {
        if let Ok(client) = build_ssrf_safe_client(&api_base) {
            tokio::select! {
                res = start_remote_session(&client, &api_base, slug, auth_token.as_deref()) => res.ok(),
                _ = stop_rx.changed() => {
                    if let Some(mut g) = tree_arc.lock().await.take() {
                        g.terminate_tree();
                    }
                    let _ = child.kill_and_wait().await;
                    return Err(DesktopError::ProjectBlocked(
                        "Launch stopped during telemetry session initialization".to_string(),
                    ));
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    let info = {
        let mut sess = session_arc.lock().await;
        sess.session_id = remote_session.as_ref().and_then(|s| s.session_id.clone());
        sess.started_at = now_iso8601();
        sess.clone()
    };

    tokio::spawn(monitor_child_and_telemetry(
        state,
        slug.to_string(),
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
    use crate::state::{ArchiveType, DesktopConfig, InstallReceipt, ZeroizingToken};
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
            title: None,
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
        assert!(!envs.contains_key("LOCALAPPDATA"));
        assert!(!envs.contains_key("HOME"));
        assert!(!envs.contains_key("USERPROFILE"));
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
            auth_token: Some(ZeroizingToken::new("secret-token-must-not-leak")),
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
        assert!(
            state.running_games.lock().await.is_empty(),
            "Failed launch must release the reserved running_games slot"
        );
    }

    #[tokio::test]
    async fn slot_reservation_prevents_concurrent_duplicate_launches_and_releases_on_error() {
        let tmp = tempdir().expect("tempdir");
        let install_root = tmp.path().join("games");
        install_squirrel_locally(&install_root);

        let state = Arc::new(DesktopState::new(DesktopConfig {
            web_base_url: "http://127.0.0.1:1".to_string(),
            api_base_url: "http://127.0.0.1:1".to_string(),
            install_root,
            auth_token: None,
        }));

        // 1. Concurrent duplicate launches: exactly one succeeds and the other gets ALREADY_RUNNING
        let opts1 = LaunchOptions {
            slug: "eyes-of-a-squirrel".to_string(),
            extra_args: vec!["--play-seconds".to_string(), "3".to_string()],
        };
        let opts2 = opts1.clone();
        let (res1, res2) = tokio::join!(
            launch_native_game(
                state.clone(),
                opts1,
                Arc::new(NoopTelemetrySink),
                TelemetryIntervals::default(),
            ),
            launch_native_game(
                state.clone(),
                opts2,
                Arc::new(NoopTelemetrySink),
                TelemetryIntervals::default(),
            )
        );
        match (res1, res2) {
            (Ok(_), Err(e)) | (Err(e), Ok(_)) => assert_eq!(e.code(), "ALREADY_RUNNING"),
            other => panic!("Expected one success and one ALREADY_RUNNING, got {other:?}"),
        }

        let _ = stop_native_game(&state, "eyes-of-a-squirrel").await;
        for _ in 0..40 {
            if state.running_games.lock().await.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(state.running_games.lock().await.is_empty());

        // 2. Pre-reserved slot blocks a new launch immediately without spawning
        let (stop_tx, _stop_rx) = watch::channel(false);
        {
            let mut running = state.running_games.lock().await;
            running.insert(
                "eyes-of-a-squirrel".to_string(),
                RunningGameEntry {
                    session: Arc::new(Mutex::new(ActiveSessionInfo {
                        slug: "eyes-of-a-squirrel".to_string(),
                        runtime: NativeRuntime::Python,
                        pid: None,
                        session_id: None,
                        started_at: now_iso8601(),
                        elapsed_seconds: 0,
                        heartbeats_sent: 0,
                        verified_playtime_seconds: 0,
                    })),
                    stop_tx,
                    tree_guard: Arc::new(Mutex::new(None)),
                },
            );
        }
        let dup_err = launch_native_game(
            state.clone(),
            LaunchOptions {
                slug: "eyes-of-a-squirrel".to_string(),
                extra_args: vec![],
            },
            Arc::new(NoopTelemetrySink),
            TelemetryIntervals::default(),
        )
        .await
        .expect_err("reserved slot must block duplicate launch");
        assert_eq!(dup_err.code(), "ALREADY_RUNNING");
        state
            .running_games
            .lock()
            .await
            .remove("eyes-of-a-squirrel");

        // 3. Error during launch (unknown slug) releases reserved slot cleanly
        let missing_err = launch_native_game(
            state.clone(),
            LaunchOptions {
                slug: "nonexistent-cartridge".to_string(),
                extra_args: vec![],
            },
            Arc::new(NoopTelemetrySink),
            TelemetryIntervals::default(),
        )
        .await
        .expect_err("missing slug must fail");
        assert_eq!(missing_err.code(), "NOT_INSTALLED");
        assert!(state.running_games.lock().await.is_empty());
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
            vec!["--log-file".to_string(), "out.log".to_string()],
            vec!["--log-file=out.log".to_string()],
            vec!["--user-data-dir".to_string(), "data".to_string()],
            vec!["--write-movie".to_string(), "cap.avi".to_string()],
            vec!["--scene".to_string(), "evil.tscn".to_string()],
            vec!["--doctool".to_string()],
            vec!["--arbitrary-unlisted-flag".to_string()],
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
                "--headless-check".to_string(),
                "--fullscreen".to_string(),
                "--seed=42".to_string(),
                "--resolution=1280x720".to_string(),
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
