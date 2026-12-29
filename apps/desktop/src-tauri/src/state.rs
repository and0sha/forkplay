use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::ops::Deref;
use std::path::PathBuf;
use std::sync::atomic::{compiler_fence, AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{watch, Mutex, RwLock};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ZeroizingToken(String);

impl ZeroizingToken {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Deref for ZeroizingToken {
    type Target = str;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl AsRef<str> for ZeroizingToken {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl From<String> for ZeroizingToken {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for ZeroizingToken {
    fn from(value: &str) -> Self {
        Self(value.to_string())
    }
}

impl fmt::Debug for ZeroizingToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("\"[REDACTED]\"")
    }
}

impl Drop for ZeroizingToken {
    fn drop(&mut self) {
        // SAFETY: Writing 0x00 bytes over a UTF-8 buffer preserves valid UTF-8 before clearing.
        unsafe {
            let bytes = self.0.as_bytes_mut();
            for b in bytes.iter_mut() {
                std::ptr::write_volatile(b, 0);
            }
        }
        compiler_fence(Ordering::SeqCst);
        self.0.clear();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum NativeRuntime {
    Python,
    RustBin,
    CppBin,
    Godot,
}

impl NativeRuntime {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Python => "PYTHON",
            Self::RustBin => "RUST_BIN",
            Self::CppBin => "CPP_BIN",
            Self::Godot => "GODOT",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ArchiveType {
    #[serde(rename = "zip")]
    Zip,
    #[serde(rename = "tar.gz")]
    TarGz,
    #[serde(rename = "raw")]
    Raw,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallReceipt {
    pub slug: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub asset_id: Option<String>,
    pub version: String,
    pub runtime: NativeRuntime,
    pub archive_type: ArchiveType,
    pub sha256: String,
    pub entrypoint: String,
    pub entrypoint_sha256: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub installed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledGameSummary {
    pub slug: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub version: String,
    pub runtime: NativeRuntime,
    pub sha256: String,
    pub entrypoint: String,
    pub entrypoint_sha256: String,
    pub installed_at: String,
    pub verified: bool,
    pub running: bool,
    pub install_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionInfo {
    pub slug: String,
    pub runtime: NativeRuntime,
    pub pid: Option<u32>,
    pub session_id: Option<String>,
    pub started_at: String,
    pub elapsed_seconds: u64,
    pub heartbeats_sent: u64,
    pub verified_playtime_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatus {
    pub app_version: String,
    pub web_base_url: String,
    pub api_base_url: String,
    pub install_root: String,
    pub authenticated: bool,
    pub active_session_count: usize,
    pub installed_count: usize,
    pub platform_online: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaytimeUpdateEvent {
    pub slug: String,
    pub session_id: Option<String>,
    pub elapsed_seconds: u64,
    pub heartbeats_sent: u64,
    pub verified_playtime_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameExitedEvent {
    pub slug: String,
    pub session_id: Option<String>,
    pub exit_code: Option<i32>,
    pub elapsed_seconds: u64,
    pub heartbeats_sent: u64,
    pub verified_playtime_seconds: u64,
}

#[derive(Clone)]
pub struct DesktopConfig {
    pub web_base_url: String,
    pub api_base_url: String,
    pub install_root: PathBuf,
    pub auth_token: Option<ZeroizingToken>,
}

impl fmt::Debug for DesktopConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DesktopConfig")
            .field("web_base_url", &self.web_base_url)
            .field("api_base_url", &self.api_base_url)
            .field("install_root", &self.install_root)
            .field(
                "auth_token",
                &self.auth_token.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl DesktopConfig {
    pub fn default_from_env() -> Self {
        let web_base_url = std::env::var("FORKPLAY_WEB_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "http://localhost:3000".to_string());
        let api_base_url = std::env::var("FORKPLAY_API_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "http://localhost:3001".to_string());
        let base_data = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
        let install_root = base_data.join("forkplay-desktop").join("games");

        Self {
            web_base_url,
            api_base_url,
            install_root,
            auth_token: None,
        }
    }
}

#[cfg(windows)]
pub struct WinJobObject {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WinJobObject {}
#[cfg(windows)]
unsafe impl Sync for WinJobObject {}

#[cfg(windows)]
impl WinJobObject {
    pub fn new_kill_on_close() -> Result<Self, std::io::Error> {
        use std::ptr::null_mut;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        // SAFETY: CreateJobObjectW with null security attributes & null name creates an anonymous job object.
        let handle = unsafe { CreateJobObjectW(null_mut(), std::ptr::null()) };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }

        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        // SAFETY: info is valid and sized for JobObjectExtendedLimitInformation.
        let ok = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            unsafe {
                CloseHandle(handle);
            }
            return Err(err);
        }

        Ok(Self { handle })
    }

    /// # Safety
    /// `process_handle` must be a valid, open Windows process handle.
    pub unsafe fn assign_process(
        &self,
        process_handle: windows_sys::Win32::Foundation::HANDLE,
    ) -> Result<(), std::io::Error> {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        // SAFETY: self.handle is a valid job object and caller guarantees process_handle is valid.
        let ok = unsafe { AssignProcessToJobObject(self.handle, process_handle) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn terminate(&self, exit_code: u32) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        // SAFETY: self.handle is a valid job object owned by self.
        unsafe {
            TerminateJobObject(self.handle, exit_code);
        }
    }
}

#[cfg(windows)]
impl Drop for WinJobObject {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        if !self.handle.is_null() {
            // SAFETY: self.handle is exclusively owned and non-null.
            unsafe {
                CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
struct OwnedWinHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for OwnedWinHandle {}
#[cfg(windows)]
unsafe impl Sync for OwnedWinHandle {}

#[cfg(windows)]
impl Drop for OwnedWinHandle {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        if !self.0.is_null() {
            // SAFETY: OwnedWinHandle exclusively owns this Windows HANDLE and closes it once when the final Arc drops.
            unsafe {
                CloseHandle(self.0);
            }
            self.0 = std::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
pub struct OwnedWinProcess {
    handle: Option<Arc<OwnedWinHandle>>,
    pid: u32,
    kill_on_drop: Arc<AtomicBool>,
}

#[cfg(windows)]
impl OwnedWinProcess {
    /// # Safety
    /// `handle` must be an exclusively owned, valid Windows process handle for `pid`.
    pub unsafe fn from_raw_handle(
        handle: windows_sys::Win32::Foundation::HANDLE,
        pid: u32,
    ) -> Self {
        Self {
            handle: if handle.is_null() {
                None
            } else {
                Some(Arc::new(OwnedWinHandle(handle)))
            },
            pid,
            kill_on_drop: Arc::new(AtomicBool::new(true)),
        }
    }

    pub fn id(&self) -> u32 {
        self.pid
    }

    pub fn try_wait(&mut self) -> Result<Option<Option<i32>>, std::io::Error> {
        use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};

        let Some(handle) = self.handle.as_ref() else {
            return Ok(Some(None));
        };
        // SAFETY: handle.0 is a valid Windows process handle; timeout=0 is non-blocking.
        let wait = unsafe { WaitForSingleObject(handle.0, 0) };
        if wait == WAIT_OBJECT_0 {
            let mut exit_code: u32 = 0;
            // SAFETY: handle.0 is valid and exit_code points to a u32.
            let ok = unsafe { GetExitCodeProcess(handle.0, &mut exit_code) };
            if ok == 0 {
                return Err(std::io::Error::last_os_error());
            }
            self.kill_on_drop.store(false, Ordering::SeqCst);
            return Ok(Some(Some(exit_code as i32)));
        }
        if wait == WAIT_TIMEOUT {
            return Ok(None);
        }
        Err(std::io::Error::last_os_error())
    }

    pub async fn kill_and_wait(&mut self) -> Result<Option<i32>, std::io::Error> {
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, TerminateProcess, WaitForSingleObject,
        };

        let Some(handle) = self.handle.clone() else {
            return Ok(None);
        };
        let kill_flag = self.kill_on_drop.clone();

        tokio::task::spawn_blocking(move || {
            // SAFETY: handle.0 is a valid process handle kept alive by Arc<OwnedWinHandle>.
            unsafe {
                TerminateProcess(handle.0, 1);
            }
            let wait = unsafe { WaitForSingleObject(handle.0, 5_000) };
            if wait == WAIT_OBJECT_0 {
                let mut exit_code: u32 = 0;
                if unsafe { GetExitCodeProcess(handle.0, &mut exit_code) } != 0 {
                    kill_flag.store(false, Ordering::SeqCst);
                    return Ok(Some(exit_code as i32));
                }
            }
            Ok(None)
        })
        .await
        .map_err(std::io::Error::other)?
    }
}

#[cfg(windows)]
impl Drop for OwnedWinProcess {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
        use windows_sys::Win32::System::Threading::{TerminateProcess, WaitForSingleObject};

        if let Some(handle) = self.handle.take() {
            if self.kill_on_drop.load(Ordering::SeqCst) {
                // SAFETY: handle.0 is valid and exclusively owned by Arc<OwnedWinHandle>.
                unsafe {
                    if WaitForSingleObject(handle.0, 0) == WAIT_TIMEOUT {
                        TerminateProcess(handle.0, 1);
                    }
                }
            }
            drop(handle);
        }
    }
}

pub enum ManagedChild {
    Tokio(Box<tokio::process::Child>),
    #[cfg(windows)]
    Win(OwnedWinProcess),
}

impl From<tokio::process::Child> for ManagedChild {
    fn from(child: tokio::process::Child) -> Self {
        Self::Tokio(Box::new(child))
    }
}

impl ManagedChild {
    pub fn id(&self) -> Option<u32> {
        match self {
            Self::Tokio(child) => child.id(),
            #[cfg(windows)]
            Self::Win(proc) => Some(proc.id()),
        }
    }

    pub fn try_wait(&mut self) -> Result<Option<Option<i32>>, std::io::Error> {
        match self {
            Self::Tokio(child) => Ok(child.try_wait()?.map(|status| status.code())),
            #[cfg(windows)]
            Self::Win(proc) => proc.try_wait(),
        }
    }

    pub async fn kill_and_wait(&mut self) -> Result<Option<i32>, std::io::Error> {
        match self {
            Self::Tokio(child) => {
                let _ = child.kill().await;
                Ok(child.wait().await?.code())
            }
            #[cfg(windows)]
            Self::Win(proc) => proc.kill_and_wait().await,
        }
    }
}

pub struct ProcessTreeGuard {
    #[cfg(windows)]
    job: Option<WinJobObject>,
    pid: Option<u32>,
}

impl ProcessTreeGuard {
    #[cfg(windows)]
    pub fn from_win_job(job: WinJobObject, pid: u32) -> Self {
        Self {
            job: Some(job),
            pid: Some(pid),
        }
    }

    pub fn attach_child(child: &tokio::process::Child) -> Result<Self, std::io::Error> {
        let pid = child.id();
        #[cfg(windows)]
        {
            let job = WinJobObject::new_kill_on_close()?;
            if let Some(raw) = child.raw_handle() {
                // SAFETY: child is alive/owned here and raw_handle returns its valid Windows HANDLE.
                unsafe {
                    job.assign_process(raw as windows_sys::Win32::Foundation::HANDLE)?;
                }
            }
            Ok(Self {
                job: Some(job),
                pid,
            })
        }
        #[cfg(not(windows))]
        {
            Ok(Self { pid })
        }
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn terminate_tree(&mut self) {
        #[cfg(windows)]
        {
            if let Some(job) = self.job.take() {
                job.terminate(1);
                drop(job);
            }
        }
        #[cfg(unix)]
        {
            if let Some(pid) = self.pid.take() {
                if let Ok(pgid) = i32::try_from(pid) {
                    if pgid > 0 {
                        extern "C" {
                            fn kill(pid: i32, sig: i32) -> i32;
                        }
                        const SIGKILL: i32 = 9;
                        // SAFETY: Negative pgid signals the process group created via setpgid(0, 0).
                        unsafe {
                            kill(-pgid, SIGKILL);
                        }
                    }
                }
            }
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = self.pid;
        }
    }
}

pub struct RunningGameEntry {
    pub session: Arc<Mutex<ActiveSessionInfo>>,
    pub stop_tx: watch::Sender<bool>,
    pub tree_guard: Arc<Mutex<Option<ProcessTreeGuard>>>,
}

pub struct DesktopState {
    pub config: RwLock<DesktopConfig>,
    pub running_games: Mutex<HashMap<String, RunningGameEntry>>,
    pub game_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl DesktopState {
    pub fn new(config: DesktopConfig) -> Self {
        Self {
            config: RwLock::new(config),
            running_games: Mutex::new(HashMap::new()),
            game_locks: Mutex::new(HashMap::new()),
        }
    }

    pub async fn slug_lock(&self, slug: &str) -> Arc<Mutex<()>> {
        let mut locks = self.game_locks.lock().await;
        locks
            .entry(slug.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub async fn shutdown_all(&self) {
        let entries: Vec<RunningGameEntry> = {
            let mut guard = self.running_games.lock().await;
            guard.drain().map(|(_, v)| v).collect()
        };

        for entry in entries {
            let _ = entry.stop_tx.send(true);
            let mut tree = entry.tree_guard.lock().await;
            if let Some(mut g) = tree.take() {
                g.terminate_tree();
            }
        }
    }
}

pub fn format_unix_timestamp_rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil-from-days algorithm (UTC proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub fn now_iso8601() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_timestamp_rfc3339(secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_config_debug_redacts_auth_token_and_zeroizing_token_redacts() {
        let secret = "fp_live_super_secret_token_987654321";
        let cfg = DesktopConfig {
            web_base_url: "https://forkplay.example".to_string(),
            api_base_url: "https://api.forkplay.example".to_string(),
            install_root: PathBuf::from("games"),
            auth_token: Some(ZeroizingToken::new(secret)),
        };

        let debug_str = format!("{cfg:?}");
        assert!(
            !debug_str.contains(secret),
            "DesktopConfig Debug leaked auth_token: {debug_str}"
        );
        assert!(
            debug_str.contains("[REDACTED]"),
            "DesktopConfig Debug should contain [REDACTED]: {debug_str}"
        );

        let token_debug = format!("{:?}", cfg.auth_token);
        assert!(!token_debug.contains(secret));
        assert!(token_debug.contains("[REDACTED]"));
    }

    #[test]
    fn now_iso8601_formats_valid_rfc3339_utc_timestamps() {
        assert_eq!(format_unix_timestamp_rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(
            format_unix_timestamp_rfc3339(951_868_800),
            "2000-03-01T00:00:00Z"
        );
        assert_eq!(
            format_unix_timestamp_rfc3339(1_709_210_096),
            "2024-02-29T12:34:56Z"
        );
        assert_eq!(
            format_unix_timestamp_rfc3339(1_798_437_600),
            "2026-12-28T06:00:00Z"
        );

        let current = now_iso8601();
        assert_eq!(current.len(), 20, "Unexpected timestamp length: {current}");
        assert!(current.ends_with('Z'));
        assert_eq!(&current[4..5], "-");
        assert_eq!(&current[7..8], "-");
        assert_eq!(&current[10..11], "T");
        assert_eq!(&current[13..14], ":");
        assert_eq!(&current[16..17], ":");
        assert!(!current.starts_with("unix:"));
    }
}
