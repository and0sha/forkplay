use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub enum DesktopError {
    #[error("SHA-256 checksum mismatch (expected {expected}, got {actual})")]
    ChecksumMismatch { expected: String, actual: String },

    #[error("Unsafe or disallowed URL: {0}")]
    UnsafeUrl(String),

    #[error("Archive path traversal or symlink rejected: {0}")]
    ZipSlip(String),

    #[error("Project or asset is blocked: {0}")]
    ProjectBlocked(String),

    #[error("Invalid or disallowed entrypoint: {0}")]
    InvalidEntrypoint(String),

    #[error("Invalid argument: {0}")]
    InvalidArgument(String),

    #[error("Game '{0}' is already running")]
    AlreadyRunning(String),

    #[error("Game '{0}' is not installed")]
    NotInstalled(String),

    #[error("Process execution error: {0}")]
    ProcessError(String),

    #[error("Network request failed: {0}")]
    NetworkError(String),

    #[error("Filesystem I/O error: {0}")]
    IoError(String),

    #[error("Serialization error: {0}")]
    SerializationError(String),

    #[error("Archive extraction error: {0}")]
    ArchiveError(String),
}

impl DesktopError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::ChecksumMismatch { .. } => "CHECKSUM_MISMATCH",
            Self::UnsafeUrl(_) => "UNSAFE_URL",
            Self::ZipSlip(_) => "ZIP_SLIP",
            Self::ProjectBlocked(_) => "PROJECT_BLOCKED",
            Self::InvalidEntrypoint(_) => "INVALID_ENTRYPOINT",
            Self::InvalidArgument(_) => "INVALID_ARGUMENT",
            Self::AlreadyRunning(_) => "ALREADY_RUNNING",
            Self::NotInstalled(_) => "NOT_INSTALLED",
            Self::ProcessError(_) => "PROCESS_ERROR",
            Self::NetworkError(_) => "NETWORK_ERROR",
            Self::IoError(_) => "IO_ERROR",
            Self::SerializationError(_) => "SERIALIZATION_ERROR",
            Self::ArchiveError(_) => "ARCHIVE_ERROR",
        }
    }
}

#[derive(Debug, Serialize)]
struct SerializedDesktopError {
    code: &'static str,
    message: String,
}

impl Serialize for DesktopError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        SerializedDesktopError {
            code: self.code(),
            message: self.to_string(),
        }
        .serialize(serializer)
    }
}

impl From<std::io::Error> for DesktopError {
    fn from(err: std::io::Error) -> Self {
        Self::IoError(err.to_string())
    }
}

impl From<serde_json::Error> for DesktopError {
    fn from(err: serde_json::Error) -> Self {
        Self::SerializationError(err.to_string())
    }
}

impl From<zip::result::ZipError> for DesktopError {
    fn from(err: zip::result::ZipError) -> Self {
        Self::ArchiveError(err.to_string())
    }
}

impl From<reqwest::Error> for DesktopError {
    fn from(err: reqwest::Error) -> Self {
        Self::NetworkError(err.to_string())
    }
}
