use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{watch, Mutex, RwLock};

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

#[derive(Debug, Clone)]
pub struct DesktopConfig {
    pub web_base_url: String,
    pub api_base_url: String,
    pub install_root: PathBuf,
    pub auth_token: Option<String>,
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

pub struct ProcessTreeGuard {
    #[cfg(windows)]
    job: Option<WinJobObject>,
    pid: Option<u32>,
}

impl ProcessTreeGuard {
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
        #[cfg(not(windows))]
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

pub fn now_iso8601() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("unix:{secs}")
}
