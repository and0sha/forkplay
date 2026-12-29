use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use ed25519_dalek::{Signature, VerifyingKey};
use futures_util::StreamExt;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use subtle::ConstantTimeEq;
use url::{Host, Url};
use uuid::Uuid;

use crate::error::DesktopError;
use crate::state::{now_iso8601, ArchiveType, InstallReceipt, InstalledGameSummary, NativeRuntime};

pub const MAX_NATIVE_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_ZIP_ENTRIES: usize = 2_000;
pub const MAX_SINGLE_FILE_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 512 * 1024 * 1024;
pub const MAX_COMPRESSION_RATIO: u64 = 100;
pub const MAX_PATH_DEPTH: usize = 16;

const ALLOWED_PYTHON_EXTENSIONS: &[&str] = &["py"];
const ALLOWED_NATIVE_BIN_EXTENSIONS: &[&str] = &["exe", "bin", "x86_64", "arm64"];
const ALLOWED_GODOT_EXTENSIONS: &[&str] = &["exe", "x86_64", "arm64", "bin"];

const FORBIDDEN_RUNTIME_LONG_FLAGS: &[&str] = &[
    "--script",
    "--main-pack",
    "--path",
    "--eval",
    "--exec",
    "--command",
    "--cmd",
    "--editor",
    "--import",
    "--require",
    "--loader",
    "--export-pack",
    "--export-release",
    "--export-debug",
    "--remote-debug",
    "--lsp-port",
    "--dap-port",
    "--inspect",
    "--inspect-brk",
    "--check-hash-based-pycs",
    "--preload",
    "--print",
    // Godot 4 dangerous flags
    "--log-file",
    "--user-data-dir",
    "--write-movie",
    "--scene",
    "--doctool",
];

const FORBIDDEN_RUNTIME_SHORT_PREFIXES: &[&str] =
    &["-c", "-m", "-e", "-s", "-w", "-x", "-r", "-p", "-i"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallGameRequest {
    pub slug: String,
    #[serde(default)]
    pub asset_id: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub runtime: Option<NativeRuntime>,
    #[serde(default)]
    pub archive_type: Option<ArchiveType>,
    #[serde(default)]
    pub entrypoint: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForkPlayNativeManifestV1 {
    pub v: u32,
    pub project_slug: String,
    pub asset_id: String,
    pub version_tag: String,
    pub kind: String,
    pub runtime: NativeRuntime,
    pub archive_type: ArchiveType,
    pub entrypoint: String,
    pub args: Vec<String>,
    pub sha256: String,
    pub download_url: String,
    pub trust_tier: String,
}

#[derive(Debug, Clone)]
pub struct VerifiedNativeRelease {
    pub slug: String,
    pub asset_id: String,
    pub version_tag: String,
    pub runtime: NativeRuntime,
    pub archive_type: ArchiveType,
    pub entrypoint: String,
    pub entrypoint_rel: PathBuf,
    pub args: Vec<String>,
    pub expected_sha256: String,
    pub expected_digest: [u8; 32],
    pub download_url: Url,
    pub trust_tier: String,
    pub access_token: Option<String>,
}

pub fn validate_mandatory_asset_id(asset_id: Option<&str>) -> Result<Uuid, DesktopError> {
    let raw = asset_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DesktopError::InvalidArgument(
                "assetId is mandatory for native game installation".to_string(),
            )
        })?;
    Uuid::parse_str(raw)
        .map_err(|_| DesktopError::InvalidArgument(format!("assetId '{raw}' must be a valid UUID")))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseAccessResponse {
    #[serde(default)]
    asset_id: Option<String>,
    project_slug: String,
    version_tag: String,
    #[serde(default)]
    kind: Option<String>,
    url: String,
    sha256: Option<String>,
    trust_tier: String,
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    manifest_payload: Option<String>,
    #[serde(default)]
    manifest_signature: Option<String>,
}

#[cfg(any(debug_assertions, test))]
pub(crate) fn dev_manifest_signing_key() -> ed25519_dalek::SigningKey {
    let seed: [u8; 32] = Sha256::digest(b"forkplay-dev-manifest-signing-v1").into();
    ed25519_dalek::SigningKey::from_bytes(&seed)
}

pub fn parse_ed25519_public_key(raw: &str) -> Result<VerifyingKey, DesktopError> {
    const ED25519_SPKI_PREFIX: [u8; 12] = [
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DesktopError::ProjectBlocked(
            "Empty Ed25519 manifest verifying key".to_string(),
        ));
    }

    let decoded: Vec<u8> = if trimmed.contains("-----BEGIN PUBLIC KEY-----") {
        let body: String = trimmed
            .lines()
            .filter(|l| !l.trim().starts_with("-----"))
            .collect::<Vec<_>>()
            .join("");
        BASE64_STANDARD.decode(body.trim()).map_err(|e| {
            DesktopError::ProjectBlocked(format!("Invalid PEM Ed25519 public key: {e}"))
        })?
    } else if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        hex::decode(trimmed).map_err(|e| {
            DesktopError::ProjectBlocked(format!("Invalid hex Ed25519 public key: {e}"))
        })?
    } else {
        BASE64_STANDARD.decode(trimmed).map_err(|e| {
            DesktopError::ProjectBlocked(format!("Invalid base64 Ed25519 public key: {e}"))
        })?
    };

    let key_bytes: [u8; 32] = if decoded.len() == 32 {
        decoded
            .try_into()
            .map_err(|_| DesktopError::ProjectBlocked("Invalid 32-byte key".to_string()))?
    } else if decoded.len() == 44 && decoded.starts_with(&ED25519_SPKI_PREFIX) {
        decoded[12..44]
            .try_into()
            .map_err(|_| DesktopError::ProjectBlocked("Invalid SPKI Ed25519 key".to_string()))?
    } else {
        return Err(DesktopError::ProjectBlocked(format!(
            "Unsupported Ed25519 public key length ({} bytes)",
            decoded.len()
        )));
    };

    VerifyingKey::from_bytes(&key_bytes)
        .map_err(|e| DesktopError::ProjectBlocked(format!("Invalid Ed25519 public key: {e}")))
}

fn parse_ed25519_signature(raw: &str) -> Result<Signature, DesktopError> {
    let trimmed = raw.trim();
    let decoded = if trimmed.len() == 128 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        hex::decode(trimmed).map_err(|e| {
            DesktopError::ProjectBlocked(format!("Invalid hex manifest signature: {e}"))
        })?
    } else {
        BASE64_STANDARD.decode(trimmed).map_err(|e| {
            DesktopError::ProjectBlocked(format!("Invalid base64 manifest signature: {e}"))
        })?
    };
    let sig_bytes: [u8; 64] = decoded.try_into().map_err(|_| {
        DesktopError::ProjectBlocked("Manifest signature must be 64 bytes".to_string())
    })?;
    Ok(Signature::from_bytes(&sig_bytes))
}

pub fn trusted_manifest_verifying_key() -> Result<VerifyingKey, DesktopError> {
    if let Some(raw) = option_env!("FORKPLAY_MANIFEST_PUBLIC_KEY") {
        if !raw.trim().is_empty() {
            return parse_ed25519_public_key(raw);
        }
    }
    #[cfg(debug_assertions)]
    {
        Ok(dev_manifest_signing_key().verifying_key())
    }
    #[cfg(not(debug_assertions))]
    {
        Err(DesktopError::ProjectBlocked(
            "FORKPLAY_MANIFEST_PUBLIC_KEY is not configured for release build".to_string(),
        ))
    }
}

pub fn verify_signed_manifest(
    manifest_payload: &str,
    manifest_signature: &str,
    verifying_key: &VerifyingKey,
) -> Result<ForkPlayNativeManifestV1, DesktopError> {
    let signature = parse_ed25519_signature(manifest_signature)?;
    verifying_key
        .verify_strict(manifest_payload.as_bytes(), &signature)
        .map_err(|e| {
            DesktopError::ProjectBlocked(format!(
                "Native release manifest Ed25519 signature verification failed: {e}"
            ))
        })?;

    let manifest: ForkPlayNativeManifestV1 =
        serde_json::from_str(manifest_payload).map_err(|e| {
            DesktopError::ProjectBlocked(format!("Invalid signed native manifest JSON: {e}"))
        })?;
    let canonical = serde_json::to_string(&manifest)?;
    if canonical != manifest_payload {
        return Err(DesktopError::ProjectBlocked(
            "Signed manifest payload is not in canonical ForkPlayNativeManifestV1 JSON form"
                .to_string(),
        ));
    }
    if manifest.v != 1 {
        return Err(DesktopError::ProjectBlocked(format!(
            "Unsupported native manifest version v={}",
            manifest.v
        )));
    }
    if manifest.kind != "BUILD_BINARY" {
        return Err(DesktopError::ProjectBlocked(format!(
            "Unsupported native manifest kind '{}'",
            manifest.kind
        )));
    }
    Ok(manifest)
}

pub fn validate_slug(slug: &str) -> Result<(), DesktopError> {
    if slug.len() < 2
        || slug.len() > 100
        || !slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(DesktopError::InvalidArgument(format!(
            "Invalid project slug '{slug}'"
        )));
    }
    Ok(())
}

pub fn validate_sha256_hex(raw: &str) -> Result<[u8; 32], DesktopError> {
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(DesktopError::InvalidArgument(
            "expected_sha256 must be a valid 64-character hex digest".to_string(),
        ));
    }
    let decoded = hex::decode(trimmed)
        .map_err(|_| DesktopError::InvalidArgument("Invalid SHA-256 hex".to_string()))?;
    let arr: [u8; 32] = decoded
        .try_into()
        .map_err(|_| DesktopError::InvalidArgument("SHA-256 must be 32 bytes".to_string()))?;
    Ok(arr)
}

pub fn is_windows_reserved_name(segment: &str) -> bool {
    let trimmed = segment.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return false;
    }
    let stem = trimmed.split('.').next().unwrap_or(trimmed);
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn validate_safe_relative_path(raw: &str) -> Result<PathBuf, DesktopError> {
    if raw.is_empty()
        || raw.len() > 256
        || raw.starts_with('/')
        || raw.starts_with('\\')
        || raw.contains('\\')
        || raw.contains('\0')
        || raw.contains(':')
        || raw.chars().any(|c| c.is_control())
    {
        return Err(DesktopError::ZipSlip(format!(
            "Unsafe relative path '{raw}'"
        )));
    }

    let mut clean = PathBuf::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(DesktopError::ZipSlip(format!(
                "Disallowed path segment in '{raw}'"
            )));
        }
        if segment.starts_with(' ') || segment.ends_with(' ') || segment.ends_with('.') {
            return Err(DesktopError::ZipSlip(format!(
                "Leading/trailing space or trailing dot rejected in path segment '{segment}'"
            )));
        }
        if is_windows_reserved_name(segment) {
            return Err(DesktopError::ZipSlip(format!(
                "Windows reserved device name rejected in path '{raw}'"
            )));
        }
        clean.push(segment);
    }

    for comp in clean.components() {
        match comp {
            Component::Normal(_) => {}
            _ => {
                return Err(DesktopError::ZipSlip(format!(
                    "Disallowed path component in '{raw}'"
                )))
            }
        }
    }

    Ok(clean)
}

pub fn validate_entrypoint_for_runtime(
    entrypoint: &str,
    runtime: NativeRuntime,
) -> Result<PathBuf, DesktopError> {
    let rel = validate_safe_relative_path(entrypoint)?;
    let file_name = rel.file_name().and_then(|s| s.to_str()).ok_or_else(|| {
        DesktopError::InvalidEntrypoint("Missing entrypoint filename".to_string())
    })?;
    let ext_lower = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());

    match runtime {
        NativeRuntime::Python => {
            if !ext_lower
                .as_deref()
                .is_some_and(|ext| ALLOWED_PYTHON_EXTENSIONS.contains(&ext))
            {
                return Err(DesktopError::InvalidEntrypoint(format!(
                    "PYTHON runtime requires a .py entrypoint, got '{entrypoint}'"
                )));
            }
        }
        NativeRuntime::RustBin | NativeRuntime::CppBin => {
            let allowed = match ext_lower.as_deref() {
                Some(ext) => ALLOWED_NATIVE_BIN_EXTENSIONS.contains(&ext),
                None => !file_name.contains('.'),
            };
            if !allowed {
                return Err(DesktopError::InvalidEntrypoint(format!(
                    "Runtime {} requires an allowlisted binary extension, got '{entrypoint}'",
                    runtime.as_str()
                )));
            }
        }
        NativeRuntime::Godot => {
            let allowed = match ext_lower.as_deref() {
                Some(ext) => ALLOWED_GODOT_EXTENSIONS.contains(&ext),
                None => !file_name.contains('.'),
            };
            if !allowed {
                return Err(DesktopError::InvalidEntrypoint(format!(
                    "GODOT runtime requires an allowlisted binary extension, got '{entrypoint}'",
                )));
            }
        }
    }

    Ok(rel)
}

pub fn validate_entrypoint_magic_bytes(
    path: &Path,
    runtime: NativeRuntime,
) -> Result<(), DesktopError> {
    let mut file = File::open(path)?;
    let mut buf = [0u8; 4096];
    let n = file.read(&mut buf)?;
    let head = &buf[..n];

    match runtime {
        NativeRuntime::Python => {
            if head.contains(&0) {
                return Err(DesktopError::InvalidEntrypoint(
                    "Python entrypoint must not contain NUL bytes".to_string(),
                ));
            }
            if is_native_executable_magic(head) || head.starts_with(b"PK\x03\x04") {
                return Err(DesktopError::InvalidEntrypoint(
                    "Python entrypoint must not be a binary executable or archive".to_string(),
                ));
            }
        }
        NativeRuntime::RustBin | NativeRuntime::CppBin | NativeRuntime::Godot => {
            if !is_native_executable_magic(head) {
                return Err(DesktopError::InvalidEntrypoint(format!(
                    "Runtime {} entrypoint failed executable magic-byte verification",
                    runtime.as_str()
                )));
            }
        }
    }

    Ok(())
}

fn is_native_executable_magic(head: &[u8]) -> bool {
    // PE/COFF (.exe)
    if head.len() >= 2 && head[0..2] == *b"MZ" {
        return true;
    }
    // ELF
    if head.len() >= 4 && head[0..4] == [0x7F, b'E', b'L', b'F'] {
        return true;
    }
    // Mach-O (32/64/fat)
    if head.len() >= 4 {
        let m = &head[0..4];
        if matches!(
            m,
            [0xFE, 0xED, 0xFA, 0xCE]
                | [0xFE, 0xED, 0xFA, 0xCF]
                | [0xCE, 0xFA, 0xED, 0xFE]
                | [0xCF, 0xFA, 0xED, 0xFE]
                | [0xCA, 0xFE, 0xBA, 0xBE]
                | [0xBE, 0xBA, 0xFE, 0xCA]
        ) {
            return true;
        }
    }
    false
}

fn is_forbidden_runtime_flag(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    let flag_name = lower.split('=').next().unwrap_or(lower.as_str());
    if FORBIDDEN_RUNTIME_LONG_FLAGS.contains(&flag_name) {
        return true;
    }
    if FORBIDDEN_RUNTIME_SHORT_PREFIXES
        .iter()
        .any(|prefix| lower == *prefix || (lower.starts_with(prefix) && !lower.starts_with("--")))
    {
        return true;
    }
    false
}

pub fn validate_cli_args(args: &[String]) -> Result<Vec<String>, DesktopError> {
    if args.len() > 16 {
        return Err(DesktopError::InvalidArgument(
            "Too many CLI arguments (max 16)".to_string(),
        ));
    }
    let mut out = Vec::with_capacity(args.len());
    for arg in args {
        let trimmed = arg.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err(DesktopError::InvalidArgument(
                "CLI argument must be 1..128 chars".to_string(),
            ));
        }
        if trimmed.chars().any(|c| {
            matches!(
                c,
                ';' | '&'
                    | '|'
                    | '`'
                    | '$'
                    | '<'
                    | '>'
                    | '('
                    | ')'
                    | '\r'
                    | '\n'
                    | '\0'
                    | '"'
                    | '\''
                    | '\\'
                    | '*'
                    | '?'
                    | '~'
            )
        }) {
            return Err(DesktopError::InvalidArgument(format!(
                "Disallowed shell metacharacter in argument '{trimmed}'"
            )));
        }
        if is_forbidden_runtime_flag(trimmed) {
            return Err(DesktopError::InvalidArgument(format!(
                "Disallowed runtime flag '{trimmed}'"
            )));
        }
        out.push(trimmed.to_string());
    }
    Ok(out)
}

fn is_forbidden_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_this_network = octets[0] == 0;
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 0b0100_0000;
    let is_benchmark = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19);
    let is_reserved_high = octets[0] >= 240;
    is_this_network
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || is_cgnat
        || is_benchmark
        || is_reserved_high
}

fn is_forbidden_ipv6(ip: std::net::Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(v4);
    }
    let segs = ip.segments();
    let is_ula = (segs[0] & 0xfe00) == 0xfc00;
    let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
    let is_site_local_deprecated = (segs[0] & 0xffc0) == 0xfec0;
    let is_v4_compat_prefix = segs[0..6] == [0, 0, 0, 0, 0, 0];
    let is_nat64 = segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0];
    let is_nat64_local = segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001;
    let is_discard_only = segs[0] == 0x0100 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0;
    let is_documentation = segs[0] == 0x2001 && segs[1] == 0x0db8;
    let is_benchmarking = segs[0] == 0x2001 && segs[1] == 0x0002 && segs[2] == 0;
    let is_6to4 = segs[0] == 0x2002;
    let is_teredo = segs[0] == 0x2001 && segs[1] == 0x0000;
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || is_ula
        || is_link_local
        || is_site_local_deprecated
        || is_v4_compat_prefix
        || is_nat64
        || is_nat64_local
        || is_discard_only
        || is_documentation
        || is_benchmarking
        || is_6to4
        || is_teredo
}

pub fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6),
    }
}

fn is_same_configured_api_origin(candidate: &Url, api_base: &Url) -> bool {
    let cand_host = candidate.host_str().map(|h| h.to_ascii_lowercase());
    let api_host = api_base.host_str().map(|h| h.to_ascii_lowercase());
    cand_host == api_host
        && candidate.port_or_known_default() == api_base.port_or_known_default()
        && candidate.scheme() == api_base.scheme()
}

pub fn resolve_and_validate_url(raw_url: &str, api_base_url: &str) -> Result<Url, DesktopError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(DesktopError::UnsafeUrl("Download URL is empty".to_string()));
    }

    let api_base = Url::parse(api_base_url.trim())
        .map_err(|e| DesktopError::UnsafeUrl(format!("Invalid apiBaseUrl: {e}")))?;

    let resolved = if trimmed.starts_with('/') {
        if trimmed.starts_with("//") || trimmed.contains('\\') || trimmed.contains("..") {
            return Err(DesktopError::UnsafeUrl(format!(
                "Unsafe relative download path '{trimmed}'"
            )));
        }
        api_base
            .join(trimmed)
            .map_err(|e| DesktopError::UnsafeUrl(format!("Failed to resolve relative URL: {e}")))?
    } else {
        Url::parse(trimmed)
            .map_err(|e| DesktopError::UnsafeUrl(format!("Invalid URL '{trimmed}': {e}")))?
    };

    validate_resolved_url(&resolved, &api_base)?;
    Ok(resolved)
}

pub fn validate_resolved_url(url: &Url, api_base: &Url) -> Result<(), DesktopError> {
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(DesktopError::UnsafeUrl(format!(
                "Disallowed URL scheme '{other}'"
            )));
        }
    }

    if !url.username().is_empty() || url.password().is_some() {
        return Err(DesktopError::UnsafeUrl(
            "Embedded credentials in URL are forbidden".to_string(),
        ));
    }

    if is_same_configured_api_origin(url, api_base) {
        return Ok(());
    }

    match url.host() {
        Some(Host::Ipv4(ip)) => {
            if is_forbidden_ipv4(ip) {
                return Err(DesktopError::UnsafeUrl(format!(
                    "Private or reserved IPv4 host '{ip}' is blocked"
                )));
            }
        }
        Some(Host::Ipv6(ip)) => {
            if is_forbidden_ipv6(ip) {
                return Err(DesktopError::UnsafeUrl(format!(
                    "Private or reserved IPv6 host '{ip}' is blocked"
                )));
            }
        }
        Some(Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if lower.is_empty()
                || !lower.contains('.')
                || lower.starts_with('.')
                || lower.contains("..")
                || lower == "localhost"
                || lower.ends_with(".localhost")
                || lower.ends_with(".local")
                || lower.ends_with(".internal")
            {
                return Err(DesktopError::UnsafeUrl(format!(
                    "Local, internal, or single-label domain '{domain}' is blocked"
                )));
            }
        }
        None => {
            return Err(DesktopError::UnsafeUrl("URL has no host".to_string()));
        }
    }

    Ok(())
}

pub fn filter_ssrf_safe_addrs(
    host: &str,
    addrs: impl IntoIterator<Item = SocketAddr>,
    allowed_api_host: Option<&str>,
) -> Result<Vec<SocketAddr>, DesktopError> {
    let clean_host = host.trim_end_matches('.').to_ascii_lowercase();
    let allow_api_localhost = allowed_api_host
        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        .is_some_and(|h| h == "localhost" && clean_host == "localhost");

    let safe: Vec<SocketAddr> = addrs
        .into_iter()
        .filter(|addr| {
            let ip = addr.ip();
            if allow_api_localhost && ip.is_loopback() {
                return true;
            }
            !is_forbidden_ip(ip)
        })
        .collect();

    if safe.is_empty() {
        return Err(DesktopError::UnsafeUrl(format!(
            "DNS resolution for '{host}' yielded only forbidden IP addresses"
        )));
    }
    Ok(safe)
}

#[derive(Debug, Clone)]
pub struct SsrfSafeDnsResolver {
    allowed_api_host: Option<String>,
}

impl SsrfSafeDnsResolver {
    pub fn from_api_base(api_base: &Url) -> Self {
        Self {
            allowed_api_host: api_base.host_str().map(ToString::to_string),
        }
    }
}

impl Resolve for SsrfSafeDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        let allowed_api_host = self.allowed_api_host.clone();
        Box::pin(async move {
            let resolved = tokio::net::lookup_host((host.as_str(), 0)).await?;
            let safe = filter_ssrf_safe_addrs(&host, resolved, allowed_api_host.as_deref())
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;
            let addrs: Addrs = Box::new(safe.into_iter());
            Ok(addrs)
        })
    }
}

pub fn build_ssrf_safe_client(api_base: &Url) -> Result<reqwest::Client, DesktopError> {
    let allowed_origin = api_base.clone();
    let resolver = Arc::new(SsrfSafeDnsResolver::from_api_base(api_base));
    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error(std::io::Error::other("Too many HTTP redirects"));
        }
        match validate_resolved_url(attempt.url(), &allowed_origin) {
            Ok(()) => attempt.follow(),
            Err(err) => attempt.error(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                err.to_string(),
            )),
        }
    });

    reqwest::Client::builder()
        .dns_resolver(resolver)
        .redirect(policy)
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(DesktopError::from)
}

pub fn sha256_file_hex(path: &Path) -> Result<String, DesktopError> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn verify_bytes_sha256_constant_time(actual: &[u8; 32], expected: &[u8; 32]) -> bool {
    bool::from(actual.ct_eq(expected))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthenticatedReceiptPayload {
    receipt: InstallReceipt,
    file_manifest: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthenticatedInstallReceipt {
    receipt: InstallReceipt,
    file_manifest: BTreeMap<String, String>,
    hmac_sha256: String,
}

pub fn app_private_dir(install_root: &Path) -> PathBuf {
    if install_root.file_name() == Some(OsStr::new("games")) {
        if let Some(parent) = install_root.parent() {
            if !parent.as_os_str().is_empty() {
                return parent.join(".forkplay-private");
            }
        }
    }
    install_root.join(".forkplay-private")
}

pub fn private_receipt_path(install_root: &Path, slug: &str) -> PathBuf {
    app_private_dir(install_root)
        .join("receipts")
        .join(format!("{slug}.json"))
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed: [u8; 32] = Sha256::digest(key).into();
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_digest: [u8; 32] = inner.finalize().into();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    outer.finalize().into()
}

#[cfg(windows)]
const DPAPI_KEY_PREFIX: &str = "dpapi:v1:";
#[cfg(not(windows))]
const KEYRING_KEY_PREFIX: &str = "keyring:v1:";
#[cfg(not(windows))]
const KEYRING_SERVICE_NAME: &str = "dev.forkplay.desktop";

pub fn wipe_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // SAFETY: Every byte in `buf` is valid and exclusively borrowed for volatile zeroing.
        unsafe {
            std::ptr::write_volatile(b, 0u8);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

fn copy_raw_output_and_optionally_scrub(
    ptr: *mut u8,
    len: u32,
    scrub_source: bool,
) -> Option<Vec<u8>> {
    if ptr.is_null() || len == 0 {
        return None;
    }
    let byte_len = len as usize;
    // SAFETY: Caller guarantees `ptr` is non-null and points to `byte_len` valid bytes.
    let out = unsafe { std::slice::from_raw_parts(ptr, byte_len) }.to_vec();
    if scrub_source {
        // SAFETY: Caller guarantees `ptr` is writable for `byte_len` bytes prior to freeing.
        unsafe {
            let raw_mut = std::slice::from_raw_parts_mut(ptr, byte_len);
            wipe_bytes(raw_mut);
        }
    }
    Some(out)
}

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, DesktopError> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    const ENTROPY: &[u8] = b"forkplay-desktop-receipt-hmac-v1";
    let plain_len = u32::try_from(plain.len())
        .map_err(|_| DesktopError::InvalidArgument("DPAPI plaintext length exceeds u32".into()))?;
    let entropy_len = u32::try_from(ENTROPY.len())
        .map_err(|_| DesktopError::InvalidArgument("DPAPI entropy length exceeds u32".into()))?;
    let data_in = CRYPT_INTEGER_BLOB {
        cbData: plain_len,
        pbData: plain.as_ptr().cast_mut(),
    };
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: entropy_len,
        pbData: ENTROPY.as_ptr().cast_mut(),
    };
    let mut data_out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: Input blobs point to valid slices for the duration of CryptProtectData; output is freed below via LocalFree.
    let ok = unsafe {
        CryptProtectData(
            &data_in,
            std::ptr::null(),
            &entropy_blob,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok == 0 {
        if !data_out.pbData.is_null() {
            // SAFETY: Non-null pbData from CryptProtectData must be freed via LocalFree.
            unsafe {
                LocalFree(data_out.pbData.cast());
            }
        }
        return Err(DesktopError::IoError(format!(
            "DPAPI CryptProtectData failed: {}",
            std::io::Error::last_os_error()
        )));
    }
    let encrypted = copy_raw_output_and_optionally_scrub(data_out.pbData, data_out.cbData, false);
    if !data_out.pbData.is_null() {
        // SAFETY: CryptProtectData allocates data_out.pbData using LocalAlloc.
        unsafe {
            LocalFree(data_out.pbData.cast());
        }
    }
    encrypted.ok_or_else(|| {
        DesktopError::IoError("DPAPI CryptProtectData returned empty ciphertext".to_string())
    })
}

#[cfg(windows)]
fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>, DesktopError> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    const ENTROPY: &[u8] = b"forkplay-desktop-receipt-hmac-v1";
    let cipher_len = u32::try_from(cipher.len()).map_err(|_| {
        DesktopError::ProjectBlocked("DPAPI ciphertext length exceeds u32".to_string())
    })?;
    let entropy_len = u32::try_from(ENTROPY.len()).map_err(|_| {
        DesktopError::ProjectBlocked("DPAPI entropy length exceeds u32".to_string())
    })?;
    let data_in = CRYPT_INTEGER_BLOB {
        cbData: cipher_len,
        pbData: cipher.as_ptr().cast_mut(),
    };
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: entropy_len,
        pbData: ENTROPY.as_ptr().cast_mut(),
    };
    let mut data_out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: Input blobs point to valid slices for the duration of CryptUnprotectData; output is scrubbed & freed below.
    let ok = unsafe {
        CryptUnprotectData(
            &data_in,
            std::ptr::null_mut(),
            &entropy_blob,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok == 0 {
        if !data_out.pbData.is_null() {
            // SAFETY: Non-null pbData from CryptUnprotectData must be freed via LocalFree.
            unsafe {
                LocalFree(data_out.pbData.cast());
            }
        }
        return Err(DesktopError::ProjectBlocked(format!(
            "DPAPI CryptUnprotectData failed: {}",
            std::io::Error::last_os_error()
        )));
    }
    let plain = copy_raw_output_and_optionally_scrub(data_out.pbData, data_out.cbData, true);
    if !data_out.pbData.is_null() {
        // SAFETY: CryptUnprotectData allocates data_out.pbData using LocalAlloc.
        unsafe {
            LocalFree(data_out.pbData.cast());
        }
    }
    plain.ok_or_else(|| {
        DesktopError::ProjectBlocked(
            "DPAPI CryptUnprotectData returned empty plaintext".to_string(),
        )
    })
}

#[cfg(not(windows))]
trait SecretStorageBackend {
    fn store_secret(&self, account: &str, secret_hex: &str) -> Result<(), DesktopError>;
    fn load_secret(&self, account: &str) -> Result<String, DesktopError>;
}

#[cfg(not(windows))]
struct OsSecretStorageBackend;

#[cfg(not(windows))]
fn validate_keyring_account(account: &str) -> Result<&str, DesktopError> {
    let trimmed = account.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(DesktopError::ProjectBlocked(
            "Invalid OS keyring account identifier".to_string(),
        ));
    }
    Ok(trimmed)
}

#[cfg(not(windows))]
impl SecretStorageBackend for OsSecretStorageBackend {
    fn store_secret(&self, account: &str, secret_hex: &str) -> Result<(), DesktopError> {
        use std::process::{Command, Stdio};
        let account = validate_keyring_account(account)?;

        #[cfg(target_os = "macos")]
        {
            let security_bin = Path::new("/usr/bin/security");
            if !security_bin.is_file() {
                return Err(DesktopError::ProcessError(
                    "/usr/bin/security not available".to_string(),
                ));
            }
            let mut cmd = Command::new(security_bin);
            cmd.env_clear();
            for var in ["HOME", "USER", "TMPDIR", "PATH"] {
                if let Ok(val) = std::env::var(var) {
                    cmd.env(var, val);
                }
            }
            let mut child = cmd
                .arg("-i")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| DesktopError::ProcessError(format!("security spawn failed: {e}")))?;
            if let Some(mut stdin) = child.stdin.take() {
                let mut cmd_line = format!(
                    "add-generic-password -U -s {KEYRING_SERVICE_NAME} -a {account} -w {secret_hex}\n"
                );
                let write_res = stdin.write_all(cmd_line.as_bytes());
                // SAFETY: cmd_line holds secret_hex in memory; overwrite before dropping.
                unsafe {
                    wipe_bytes(cmd_line.as_bytes_mut());
                }
                write_res?;
            }
            let output = child.wait_with_output()?;
            let stderr_text = String::from_utf8_lossy(&output.stderr).trim().to_string();
            if !output.status.success() || !stderr_text.is_empty() {
                return Err(DesktopError::ProjectBlocked(format!(
                    "macOS Keychain store failed: {}",
                    if stderr_text.is_empty() {
                        format!("exit status {}", output.status)
                    } else {
                        stderr_text
                    }
                )));
            }
            let mut read_back = self.load_secret(account)?;
            let matches = bool::from(read_back.as_bytes().ct_eq(secret_hex.as_bytes()));
            // SAFETY: read_back contains secret_hex; overwrite before dropping.
            unsafe {
                wipe_bytes(read_back.as_bytes_mut());
            }
            if !matches {
                return Err(DesktopError::ProjectBlocked(
                    "macOS Keychain store verification failed: read-back mismatch".to_string(),
                ));
            }
            Ok(())
        }

        #[cfg(not(target_os = "macos"))]
        {
            let secret_tool = Path::new("/usr/bin/secret-tool");
            if !secret_tool.is_file() {
                return Err(DesktopError::ProcessError(
                    "/usr/bin/secret-tool not available".to_string(),
                ));
            }
            let mut cmd = Command::new(secret_tool);
            cmd.env_clear();
            for var in [
                "HOME",
                "USER",
                "XDG_RUNTIME_DIR",
                "DBUS_SESSION_BUS_ADDRESS",
                "PATH",
            ] {
                if let Ok(val) = std::env::var(var) {
                    cmd.env(var, val);
                }
            }
            let mut child = cmd
                .args([
                    "store",
                    "--label=ForkPlay Desktop Receipt Key",
                    "service",
                    KEYRING_SERVICE_NAME,
                    "account",
                    account,
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| {
                    DesktopError::ProcessError(format!("secret-tool spawn failed: {e}"))
                })?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(secret_hex.as_bytes())?;
            }
            let output = child.wait_with_output()?;
            if !output.status.success() {
                return Err(DesktopError::ProjectBlocked(format!(
                    "Linux Secret Service store failed: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                )));
            }
            Ok(())
        }
    }

    fn load_secret(&self, account: &str) -> Result<String, DesktopError> {
        use std::process::{Command, Stdio};
        let account = validate_keyring_account(account)?;

        #[cfg(target_os = "macos")]
        {
            let security_bin = Path::new("/usr/bin/security");
            if !security_bin.is_file() {
                return Err(DesktopError::ProjectBlocked(
                    "/usr/bin/security not available".to_string(),
                ));
            }
            let mut cmd = Command::new(security_bin);
            cmd.env_clear();
            for var in ["HOME", "USER", "TMPDIR", "PATH"] {
                if let Ok(val) = std::env::var(var) {
                    cmd.env(var, val);
                }
            }
            let output = cmd
                .args([
                    "find-generic-password",
                    "-s",
                    KEYRING_SERVICE_NAME,
                    "-a",
                    account,
                    "-w",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .map_err(|e| DesktopError::ProjectBlocked(format!("security failed: {e}")))?;
            if !output.status.success() {
                return Err(DesktopError::ProjectBlocked(
                    "macOS Keychain lookup failed".to_string(),
                ));
            }
            let val = String::from_utf8(output.stdout)
                .map_err(|_| DesktopError::ProjectBlocked("Invalid UTF-8 from Keychain".into()))?;
            Ok(val.trim().to_string())
        }

        #[cfg(not(target_os = "macos"))]
        {
            let secret_tool = Path::new("/usr/bin/secret-tool");
            if !secret_tool.is_file() {
                return Err(DesktopError::ProjectBlocked(
                    "/usr/bin/secret-tool not available".to_string(),
                ));
            }
            let mut cmd = Command::new(secret_tool);
            cmd.env_clear();
            for var in [
                "HOME",
                "USER",
                "XDG_RUNTIME_DIR",
                "DBUS_SESSION_BUS_ADDRESS",
                "PATH",
            ] {
                if let Ok(val) = std::env::var(var) {
                    cmd.env(var, val);
                }
            }
            let output = cmd
                .args([
                    "lookup",
                    "service",
                    KEYRING_SERVICE_NAME,
                    "account",
                    account,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .map_err(|e| DesktopError::ProjectBlocked(format!("secret-tool failed: {e}")))?;
            if !output.status.success() {
                return Err(DesktopError::ProjectBlocked(
                    "Linux Secret Service lookup failed".to_string(),
                ));
            }
            let val = String::from_utf8(output.stdout).map_err(|_| {
                DesktopError::ProjectBlocked("Invalid UTF-8 from Secret Service".into())
            })?;
            Ok(val.trim().to_string())
        }
    }
}

#[cfg(not(windows))]
fn serialize_hmac_key_with_backend(
    key: &[u8; 32],
    backend: &dyn SecretStorageBackend,
) -> Result<String, DesktopError> {
    let account = format!("forkplay-receipt-hmac-{}", Uuid::new_v4().simple());
    let mut secret_hex = hex::encode(key);
    let stored = backend.store_secret(&account, &secret_hex);
    if stored.is_ok() {
        // SAFETY: secret_hex is immediately cleared after wiping.
        unsafe {
            wipe_bytes(secret_hex.as_bytes_mut());
        }
        return Ok(format!("{KEYRING_KEY_PREFIX}{account}"));
    }
    // Safe fallback when no OS keyring daemon is available (e.g. headless CI/container);
    // caller enforces strict 0600 permissions on hmac.key inside 0700 .forkplay-private.
    Ok(secret_hex)
}

#[cfg(not(windows))]
fn deserialize_hmac_key_with_backend(
    raw: &str,
    backend: &dyn SecretStorageBackend,
) -> Result<[u8; 32], DesktopError> {
    let trimmed = raw.trim();
    if let Some(account) = trimmed.strip_prefix(KEYRING_KEY_PREFIX) {
        let mut secret_hex = backend.load_secret(account)?;
        let res = validate_sha256_hex(&secret_hex);
        // SAFETY: secret_hex is dropped immediately after wiping.
        unsafe {
            wipe_bytes(secret_hex.as_bytes_mut());
        }
        return res;
    }
    validate_sha256_hex(trimmed)
}

fn serialize_hmac_key_for_disk(key: &[u8; 32]) -> Result<String, DesktopError> {
    #[cfg(windows)]
    {
        let protected = dpapi_protect(key)?;
        Ok(format!(
            "{DPAPI_KEY_PREFIX}{}",
            BASE64_STANDARD.encode(protected)
        ))
    }
    #[cfg(not(windows))]
    {
        serialize_hmac_key_with_backend(key, &OsSecretStorageBackend)
    }
}

fn deserialize_hmac_key_from_disk(raw: &str) -> Result<[u8; 32], DesktopError> {
    let trimmed = raw.trim();
    #[cfg(windows)]
    {
        let b64 = trimmed.strip_prefix(DPAPI_KEY_PREFIX).ok_or_else(|| {
            DesktopError::ProjectBlocked(
                "Receipt HMAC key must be DPAPI-protected on Windows".to_string(),
            )
        })?;
        let cipher = BASE64_STANDARD.decode(b64).map_err(|e| {
            DesktopError::ProjectBlocked(format!("Corrupt DPAPI receipt HMAC key: {e}"))
        })?;
        let mut plain = dpapi_unprotect(&cipher)?;
        let res: Result<[u8; 32], DesktopError> = plain.as_slice().try_into().map_err(|_| {
            DesktopError::ProjectBlocked("Invalid decrypted receipt HMAC key length".to_string())
        });
        wipe_bytes(&mut plain);
        res
    }
    #[cfg(not(windows))]
    {
        deserialize_hmac_key_with_backend(trimmed, &OsSecretStorageBackend)
    }
}

fn load_or_create_hmac_key(install_root: &Path) -> Result<[u8; 32], DesktopError> {
    let private_dir = app_private_dir(install_root);
    fs::create_dir_all(&private_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&private_dir, fs::Permissions::from_mode(0o700));
    }

    let key_path = private_dir.join("hmac.key");
    if key_path.is_file() {
        return load_existing_hmac_key(install_root);
    }

    let mut key = [0u8; 32];
    let u1 = Uuid::new_v4();
    let u2 = Uuid::new_v4();
    key[..16].copy_from_slice(u1.as_bytes());
    key[16..].copy_from_slice(u2.as_bytes());
    let mut encoded = match serialize_hmac_key_for_disk(&key) {
        Ok(val) => val,
        Err(err) => {
            wipe_bytes(&mut key);
            return Err(err);
        }
    };

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }

    match open_opts.open(&key_path) {
        Ok(mut file) => {
            let write_res = file
                .write_all(encoded.as_bytes())
                .and_then(|()| file.sync_all());
            // SAFETY: encoded may contain hex fallback material; wipe before dropping.
            unsafe {
                wipe_bytes(encoded.as_bytes_mut());
            }
            if let Err(err) = write_res {
                wipe_bytes(&mut key);
                return Err(DesktopError::from(err));
            }
            Ok(key)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            // SAFETY: encoded may contain hex fallback material; wipe before dropping.
            unsafe {
                wipe_bytes(encoded.as_bytes_mut());
            }
            wipe_bytes(&mut key);
            load_existing_hmac_key(install_root)
        }
        Err(err) => {
            // SAFETY: encoded may contain hex fallback material; wipe before dropping.
            unsafe {
                wipe_bytes(encoded.as_bytes_mut());
            }
            wipe_bytes(&mut key);
            Err(DesktopError::from(err))
        }
    }
}

fn load_existing_hmac_key(install_root: &Path) -> Result<[u8; 32], DesktopError> {
    let key_path = app_private_dir(install_root).join("hmac.key");
    let meta = fs::symlink_metadata(&key_path).map_err(|_| {
        DesktopError::ProjectBlocked("Missing desktop receipt HMAC key".to_string())
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(DesktopError::ProjectBlocked(
            "Invalid desktop receipt HMAC key file".to_string(),
        ));
    }
    let mut raw = fs::read_to_string(&key_path)?;
    let res = deserialize_hmac_key_from_disk(&raw);
    // SAFETY: raw may contain hex fallback material; wipe before dropping.
    unsafe {
        wipe_bytes(raw.as_bytes_mut());
    }
    res
}

fn collect_manifest_recursive(
    base_dir: &Path,
    rel_prefix: &str,
    out: &mut BTreeMap<String, String>,
) -> Result<(), DesktopError> {
    for entry in fs::read_dir(base_dir)? {
        let entry = entry?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if meta.file_type().is_symlink() {
            return Err(DesktopError::ZipSlip(format!(
                "Symlink detected inside installed game directory: '{}'",
                path.display()
            )));
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with('.') || name.ends_with(' ') || is_windows_reserved_name(&name) {
            return Err(DesktopError::ZipSlip(format!(
                "Unsafe filename detected inside installed game directory: '{name}'"
            )));
        }
        let rel = if rel_prefix.is_empty() {
            name
        } else {
            format!("{rel_prefix}/{name}")
        };
        if meta.is_dir() {
            collect_manifest_recursive(&path, &rel, out)?;
        } else if meta.is_file() {
            let digest = sha256_file_hex(&path)?;
            out.insert(rel, digest);
        } else {
            return Err(DesktopError::ZipSlip(format!(
                "Non-regular file detected inside installed game directory: '{rel}'"
            )));
        }
    }
    Ok(())
}

pub fn collect_dir_file_manifest(dir: &Path) -> Result<BTreeMap<String, String>, DesktopError> {
    let mut manifest = BTreeMap::new();
    collect_manifest_recursive(dir, "", &mut manifest)?;
    Ok(manifest)
}

pub fn write_authenticated_install_receipt(
    install_root: &Path,
    receipt: &InstallReceipt,
    install_dir: &Path,
) -> Result<(), DesktopError> {
    validate_slug(&receipt.slug)?;
    let key = load_or_create_hmac_key(install_root)?;
    let file_manifest = collect_dir_file_manifest(install_dir)?;
    let payload = AuthenticatedReceiptPayload {
        receipt: receipt.clone(),
        file_manifest: file_manifest.clone(),
    };
    let payload_bytes = serde_json::to_vec(&payload)?;
    let mac = hmac_sha256(&key, &payload_bytes);
    let auth_receipt = AuthenticatedInstallReceipt {
        receipt: receipt.clone(),
        file_manifest,
        hmac_sha256: hex::encode(mac),
    };

    let receipt_path = private_receipt_path(install_root, &receipt.slug);
    if let Some(parent) = receipt_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let receipt_tmp = receipt_path.with_extension(format!("json.{}.tmp", Uuid::new_v4()));
    fs::write(&receipt_tmp, serde_json::to_vec_pretty(&auth_receipt)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&receipt_tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&receipt_tmp, &receipt_path)?;
    Ok(())
}

fn read_authenticated_install_receipt(
    install_root: &Path,
    slug: &str,
) -> Result<AuthenticatedInstallReceipt, DesktopError> {
    validate_slug(slug)?;
    let receipt_path = private_receipt_path(install_root, slug);
    if !receipt_path.is_file() {
        return Err(DesktopError::NotInstalled(slug.to_string()));
    }
    let key = load_existing_hmac_key(install_root)?;
    let bytes = fs::read(&receipt_path)?;
    let auth_receipt: AuthenticatedInstallReceipt = serde_json::from_slice(&bytes)?;
    if auth_receipt.receipt.slug != slug {
        return Err(DesktopError::InvalidArgument(
            "Receipt slug mismatch".to_string(),
        ));
    }

    let provided_mac = validate_sha256_hex(&auth_receipt.hmac_sha256)?;
    let payload = AuthenticatedReceiptPayload {
        receipt: auth_receipt.receipt.clone(),
        file_manifest: auth_receipt.file_manifest.clone(),
    };
    let payload_bytes = serde_json::to_vec(&payload)?;
    let expected_mac = hmac_sha256(&key, &payload_bytes);
    if !verify_bytes_sha256_constant_time(&expected_mac, &provided_mac) {
        return Err(DesktopError::ChecksumMismatch {
            expected: hex::encode(expected_mac),
            actual: auth_receipt.hmac_sha256,
        });
    }

    Ok(auth_receipt)
}

pub fn extract_zip_safe(archive_path: &Path, dest_dir: &Path) -> Result<(), DesktopError> {
    let file = File::open(archive_path)?;
    let mut archive = zip::ZipArchive::new(file)?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(DesktopError::ArchiveError(format!(
            "Archive exceeds maximum entry count ({} > {MAX_ZIP_ENTRIES})",
            archive.len()
        )));
    }
    fs::create_dir_all(dest_dir)?;

    let mut seen_lower_paths = HashSet::with_capacity(archive.len());
    let mut total_uncompressed: u64 = 0;

    for idx in 0..archive.len() {
        let entry = archive.by_index(idx)?;
        let raw_name = entry.name().to_string();

        if let Some(mode) = entry.unix_mode() {
            if (mode & 0o170_000) == 0o120_000 {
                return Err(DesktopError::ZipSlip(format!(
                    "Symlink archive entry rejected: '{raw_name}'"
                )));
            }
        }
        if entry.is_symlink() {
            return Err(DesktopError::ZipSlip(format!(
                "Symlink archive entry rejected: '{raw_name}'"
            )));
        }

        let trimmed_name = raw_name.trim_end_matches('/');
        if trimmed_name.is_empty() && entry.is_dir() {
            continue;
        }

        let rel_path = validate_safe_relative_path(trimmed_name)?;
        let depth = rel_path.components().count();
        if depth > MAX_PATH_DEPTH {
            return Err(DesktopError::ArchiveError(format!(
                "Archive path depth ({depth}) exceeds maximum ({MAX_PATH_DEPTH}): '{raw_name}'"
            )));
        }

        let canonical_rel = trimmed_name.trim().to_ascii_lowercase();
        if !seen_lower_paths.insert(canonical_rel) {
            return Err(DesktopError::ArchiveError(format!(
                "Case-insensitive archive path collision rejected: '{raw_name}'"
            )));
        }

        let out_path = dest_dir.join(&rel_path);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)?;
            continue;
        }

        let declared_size = entry.size();
        let compressed_size = entry.compressed_size();
        if declared_size > MAX_SINGLE_FILE_BYTES {
            return Err(DesktopError::ArchiveError(format!(
                "Archive entry '{raw_name}' exceeds max single file size ({declared_size} > {MAX_SINGLE_FILE_BYTES})"
            )));
        }
        if declared_size > 0 && compressed_size == 0 {
            return Err(DesktopError::ArchiveError(format!(
                "Archive entry '{raw_name}' has invalid zero compressed size"
            )));
        }
        if compressed_size > 0 && (declared_size / compressed_size) > MAX_COMPRESSION_RATIO {
            return Err(DesktopError::ArchiveError(format!(
                "Archive entry '{raw_name}' exceeds max compression ratio ({MAX_COMPRESSION_RATIO}:1)"
            )));
        }

        let remaining_total = MAX_TOTAL_UNCOMPRESSED_BYTES.saturating_sub(total_uncompressed);
        if declared_size > remaining_total {
            return Err(DesktopError::ArchiveError(format!(
                "Archive exceeds max total uncompressed size ({MAX_TOTAL_UNCOMPRESSED_BYTES} bytes)"
            )));
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }

        let ratio_cap = compressed_size.saturating_mul(MAX_COMPRESSION_RATIO);
        let read_cap = std::cmp::min(
            std::cmp::min(MAX_SINGLE_FILE_BYTES, remaining_total),
            ratio_cap,
        )
        .saturating_add(1);
        let mut limited = entry.take(read_cap);
        let mut out_file = File::create(&out_path)?;
        let copied_bytes = std::io::copy(&mut limited, &mut out_file)?;
        out_file.flush()?;

        if copied_bytes > MAX_SINGLE_FILE_BYTES {
            return Err(DesktopError::ArchiveError(format!(
                "Archive entry '{raw_name}' decompressed beyond max single file size ({MAX_SINGLE_FILE_BYTES} bytes)"
            )));
        }
        if copied_bytes > remaining_total {
            return Err(DesktopError::ArchiveError(format!(
                "Archive decompressed beyond max total size ({MAX_TOTAL_UNCOMPRESSED_BYTES} bytes)"
            )));
        }
        if copied_bytes > 0 && compressed_size == 0 {
            return Err(DesktopError::ArchiveError(format!(
                "Archive entry '{raw_name}' decompressed from zero compressed bytes"
            )));
        }
        if compressed_size > 0 && (copied_bytes / compressed_size) > MAX_COMPRESSION_RATIO {
            return Err(DesktopError::ArchiveError(format!(
                "Archive entry '{raw_name}' actual compression ratio exceeded ({MAX_COMPRESSION_RATIO}:1)"
            )));
        }

        total_uncompressed = total_uncompressed
            .checked_add(copied_bytes)
            .ok_or_else(|| DesktopError::ArchiveError("Archive size overflow".to_string()))?;
    }

    Ok(())
}

fn build_download_request(
    client: &reqwest::Client,
    download_url: &Url,
    api_base: &Url,
    auth_token: Option<&str>,
    release_access_token: Option<&str>,
) -> reqwest::RequestBuilder {
    let mut req = client.get(download_url.clone());
    if is_same_configured_api_origin(download_url, api_base) {
        if let Some(token) = auth_token.filter(|t| !t.trim().is_empty()) {
            req = req.bearer_auth(token.trim());
        }
        if let Some(rel_token) = release_access_token.filter(|t| !t.trim().is_empty()) {
            req = req.header("X-Release-Access-Token", rel_token.trim());
        }
    }
    req
}

async fn download_and_hash_with_limit(
    dl_resp: reqwest::Response,
    part_path: &Path,
    max_bytes: u64,
) -> Result<[u8; 32], DesktopError> {
    if !dl_resp.status().is_success() {
        return Err(DesktopError::NetworkError(format!(
            "Artifact download failed with HTTP {}",
            dl_resp.status()
        )));
    }
    if let Some(content_len) = dl_resp.content_length() {
        if content_len > max_bytes {
            return Err(DesktopError::ArchiveError(format!(
                "Download Content-Length ({content_len} bytes) exceeds maximum allowed ({max_bytes} bytes)"
            )));
        }
    }

    let mut hasher = Sha256::new();
    let mut downloaded_bytes: u64 = 0;
    {
        let mut part_file = File::create(part_path)?;
        let mut stream = dl_resp.bytes_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(err) => {
                    let _ = fs::remove_file(part_path);
                    return Err(DesktopError::NetworkError(err.to_string()));
                }
            };
            downloaded_bytes = downloaded_bytes
                .checked_add(chunk.len() as u64)
                .ok_or_else(|| {
                    let _ = fs::remove_file(part_path);
                    DesktopError::ArchiveError("Download size overflow".to_string())
                })?;
            if downloaded_bytes > max_bytes {
                let _ = fs::remove_file(part_path);
                return Err(DesktopError::ArchiveError(format!(
                    "Download exceeded maximum allowed size ({max_bytes} bytes)"
                )));
            }
            hasher.update(&chunk);
            if let Err(err) = part_file.write_all(&chunk) {
                let _ = fs::remove_file(part_path);
                return Err(DesktopError::IoError(err.to_string()));
            }
        }
        part_file.flush()?;
    }

    Ok(hasher.finalize().into())
}

pub async fn fetch_and_verify_release_manifest(
    slug: &str,
    asset_id: Option<&str>,
    api_base_url: &str,
    auth_token: Option<&str>,
) -> Result<VerifiedNativeRelease, DesktopError> {
    validate_slug(slug)?;
    let parsed_asset_id = validate_mandatory_asset_id(asset_id)?;
    let verifying_key = trusted_manifest_verifying_key()?;

    let api_base = Url::parse(api_base_url.trim())
        .map_err(|e| DesktopError::UnsafeUrl(format!("Invalid apiBaseUrl: {e}")))?;
    let client = build_ssrf_safe_client(&api_base)?;

    let canonical_asset_id = parsed_asset_id.hyphenated().to_string();
    let access_url = api_base
        .join(&format!("/api/releases/{canonical_asset_id}/access"))
        .map_err(|e| DesktopError::UnsafeUrl(e.to_string()))?;
    let mut req_builder = client.get(access_url);
    if let Some(token) = auth_token.filter(|t| !t.trim().is_empty()) {
        req_builder = req_builder.bearer_auth(token.trim());
    }
    let resp = req_builder.send().await?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if status.as_u16() == 403 {
            return Err(DesktopError::ProjectBlocked(body));
        }
        return Err(DesktopError::NetworkError(format!(
            "Release access endpoint returned {status}: {body}"
        )));
    }
    let access: ReleaseAccessResponse = resp.json().await?;
    if access.project_slug != slug {
        return Err(DesktopError::InvalidArgument(format!(
            "Asset belongs to '{}' rather than '{}'",
            access.project_slug, slug
        )));
    }
    if let Some(resp_asset_id) = access.asset_id.as_deref() {
        if !resp_asset_id.eq_ignore_ascii_case(&canonical_asset_id) {
            return Err(DesktopError::ProjectBlocked(format!(
                "Release access assetId '{}' does not match requested '{}'",
                resp_asset_id, canonical_asset_id
            )));
        }
    }
    if access.kind.as_deref() != Some("BUILD_BINARY") {
        return Err(DesktopError::ProjectBlocked(format!(
            "Release asset kind '{}' is not BUILD_BINARY",
            access.kind.as_deref().unwrap_or("missing")
        )));
    }
    if access.trust_tier == "BLOCKED" {
        return Err(DesktopError::ProjectBlocked(
            "Release trustTier is BLOCKED".to_string(),
        ));
    }

    let manifest_payload = access
        .manifest_payload
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DesktopError::ProjectBlocked(
                "Missing signed manifestPayload in release access response".to_string(),
            )
        })?;
    let manifest_signature = access
        .manifest_signature
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DesktopError::ProjectBlocked(
                "Missing Ed25519 manifestSignature in release access response".to_string(),
            )
        })?;

    let manifest = verify_signed_manifest(manifest_payload, manifest_signature, &verifying_key)?;
    if manifest.project_slug != slug {
        return Err(DesktopError::ProjectBlocked(format!(
            "Signed manifest slug '{}' does not match requested '{}'",
            manifest.project_slug, slug
        )));
    }
    if !manifest.asset_id.eq_ignore_ascii_case(&canonical_asset_id) {
        return Err(DesktopError::ProjectBlocked(format!(
            "Signed manifest assetId '{}' does not match requested '{}'",
            manifest.asset_id, canonical_asset_id
        )));
    }
    if manifest.trust_tier == "BLOCKED" {
        return Err(DesktopError::ProjectBlocked(
            "Signed manifest trustTier is BLOCKED".to_string(),
        ));
    }
    if manifest.version_tag != access.version_tag
        || manifest.download_url != access.url
        || manifest.trust_tier != access.trust_tier
    {
        return Err(DesktopError::ProjectBlocked(
            "Release access metadata does not match signed manifest".to_string(),
        ));
    }

    let expected_sha_str = manifest.sha256.trim().to_ascii_lowercase();
    let expected_digest = validate_sha256_hex(&expected_sha_str)?;
    if let Some(access_sha) = access
        .sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !access_sha.eq_ignore_ascii_case(&expected_sha_str) {
            return Err(DesktopError::ProjectBlocked(
                "Release access SHA-256 does not match signed manifest".to_string(),
            ));
        }
    }

    let entrypoint_rel = validate_entrypoint_for_runtime(&manifest.entrypoint, manifest.runtime)?;
    let clean_args = validate_cli_args(&manifest.args)?;
    let download_url = resolve_and_validate_url(&manifest.download_url, api_base_url)?;

    Ok(VerifiedNativeRelease {
        slug: manifest.project_slug,
        asset_id: canonical_asset_id,
        version_tag: manifest.version_tag,
        runtime: manifest.runtime,
        archive_type: manifest.archive_type,
        entrypoint: manifest.entrypoint.trim().to_string(),
        entrypoint_rel,
        args: clean_args,
        expected_sha256: expected_sha_str,
        expected_digest,
        download_url,
        trust_tier: manifest.trust_tier,
        access_token: access.access_token.filter(|t| !t.trim().is_empty()),
    })
}

pub async fn install_verified_native_game(
    verified: VerifiedNativeRelease,
    api_base_url: &str,
    install_root: &Path,
    auth_token: Option<&str>,
) -> Result<InstallReceipt, DesktopError> {
    let api_base = Url::parse(api_base_url.trim())
        .map_err(|e| DesktopError::UnsafeUrl(format!("Invalid apiBaseUrl: {e}")))?;
    let client = build_ssrf_safe_client(&api_base)?;

    let tmp_root = install_root.join(".tmp");
    fs::create_dir_all(&tmp_root)?;
    let part_path = tmp_root.join(format!("{}.part", Uuid::new_v4()));

    let dl_resp = build_download_request(
        &client,
        &verified.download_url,
        &api_base,
        auth_token,
        verified.access_token.as_deref(),
    )
    .send()
    .await?;
    let actual_bytes =
        download_and_hash_with_limit(dl_resp, &part_path, MAX_NATIVE_DOWNLOAD_BYTES).await?;
    let actual_hex = hex::encode(actual_bytes);
    if !verify_bytes_sha256_constant_time(&actual_bytes, &verified.expected_digest) {
        let _ = fs::remove_file(&part_path);
        return Err(DesktopError::ChecksumMismatch {
            expected: verified.expected_sha256,
            actual: actual_hex,
        });
    }

    let stage_dir = tmp_root.join(format!("extract-{}", Uuid::new_v4()));
    let extract_res = match verified.archive_type {
        ArchiveType::Zip => extract_zip_safe(&part_path, &stage_dir),
        ArchiveType::Raw => {
            let target = stage_dir.join(&verified.entrypoint_rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(&part_path, &target)?;
            Ok(())
        }
        ArchiveType::TarGz => Err(DesktopError::ArchiveError(
            "tar.gz archives require tar feature; use zip or raw".to_string(),
        )),
    };

    let _ = fs::remove_file(&part_path);
    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    let staged_entry = stage_dir.join(&verified.entrypoint_rel);
    if !staged_entry.is_file() {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(DesktopError::InvalidEntrypoint(format!(
            "Entrypoint '{}' not found in extracted archive",
            verified.entrypoint
        )));
    }
    if let Err(err) = validate_entrypoint_magic_bytes(&staged_entry, verified.runtime) {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    let entrypoint_sha256 = sha256_file_hex(&staged_entry)?;

    let install_dir = install_root.join(&verified.slug);
    if install_dir.exists() {
        fs::remove_dir_all(&install_dir)?;
    }
    if let Some(parent) = install_dir.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&stage_dir, &install_dir)?;

    let receipt = InstallReceipt {
        slug: verified.slug,
        title: None,
        asset_id: Some(verified.asset_id),
        version: verified.version_tag,
        runtime: verified.runtime,
        archive_type: verified.archive_type,
        sha256: verified.expected_sha256,
        entrypoint: verified.entrypoint,
        entrypoint_sha256,
        args: verified.args,
        installed_at: now_iso8601(),
    };

    write_authenticated_install_receipt(install_root, &receipt, &install_dir)?;

    Ok(receipt)
}

pub async fn install_native_game(
    request: InstallGameRequest,
    api_base_url: &str,
    install_root: &Path,
    auth_token: Option<&str>,
) -> Result<InstallReceipt, DesktopError> {
    let verified = fetch_and_verify_release_manifest(
        &request.slug,
        request.asset_id.as_deref(),
        api_base_url,
        auth_token,
    )
    .await?;
    install_verified_native_game(verified, api_base_url, install_root, auth_token).await
}

pub fn read_install_receipt(
    install_root: &Path,
    slug: &str,
) -> Result<InstallReceipt, DesktopError> {
    Ok(read_authenticated_install_receipt(install_root, slug)?.receipt)
}

pub fn verify_installed_game_integrity(
    install_root: &Path,
    slug: &str,
) -> Result<(InstallReceipt, PathBuf, PathBuf), DesktopError> {
    let auth_receipt = read_authenticated_install_receipt(install_root, slug)?;
    let receipt = auth_receipt.receipt;
    let entry_rel = validate_entrypoint_for_runtime(&receipt.entrypoint, receipt.runtime)?;
    let _ = validate_cli_args(&receipt.args)?;
    let expected_entry_bytes = validate_sha256_hex(&receipt.entrypoint_sha256)?;

    let install_dir = install_root.join(slug);
    if !install_dir.is_dir() {
        return Err(DesktopError::NotInstalled(slug.to_string()));
    }
    let canonical_dir = fs::canonicalize(&install_dir)?;
    let candidate_entry = canonical_dir.join(&entry_rel);
    if !candidate_entry.is_file() {
        return Err(DesktopError::InvalidEntrypoint(format!(
            "Missing entrypoint '{}'",
            receipt.entrypoint
        )));
    }
    let canonical_entry = fs::canonicalize(&candidate_entry)?;
    if !canonical_entry.starts_with(&canonical_dir) {
        return Err(DesktopError::ZipSlip(
            "Entrypoint escaped install directory".to_string(),
        ));
    }

    validate_entrypoint_magic_bytes(&canonical_entry, receipt.runtime)?;

    let actual_manifest = collect_dir_file_manifest(&canonical_dir)?;
    let entry_rel_norm = receipt.entrypoint.trim().to_string();
    let manifested_entry_sha =
        auth_receipt
            .file_manifest
            .get(&entry_rel_norm)
            .ok_or_else(|| {
                DesktopError::InvalidEntrypoint(format!(
                    "Entrypoint '{entry_rel_norm}' missing from authenticated file manifest"
                ))
            })?;
    let manifested_entry_bytes = validate_sha256_hex(manifested_entry_sha)?;
    if !verify_bytes_sha256_constant_time(&manifested_entry_bytes, &expected_entry_bytes) {
        return Err(DesktopError::ChecksumMismatch {
            expected: receipt.entrypoint_sha256.clone(),
            actual: manifested_entry_sha.clone(),
        });
    }

    for (rel_path, expected_hex) in &auth_receipt.file_manifest {
        let expected_bytes = validate_sha256_hex(expected_hex)?;
        let actual_hex =
            actual_manifest
                .get(rel_path)
                .ok_or_else(|| DesktopError::ChecksumMismatch {
                    expected: expected_hex.clone(),
                    actual: format!("missing:{rel_path}"),
                })?;
        let actual_bytes = validate_sha256_hex(actual_hex)?;
        if !verify_bytes_sha256_constant_time(&actual_bytes, &expected_bytes) {
            return Err(DesktopError::ChecksumMismatch {
                expected: expected_hex.clone(),
                actual: actual_hex.clone(),
            });
        }
    }

    for extra_rel in actual_manifest.keys() {
        if !auth_receipt.file_manifest.contains_key(extra_rel) {
            return Err(DesktopError::ChecksumMismatch {
                expected: "manifested-only".to_string(),
                actual: format!("unmanifested:{extra_rel}"),
            });
        }
    }

    Ok((receipt, canonical_dir, canonical_entry))
}

pub fn list_installed_games(
    install_root: &Path,
    running_slugs: &std::collections::HashSet<String>,
) -> Result<Vec<InstalledGameSummary>, DesktopError> {
    if !install_root.exists() {
        return Ok(Vec::new());
    }

    let mut items = Vec::new();
    for entry in fs::read_dir(install_root)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        if validate_slug(name).is_err() {
            continue;
        }
        if let Ok(receipt) = read_install_receipt(install_root, name) {
            let verified = verify_installed_game_integrity(install_root, name).is_ok();
            items.push(InstalledGameSummary {
                slug: receipt.slug.clone(),
                title: receipt.title,
                version: receipt.version,
                runtime: receipt.runtime,
                sha256: receipt.sha256,
                entrypoint: receipt.entrypoint,
                entrypoint_sha256: receipt.entrypoint_sha256,
                installed_at: receipt.installed_at,
                verified,
                running: running_slugs.contains(&receipt.slug),
                install_dir: path.to_string_lossy().to_string(),
            });
        }
    }

    items.sort_by(|a, b| a.slug.cmp(&b.slug));
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        http::{header, StatusCode},
        response::{IntoResponse, Redirect},
        routing::get,
        Json, Router,
    };
    use ed25519_dalek::Signer;
    use std::io::Cursor;
    use tempfile::tempdir;
    use zip::write::SimpleFileOptions;

    #[allow(clippy::too_many_arguments)]
    fn sign_test_access_json(
        asset_id: &str,
        slug: &str,
        version_tag: &str,
        kind: &str,
        runtime: NativeRuntime,
        archive_type: ArchiveType,
        entrypoint: &str,
        args: Vec<String>,
        sha256: Option<&str>,
        url: &str,
        trust_tier: &str,
        access_token: Option<&str>,
    ) -> serde_json::Value {
        let manifest = ForkPlayNativeManifestV1 {
            v: 1,
            project_slug: slug.to_string(),
            asset_id: asset_id.to_string(),
            version_tag: version_tag.to_string(),
            kind: "BUILD_BINARY".to_string(),
            runtime,
            archive_type,
            entrypoint: entrypoint.to_string(),
            args,
            sha256: sha256.unwrap_or("").to_string(),
            download_url: url.to_string(),
            trust_tier: trust_tier.to_string(),
        };
        let payload = serde_json::to_string(&manifest).expect("canonical manifest");
        let sig = dev_manifest_signing_key().sign(payload.as_bytes());
        serde_json::json!({
            "assetId": asset_id,
            "projectSlug": slug,
            "versionTag": version_tag,
            "title": "Native",
            "kind": kind,
            "url": url,
            "sha256": sha256,
            "trustTier": trust_tier,
            "unlockStatus": "PUBLIC_FORKABLE",
            "accessToken": access_token,
            "manifestPayload": payload,
            "manifestSignature": hex::encode(sig.to_bytes()),
        })
    }

    fn build_test_zip(entries: &[(&str, &[u8])]) -> (Vec<u8>, String) {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut buf);
            let opts = SimpleFileOptions::default();
            for (name, data) in entries {
                zw.start_file(*name, opts).expect("start zip file");
                zw.write_all(data).expect("write zip data");
            }
            zw.finish().expect("finish zip");
        }
        let bytes = buf.into_inner();
        let digest = hex::encode(Sha256::digest(&bytes));
        (bytes, digest)
    }

    #[test]
    fn rejects_unsafe_urls_and_ssrf_targets() {
        let api = "http://localhost:3001";
        assert!(resolve_and_validate_url("file:///etc/passwd", api).is_err());
        assert!(resolve_and_validate_url("javascript:alert(1)", api).is_err());
        assert!(resolve_and_validate_url("http://127.0.0.1:9999/evil.zip", api).is_err());
        assert!(resolve_and_validate_url("http://169.254.169.254/latest/meta-data", api).is_err());
        assert!(resolve_and_validate_url("http://10.0.0.5/bundle.zip", api).is_err());
        assert!(resolve_and_validate_url("http://user:pass@example.com/a.zip", api).is_err());
        assert!(resolve_and_validate_url("/api/../secret", api).is_err());

        // Matching configured apiBaseUrl relative or absolute is allowed
        let ok_rel =
            resolve_and_validate_url("/api/projects/eyes-of-a-squirrel/native-bundle", api)
                .expect("relative api route allowed");
        assert_eq!(
            ok_rel.as_str(),
            "http://localhost:3001/api/projects/eyes-of-a-squirrel/native-bundle"
        );
        assert!(
            resolve_and_validate_url("https://github.com/org/repo/releases/v1.zip", api).is_ok()
        );
    }

    #[test]
    fn bearer_auth_and_release_access_token_are_only_attached_for_configured_api_origin() {
        let api_base = Url::parse("http://localhost:3001").expect("api base");
        let client = build_ssrf_safe_client(&api_base).expect("client");

        let same_origin =
            Url::parse("http://localhost:3001/api/uploads/files/build.zip").expect("same origin");
        let same_req = build_download_request(
            &client,
            &same_origin,
            &api_base,
            Some("tok-123"),
            Some("rel-tok-456"),
        )
        .build()
        .expect("build same req");
        assert_eq!(
            same_req
                .headers()
                .get(reqwest::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok()),
            Some("Bearer tok-123")
        );
        assert_eq!(
            same_req
                .headers()
                .get("X-Release-Access-Token")
                .and_then(|v| v.to_str().ok()),
            Some("rel-tok-456")
        );

        let third_party =
            Url::parse("https://github.com/org/repo/releases/download/v1.0.0/game.zip")
                .expect("third party");
        let ext_req = build_download_request(
            &client,
            &third_party,
            &api_base,
            Some("tok-123"),
            Some("rel-tok-456"),
        )
        .build()
        .expect("build ext req");
        assert!(
            ext_req
                .headers()
                .get(reqwest::header::AUTHORIZATION)
                .is_none(),
            "Third-party artifact host must never receive desktop bearer token"
        );
        assert!(
            ext_req.headers().get("X-Release-Access-Token").is_none(),
            "Third-party artifact host must never receive release access token"
        );

        let diff_port = Url::parse("http://localhost:3999/artifact.zip").expect("diff port");
        let diff_port_req = build_download_request(
            &client,
            &diff_port,
            &api_base,
            Some("tok-123"),
            Some("rel-tok-456"),
        )
        .build()
        .expect("build diff port req");
        assert!(diff_port_req
            .headers()
            .get(reqwest::header::AUTHORIZATION)
            .is_none());
        assert!(diff_port_req
            .headers()
            .get("X-Release-Access-Token")
            .is_none());
    }

    #[test]
    fn rejects_zip_slip_drive_letters_and_symlinks() {
        let tmp = tempdir().expect("tempdir");
        let zip_path = tmp.path().join("evil.zip");
        {
            let file = File::create(&zip_path).expect("create evil zip");
            let mut zw = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            zw.start_file("../escape.py", opts).expect("start file");
            zw.write_all(b"print('pwn')").expect("write");
            zw.finish().expect("finish");
        }
        let dest = tmp.path().join("out");
        let err = extract_zip_safe(&zip_path, &dest).expect_err("must reject zip-slip");
        assert_eq!(err.code(), "ZIP_SLIP");

        // Drive letter / backslash path rejection
        assert_eq!(
            validate_safe_relative_path("C:/Windows/win.ini")
                .expect_err("drive letter")
                .code(),
            "ZIP_SLIP"
        );
        assert_eq!(
            validate_safe_relative_path(r"foo\bar.py")
                .expect_err("backslash")
                .code(),
            "ZIP_SLIP"
        );

        // Symlink entry rejection via ZipWriter::add_symlink
        let sym_zip_path = tmp.path().join("symlink.zip");
        {
            let file = File::create(&sym_zip_path).expect("create symlink zip");
            let mut zw = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            zw.add_symlink("link.py", "/etc/passwd", opts)
                .expect("start symlink");
            zw.finish().expect("finish");
        }
        let sym_err = extract_zip_safe(&sym_zip_path, &dest).expect_err("must reject symlink");
        assert_eq!(sym_err.code(), "ZIP_SLIP");
    }

    #[tokio::test]
    async fn installs_valid_bundle_and_rejects_mismatch_and_blocked_and_ssrf_redirect() {
        let (zip_bytes, zip_sha) =
            build_test_zip(&[("squirrel_world/main.py", b"print('squirrel')\n")]);
        let zip_bytes_clone = zip_bytes.clone();
        let zip_sha_clone = zip_sha.clone();
        let zip_sha_ssrf = zip_sha.clone();

        const VALID_ASSET_ID: &str = "11111111-1111-4111-8111-111111111111";
        const BAD_HASH_ASSET_ID: &str = "22222222-2222-4222-8222-222222222222";
        const BLOCKED_ASSET_ID: &str = "33333333-3333-4333-8333-333333333333";
        const MISSING_SHA_ASSET_ID: &str = "44444444-4444-4444-8444-444444444444";
        const SSRF_ASSET_ID: &str = "55555555-5555-4555-8555-555555555555";
        const TAMPERED_SIG_ASSET_ID: &str = "88888888-8888-4888-8888-888888888888";
        const WRONG_KIND_ASSET_ID: &str = "99999999-9999-4999-8999-999999999999";

        let observed_release_tokens = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
        let tokens_clone = observed_release_tokens.clone();

        let app = Router::new()
            .route(
                "/api/projects/eyes-of-a-squirrel/native-bundle",
                get(move |headers: axum::http::HeaderMap| {
                    let bytes = zip_bytes_clone.clone();
                    let tokens = tokens_clone.clone();
                    async move {
                        if let Some(tok) = headers
                            .get("x-release-access-token")
                            .and_then(|v| v.to_str().ok())
                        {
                            tokens.lock().await.push(tok.to_string());
                        }
                        ([(header::CONTENT_TYPE, "application/zip")], bytes).into_response()
                    }
                }),
            )
            .route(
                "/api/releases/11111111-1111-4111-8111-111111111111/access",
                get(move || {
                    let sha = zip_sha_clone.clone();
                    async move {
                        Json(sign_test_access_json(
                            VALID_ASSET_ID,
                            "eyes-of-a-squirrel",
                            "v0.9.0",
                            "BUILD_BINARY",
                            NativeRuntime::Python,
                            ArchiveType::Zip,
                            "squirrel_world/main.py",
                            vec!["--headless-check".to_string()],
                            Some(&sha),
                            "/api/projects/eyes-of-a-squirrel/native-bundle",
                            "TRUSTED_OFFICIAL",
                            Some("rel-token-valid-123"),
                        ))
                    }
                }),
            )
            .route(
                "/api/releases/22222222-2222-4222-8222-222222222222/access",
                get(|| async {
                    let bad_sha = "f".repeat(64);
                    Json(sign_test_access_json(
                        BAD_HASH_ASSET_ID,
                        "bad-hash-game",
                        "v1.0.0",
                        "BUILD_BINARY",
                        NativeRuntime::Python,
                        ArchiveType::Zip,
                        "squirrel_world/main.py",
                        vec![],
                        Some(&bad_sha),
                        "/api/projects/eyes-of-a-squirrel/native-bundle",
                        "TRUSTED_OFFICIAL",
                        None,
                    ))
                }),
            )
            .route(
                "/api/releases/33333333-3333-4333-8333-333333333333/access",
                get(|| async {
                    let zero_sha = "0".repeat(64);
                    Json(sign_test_access_json(
                        BLOCKED_ASSET_ID,
                        "eyes-of-a-squirrel",
                        "v0.9.0",
                        "BUILD_BINARY",
                        NativeRuntime::Python,
                        ArchiveType::Zip,
                        "squirrel_world/main.py",
                        vec![],
                        Some(&zero_sha),
                        "/api/projects/eyes-of-a-squirrel/native-bundle",
                        "BLOCKED",
                        None,
                    ))
                }),
            )
            .route(
                "/api/releases/44444444-4444-4444-8444-444444444444/access",
                get(|| async {
                    Json(sign_test_access_json(
                        MISSING_SHA_ASSET_ID,
                        "no-sha",
                        "v1.0.0",
                        "BUILD_BINARY",
                        NativeRuntime::Python,
                        ArchiveType::Zip,
                        "squirrel_world/main.py",
                        vec![],
                        None,
                        "/api/missing-sha",
                        "TRUSTED_OFFICIAL",
                        None,
                    ))
                }),
            )
            .route(
                "/api/releases/55555555-5555-4555-8555-555555555555/access",
                get(move || {
                    let sha = zip_sha_ssrf.clone();
                    async move {
                        Json(sign_test_access_json(
                            SSRF_ASSET_ID,
                            "ssrf-redirect",
                            "v1.0.0",
                            "BUILD_BINARY",
                            NativeRuntime::Python,
                            ArchiveType::Zip,
                            "squirrel_world/main.py",
                            vec![],
                            Some(&sha),
                            "/api/redirect-ssrf",
                            "TRUSTED_OFFICIAL",
                            None,
                        ))
                    }
                }),
            )
            .route(
                "/api/releases/88888888-8888-4888-8888-888888888888/access",
                get(move || async move {
                    let mut val = sign_test_access_json(
                        TAMPERED_SIG_ASSET_ID,
                        "eyes-of-a-squirrel",
                        "v0.9.0",
                        "BUILD_BINARY",
                        NativeRuntime::Python,
                        ArchiveType::Zip,
                        "squirrel_world/main.py",
                        vec![],
                        Some(&"a".repeat(64)),
                        "/api/projects/eyes-of-a-squirrel/native-bundle",
                        "TRUSTED_OFFICIAL",
                        None,
                    );
                    val["manifestSignature"] = serde_json::json!("00".repeat(64));
                    Json(val)
                }),
            )
            .route(
                "/api/releases/99999999-9999-4999-8999-999999999999/access",
                get(move || async move {
                    Json(sign_test_access_json(
                        WRONG_KIND_ASSET_ID,
                        "eyes-of-a-squirrel",
                        "v0.9.0",
                        "SOURCE_ARCHIVE",
                        NativeRuntime::Python,
                        ArchiveType::Zip,
                        "squirrel_world/main.py",
                        vec![],
                        Some(&"a".repeat(64)),
                        "/api/projects/eyes-of-a-squirrel/native-bundle",
                        "TRUSTED_OFFICIAL",
                        None,
                    ))
                }),
            )
            .route(
                "/api/redirect-ssrf",
                get(|| async { Redirect::temporary("http://169.254.169.254/latest/meta-data") }),
            )
            .route(
                "/api/missing-sha",
                get(|| async { (StatusCode::OK, "unused") }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let api_base = format!("http://{addr}");
        let tmp = tempdir().expect("tempdir");
        let install_root = tmp.path().join("games");

        // 1. Valid install via /api/releases/:id/access (and unverified IPC overrides are ignored in favor of signed manifest)
        let receipt = install_native_game(
            InstallGameRequest {
                slug: "eyes-of-a-squirrel".to_string(),
                asset_id: Some(VALID_ASSET_ID.to_string()),
                version: None,
                runtime: Some(NativeRuntime::Godot),
                archive_type: Some(ArchiveType::Raw),
                entrypoint: Some("evil/ignored.exe".to_string()),
                args: Some(vec!["--evil-ignored".to_string()]),
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect("valid install succeeds using signed manifest");
        assert_eq!(receipt.sha256, zip_sha);
        assert_eq!(receipt.runtime, NativeRuntime::Python);
        assert_eq!(receipt.archive_type, ArchiveType::Zip);
        assert_eq!(receipt.entrypoint, "squirrel_world/main.py");
        assert_eq!(receipt.args, vec!["--headless-check".to_string()]);
        assert_eq!(receipt.asset_id.as_deref(), Some(VALID_ASSET_ID));
        assert_eq!(
            observed_release_tokens.lock().await.as_slice(),
            &["rel-token-valid-123".to_string()]
        );
        assert!(private_receipt_path(&install_root, "eyes-of-a-squirrel").is_file());
        assert!(!install_root
            .join("eyes-of-a-squirrel/install_receipt.json")
            .exists());

        // 2. SHA-256 mismatch deletes .part and fails closed
        let mismatch_err = install_native_game(
            InstallGameRequest {
                slug: "bad-hash-game".to_string(),
                asset_id: Some(BAD_HASH_ASSET_ID.to_string()),
                version: Some("v1".to_string()),
                runtime: Some(NativeRuntime::Python),
                archive_type: Some(ArchiveType::Zip),
                entrypoint: Some("squirrel_world/main.py".to_string()),
                args: Some(vec![]),
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect_err("mismatch must fail");
        assert_eq!(mismatch_err.code(), "CHECKSUM_MISMATCH");
        let part_files: Vec<_> = fs::read_dir(install_root.join(".tmp"))
            .expect("tmp dir")
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("part"))
            .collect();
        assert!(
            part_files.is_empty(),
            ".part file must be deleted on mismatch"
        );

        // 3. BLOCKED trustTier rejected
        let blocked_err = install_native_game(
            InstallGameRequest {
                slug: "eyes-of-a-squirrel".to_string(),
                asset_id: Some(BLOCKED_ASSET_ID.to_string()),
                version: None,
                runtime: Some(NativeRuntime::Python),
                archive_type: Some(ArchiveType::Zip),
                entrypoint: Some("squirrel_world/main.py".to_string()),
                args: Some(vec![]),
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect_err("blocked trustTier must fail");
        assert_eq!(blocked_err.code(), "PROJECT_BLOCKED");

        // 4. Missing/invalid expected_sha256 rejected
        let missing_sha_err = install_native_game(
            InstallGameRequest {
                slug: "no-sha".to_string(),
                asset_id: Some(MISSING_SHA_ASSET_ID.to_string()),
                version: Some("v1".to_string()),
                runtime: Some(NativeRuntime::Python),
                archive_type: Some(ArchiveType::Zip),
                entrypoint: Some("squirrel_world/main.py".to_string()),
                args: Some(vec![]),
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect_err("missing sha256 must fail");
        assert_eq!(missing_sha_err.code(), "INVALID_ARGUMENT");

        // 5. SSRF redirect to link-local metadata IP blocked
        let ssrf_err = install_native_game(
            InstallGameRequest {
                slug: "ssrf-redirect".to_string(),
                asset_id: Some(SSRF_ASSET_ID.to_string()),
                version: Some("v1".to_string()),
                runtime: Some(NativeRuntime::Python),
                archive_type: Some(ArchiveType::Zip),
                entrypoint: Some("squirrel_world/main.py".to_string()),
                args: Some(vec![]),
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect_err("redirect to metadata IP must fail");
        assert_eq!(ssrf_err.code(), "NETWORK_ERROR");

        // 6. Tampered Ed25519 signature rejected
        let sig_err = install_native_game(
            InstallGameRequest {
                slug: "eyes-of-a-squirrel".to_string(),
                asset_id: Some(TAMPERED_SIG_ASSET_ID.to_string()),
                version: None,
                runtime: None,
                archive_type: None,
                entrypoint: None,
                args: None,
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect_err("tampered Ed25519 signature must fail");
        assert_eq!(sig_err.code(), "PROJECT_BLOCKED");

        // 7. Mismatched kind != BUILD_BINARY rejected
        let kind_err = install_native_game(
            InstallGameRequest {
                slug: "eyes-of-a-squirrel".to_string(),
                asset_id: Some(WRONG_KIND_ASSET_ID.to_string()),
                version: None,
                runtime: None,
                archive_type: None,
                entrypoint: None,
                args: None,
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect_err("non-BUILD_BINARY kind must fail");
        assert_eq!(kind_err.code(), "PROJECT_BLOCKED");

        server_task.abort();
    }

    #[tokio::test]
    async fn rejects_missing_or_non_uuid_asset_id_and_client_download_url_fields() {
        let tmp = tempdir().expect("tempdir");
        let install_root = tmp.path().join("games");

        // Missing asset_id must fail before any network request
        let missing_err = install_native_game(
            InstallGameRequest {
                slug: "eyes-of-a-squirrel".to_string(),
                asset_id: None,
                version: None,
                runtime: Some(NativeRuntime::Python),
                archive_type: Some(ArchiveType::Zip),
                entrypoint: Some("squirrel_world/main.py".to_string()),
                args: Some(vec![]),
            },
            "http://127.0.0.1:1",
            &install_root,
            None,
        )
        .await
        .expect_err("missing assetId must be rejected");
        assert_eq!(missing_err.code(), "INVALID_ARGUMENT");

        // Non-UUID / path traversal asset_id must fail
        for bad_id in ["valid-asset", "../health", "12345", ""] {
            let bad_err = install_native_game(
                InstallGameRequest {
                    slug: "eyes-of-a-squirrel".to_string(),
                    asset_id: Some(bad_id.to_string()),
                    version: None,
                    runtime: Some(NativeRuntime::Python),
                    archive_type: Some(ArchiveType::Zip),
                    entrypoint: Some("squirrel_world/main.py".to_string()),
                    args: Some(vec![]),
                },
                "http://127.0.0.1:1",
                &install_root,
                None,
            )
            .await
            .expect_err("non-UUID assetId must be rejected");
            assert_eq!(bad_err.code(), "INVALID_ARGUMENT");
        }

        // Arbitrary client-supplied downloadUrl / expectedSha256 / trustTier cannot be deserialized
        let forged_json = serde_json::json!({
            "slug": "eyes-of-a-squirrel",
            "assetId": "11111111-1111-4111-8111-111111111111",
            "runtime": "PYTHON",
            "archiveType": "zip",
            "downloadUrl": "https://evil.example/payload.zip",
            "expectedSha256": "a".repeat(64),
            "trustTier": "TRUSTED_OFFICIAL",
            "entrypoint": "squirrel_world/main.py",
            "args": []
        });
        assert!(
            serde_json::from_value::<InstallGameRequest>(forged_json).is_err(),
            "Client-supplied downloadUrl/expectedSha256/trustTier must be rejected"
        );
    }

    #[test]
    fn rejects_single_label_trailing_dot_and_reserved_ipv4_ipv6_ssrf() {
        let api = "https://api.forkplay.example";
        for blocked in [
            "http://metadata/computeMetadata/v1",
            "http://metadata./computeMetadata/v1",
            "http://localhost/bundle.zip",
            "http://localhost./bundle.zip",
            "http://intranet/secret.zip",
            "http://0.1.2.3/bundle.zip",
            "http://198.18.0.1/bundle.zip",
            "http://198.19.255.254/bundle.zip",
            "http://240.0.0.1/bundle.zip",
            "http://[64:ff9b::1]/bundle.zip",
            "http://[64:ff9b:1::1]/bundle.zip",
            "http://[100::1]/bundle.zip",
            "http://[2001:db8::1]/bundle.zip",
            "http://[2001:2::1]/bundle.zip",
            "http://[2002:7f00:1::1]/bundle.zip",
            "http://[2001::1]/bundle.zip",
            "http://[fec0::1]/bundle.zip",
            "http://[::1]/bundle.zip",
            "http://[::127.0.0.1]/bundle.zip",
            "http://[::ffff:198.18.0.1]/bundle.zip",
        ] {
            assert_eq!(
                resolve_and_validate_url(blocked, api)
                    .expect_err(&format!("expected SSRF block for {blocked}"))
                    .code(),
                "UNSAFE_URL",
                "Failed to block SSRF URL {blocked}"
            );
        }

        // Explicitly configured dev localhost API origin is still permitted on its exact origin
        assert!(resolve_and_validate_url(
            "http://localhost:3001/api/releases/1/download",
            "http://localhost:3001"
        )
        .is_ok());
        // Trailing-dot variant or different port on localhost is blocked
        assert!(resolve_and_validate_url(
            "http://localhost.:3001/api/releases/1/download",
            "http://localhost:3001"
        )
        .is_err());

        // DNS rebinding filter pins validated public IP and drops/blocks forbidden IPs
        let mixed = vec![
            "127.0.0.1:443".parse::<SocketAddr>().expect("v4"),
            "169.254.169.254:443".parse::<SocketAddr>().expect("imds"),
            "[64:ff9b::1]:443".parse::<SocketAddr>().expect("nat64"),
            "93.184.216.34:443".parse::<SocketAddr>().expect("public"),
        ];
        let pinned = filter_ssrf_safe_addrs("cdn.example.com", mixed, Some("api.forkplay.example"))
            .expect("public IP survives");
        assert_eq!(pinned, vec!["93.184.216.34:443".parse().expect("pub")]);

        let only_evil = vec![
            "127.0.0.1:443".parse::<SocketAddr>().expect("v4"),
            "[2002::1]:443".parse::<SocketAddr>().expect("6to4"),
            "[fec0::1]:443".parse::<SocketAddr>().expect("site-local"),
        ];
        assert_eq!(
            filter_ssrf_safe_addrs("rebind.evil.com", only_evil, Some("api.forkplay.example"))
                .expect_err("all-forbidden DNS must fail")
                .code(),
            "UNSAFE_URL"
        );
    }

    #[test]
    fn rejects_zip_bombs_case_collisions_depth_and_reserved_windows_names() {
        let tmp = tempdir().expect("tempdir");

        // 1. Compression ratio bomb (> 100:1)
        let ratio_zip = tmp.path().join("ratio_bomb.zip");
        {
            let file = File::create(&ratio_zip).expect("create ratio bomb");
            let mut zw = zip::ZipWriter::new(file);
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("bomb.txt", opts).expect("start bomb");
            let payload = vec![b'A'; 200_000];
            zw.write_all(&payload).expect("write bomb");
            zw.finish().expect("finish");
        }
        let err = extract_zip_safe(&ratio_zip, &tmp.path().join("out_ratio"))
            .expect_err("ratio bomb must fail");
        assert_eq!(err.code(), "ARCHIVE_ERROR");

        // 2. Entry count bomb (> 2_000)
        let count_zip = tmp.path().join("count_bomb.zip");
        {
            let file = File::create(&count_zip).expect("create count bomb");
            let mut zw = zip::ZipWriter::new(file);
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            for i in 0..=MAX_ZIP_ENTRIES {
                zw.start_file(format!("files/f_{i}.txt"), opts)
                    .expect("start entry");
            }
            zw.finish().expect("finish");
        }
        let err = extract_zip_safe(&count_zip, &tmp.path().join("out_count"))
            .expect_err("entry count bomb must fail");
        assert_eq!(err.code(), "ARCHIVE_ERROR");

        // 3. Case-insensitive path collision
        let collision_zip = tmp.path().join("collision.zip");
        let (col_bytes, _) = build_test_zip(&[
            ("game/Main.py", b"print(1)\n"),
            ("game/main.py", b"print(2)\n"),
        ]);
        fs::write(&collision_zip, col_bytes).expect("write collision zip");
        let err = extract_zip_safe(&collision_zip, &tmp.path().join("out_col"))
            .expect_err("case collision must fail");
        assert_eq!(err.code(), "ARCHIVE_ERROR");

        // 4. Path depth > MAX_PATH_DEPTH (16)
        let deep_path = (0..17)
            .map(|i| format!("d{i}"))
            .collect::<Vec<_>>()
            .join("/")
            + "/main.py";
        let deep_zip = tmp.path().join("deep.zip");
        let (deep_bytes, _) = build_test_zip(&[(&deep_path, b"print(1)\n")]);
        fs::write(&deep_zip, deep_bytes).expect("write deep zip");
        let err = extract_zip_safe(&deep_zip, &tmp.path().join("out_deep"))
            .expect_err("excess depth must fail");
        assert_eq!(err.code(), "ARCHIVE_ERROR");

        // 5. Windows reserved device names and trailing dot/space
        for bad_name in [
            "CON.py",
            "dir/NUL",
            "PRN.txt",
            "AUX/game.py",
            "COM1.exe",
            "LPT9.dat",
            "main.py.",
            "main.py ",
        ] {
            let bad_zip = tmp.path().join("reserved.zip");
            let (bad_bytes, _) = build_test_zip(&[(bad_name, b"x")]);
            fs::write(&bad_zip, bad_bytes).expect("write reserved zip");
            let err = extract_zip_safe(&bad_zip, &tmp.path().join("out_res"))
                .expect_err(&format!("must reject {bad_name}"));
            assert_eq!(err.code(), "ZIP_SLIP");
        }
    }

    #[tokio::test]
    async fn rejects_oversized_content_length_and_verifies_full_manifest_hmac_receipt() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        const HUGE_ASSET_ID: &str = "66666666-6666-4666-8666-666666666666";
        const OK_ASSET_ID: &str = "77777777-7777-4777-8777-777777777777";

        // Raw HTTP server on same origin so we can test Content-Length > 256 MiB without allocating 256 MiB
        let raw_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind raw");
        let raw_addr = raw_listener.local_addr().expect("raw addr");
        let huge_sha_for_raw = "a".repeat(64);
        let raw_task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = raw_listener.accept().await else {
                    break;
                };
                let sha = huge_sha_for_raw.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("GET /api/releases/") {
                        let body = sign_test_access_json(
                            HUGE_ASSET_ID,
                            "huge-game",
                            "v1.0.0",
                            "BUILD_BINARY",
                            NativeRuntime::Python,
                            ArchiveType::Zip,
                            "squirrel_world/main.py",
                            vec![],
                            Some(&sha),
                            "/api/huge-bundle",
                            "TRUSTED_OFFICIAL",
                            None,
                        )
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            MAX_NATIVE_DOWNLOAD_BYTES + 1
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                    let _ = sock.shutdown().await;
                });
            }
        });

        let (zip_bytes, zip_sha) = build_test_zip(&[
            ("squirrel_world/main.py", b"print('ok')\n"),
            ("squirrel_world/helper.py", b"VALUE = 42\n"),
        ]);
        let zip_bytes_clone = zip_bytes.clone();
        let zip_sha_clone = zip_sha.clone();

        let app = Router::new()
            .route(
                "/api/releases/77777777-7777-4777-8777-777777777777/access",
                get(move || {
                    let sha = zip_sha_clone.clone();
                    async move {
                        Json(sign_test_access_json(
                            OK_ASSET_ID,
                            "manifest-game",
                            "v1.0.0",
                            "BUILD_BINARY",
                            NativeRuntime::Python,
                            ArchiveType::Zip,
                            "squirrel_world/main.py",
                            vec![],
                            Some(&sha),
                            "/api/ok-bundle",
                            "TRUSTED_OFFICIAL",
                            None,
                        ))
                    }
                }),
            )
            .route(
                "/api/ok-bundle",
                get(move || {
                    let bytes = zip_bytes_clone.clone();
                    async move { ([(header::CONTENT_TYPE, "application/zip")], bytes) }
                }),
            )
            .route(
                "/api/stream-chunked",
                get(|| async {
                    let stream = futures_util::stream::iter(vec![
                        Ok::<_, std::io::Error>(vec![b'x'; 1024]),
                        Ok::<_, std::io::Error>(vec![b'y'; 1024]),
                    ]);
                    axum::body::Body::from_stream(stream)
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let raw_api_base = format!("http://{raw_addr}");
        let api_base = format!("http://{addr}");
        let tmp = tempdir().expect("tempdir");
        let install_root = tmp.path().join("games");

        // 0a. Oversized Content-Length rejected before streaming
        let huge_err = install_native_game(
            InstallGameRequest {
                slug: "huge-game".to_string(),
                asset_id: Some(HUGE_ASSET_ID.to_string()),
                version: None,
                runtime: Some(NativeRuntime::Python),
                archive_type: Some(ArchiveType::Zip),
                entrypoint: Some("squirrel_world/main.py".to_string()),
                args: Some(vec![]),
            },
            &raw_api_base,
            &install_root,
            None,
        )
        .await
        .expect_err("oversized download must fail");
        assert_eq!(huge_err.code(), "ARCHIVE_ERROR");

        // 0b. Running stream byte counter rejects chunked payload exceeding limit without Content-Length
        let stream_resp = reqwest::get(format!("{api_base}/api/stream-chunked"))
            .await
            .expect("fetch stream");
        let stream_part = tmp.path().join("stream.part");
        let stream_err = download_and_hash_with_limit(stream_resp, &stream_part, 1500)
            .await
            .expect_err("stream over limit must fail");
        assert_eq!(stream_err.code(), "ARCHIVE_ERROR");
        assert!(!stream_part.exists());

        // Install valid multi-file bundle
        install_native_game(
            InstallGameRequest {
                slug: "manifest-game".to_string(),
                asset_id: Some(OK_ASSET_ID.to_string()),
                version: None,
                runtime: Some(NativeRuntime::Python),
                archive_type: Some(ArchiveType::Zip),
                entrypoint: Some("squirrel_world/main.py".to_string()),
                args: Some(vec![]),
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect("install succeeds");

        assert!(verify_installed_game_integrity(&install_root, "manifest-game").is_ok());

        // 1. Extra unmanifested file in install_dir -> rejected
        let extra_path = install_root.join("manifest-game/squirrel_world/evil.dll");
        fs::write(&extra_path, b"evil").expect("write extra");
        assert_eq!(
            verify_installed_game_integrity(&install_root, "manifest-game")
                .expect_err("unmanifested extra file must fail")
                .code(),
            "CHECKSUM_MISMATCH"
        );
        fs::remove_file(&extra_path).expect("cleanup extra");
        assert!(verify_installed_game_integrity(&install_root, "manifest-game").is_ok());

        // 2. Tampering non-entrypoint sibling file -> rejected
        let helper_path = install_root.join("manifest-game/squirrel_world/helper.py");
        let orig_helper = fs::read(&helper_path).expect("read helper");
        fs::write(&helper_path, b"VALUE = 999\n").expect("tamper helper");
        assert_eq!(
            verify_installed_game_integrity(&install_root, "manifest-game")
                .expect_err("tampered sibling file must fail")
                .code(),
            "CHECKSUM_MISMATCH"
        );
        fs::write(&helper_path, orig_helper).expect("restore helper");

        // 3. Tampering HMAC-authenticated receipt -> rejected
        let receipt_path = private_receipt_path(&install_root, "manifest-game");
        let mut receipt_json: serde_json::Value =
            serde_json::from_slice(&fs::read(&receipt_path).expect("read receipt")).expect("json");
        receipt_json["receipt"]["args"] = serde_json::json!(["--evil"]);
        fs::write(
            &receipt_path,
            serde_json::to_vec(&receipt_json).expect("serialize tampered"),
        )
        .expect("write tampered receipt");
        assert_eq!(
            verify_installed_game_integrity(&install_root, "manifest-game")
                .expect_err("tampered HMAC receipt must fail")
                .code(),
            "CHECKSUM_MISMATCH"
        );

        server_task.abort();
        raw_task.abort();
    }

    #[test]
    fn enforces_runtime_allowlists_and_magic_bytes() {
        let tmp = tempdir().expect("tempdir");

        // Allowlist rejects .wsf, .vbe, .jse, .com, .scr, .msi, .jar, .py for binary runtimes
        for bad in [
            "game/run.wsf",
            "game/run.vbe",
            "game/run.jse",
            "game/run.com",
            "game/run.scr",
            "game/run.msi",
            "game/run.jar",
            "game/run.py",
        ] {
            assert!(
                validate_entrypoint_for_runtime(bad, NativeRuntime::RustBin).is_err(),
                "Expected RustBin allowlist to reject {bad}"
            );
            assert!(
                validate_entrypoint_for_runtime(bad, NativeRuntime::Godot).is_err(),
                "Expected Godot allowlist to reject {bad}"
            );
        }

        // Magic-byte check catches .bat disguised as .exe
        let fake_exe = tmp.path().join("fake.exe");
        fs::write(&fake_exe, b"@echo off\ncalc.exe\n").expect("write fake exe");
        assert_eq!(
            validate_entrypoint_magic_bytes(&fake_exe, NativeRuntime::RustBin)
                .expect_err("fake exe must fail magic check")
                .code(),
            "INVALID_ENTRYPOINT"
        );

        // Valid PE MZ header passes magic check
        let real_pe = tmp.path().join("real.exe");
        fs::write(&real_pe, b"MZ\x90\x00\x03\x00\x00\x00").expect("write pe");
        assert!(validate_entrypoint_magic_bytes(&real_pe, NativeRuntime::RustBin).is_ok());

        // PE binary disguised as .py fails Python magic check
        let bin_py = tmp.path().join("evil.py");
        fs::write(&bin_py, b"MZ\x90\x00\x00\x00").expect("write bin py");
        assert_eq!(
            validate_entrypoint_magic_bytes(&bin_py, NativeRuntime::Python)
                .expect_err("binary disguised as .py must fail")
                .code(),
            "INVALID_ENTRYPOINT"
        );
    }

    #[test]
    fn protects_hmac_key_at_rest_and_rejects_tampered_manifest_and_godot_flags() {
        let tmp = tempdir().expect("tempdir");
        let install_root = tmp.path().join("games");
        let key1 = load_or_create_hmac_key(&install_root).expect("create key");
        let key2 = load_existing_hmac_key(&install_root).expect("reload key");
        assert_eq!(key1, key2);

        let key_path = app_private_dir(&install_root).join("hmac.key");
        let disk_raw = fs::read_to_string(&key_path).expect("read key file");
        #[cfg(windows)]
        {
            assert!(
                disk_raw.starts_with(DPAPI_KEY_PREFIX),
                "Windows hmac.key must be DPAPI encrypted"
            );
            // Plaintext hex downgrade must be rejected on Windows
            fs::write(&key_path, hex::encode(key1)).expect("write plaintext");
            assert!(load_existing_hmac_key(&install_root).is_err());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path).expect("meta").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Godot 4 dangerous flags rejected by validate_cli_args
        for bad_flag in [
            "--log-file",
            "--user-data-dir",
            "--write-movie",
            "--scene",
            "--doctool",
        ] {
            assert_eq!(
                validate_cli_args(&[bad_flag.to_string()])
                    .expect_err("dangerous Godot flag must fail")
                    .code(),
                "INVALID_ARGUMENT"
            );
        }

        // Canonical Ed25519 signature verification rejects tampered payload
        let manifest = ForkPlayNativeManifestV1 {
            v: 1,
            project_slug: "eyes-of-a-squirrel".to_string(),
            asset_id: "11111111-1111-4111-8111-111111111111".to_string(),
            version_tag: "v0.9.0".to_string(),
            kind: "BUILD_BINARY".to_string(),
            runtime: NativeRuntime::Python,
            archive_type: ArchiveType::Zip,
            entrypoint: "squirrel_world/main.py".to_string(),
            args: vec!["--headless-check".to_string()],
            sha256: "a".repeat(64),
            download_url: "/api/projects/eyes-of-a-squirrel/native-bundle".to_string(),
            trust_tier: "TRUSTED_OFFICIAL".to_string(),
        };
        let canonical = serde_json::to_string(&manifest).expect("canonical");
        let sig_hex = hex::encode(
            dev_manifest_signing_key()
                .sign(canonical.as_bytes())
                .to_bytes(),
        );
        let vk = trusted_manifest_verifying_key().expect("vk");
        assert!(verify_signed_manifest(&canonical, &sig_hex, &vk).is_ok());

        let tampered_payload = canonical.replace("TRUSTED_OFFICIAL", "UNVERIFIED_WARNING");
        assert_eq!(
            verify_signed_manifest(&tampered_payload, &sig_hex, &vk)
                .expect_err("tampered payload must fail")
                .code(),
            "PROJECT_BLOCKED"
        );
    }

    #[test]
    fn wipe_bytes_and_raw_output_guards_prevent_empty_or_null_ub() {
        // Null pointer or zero length must return None safely without dereferencing
        assert!(copy_raw_output_and_optionally_scrub(std::ptr::null_mut(), 32, true).is_none());
        let mut sentinel = [0xAAu8; 4];
        assert!(copy_raw_output_and_optionally_scrub(sentinel.as_mut_ptr(), 0, true).is_none());
        assert_eq!(sentinel, [0xAAu8; 4]);

        // Valid buffer is copied and scrubbed in-place when scrub_source=true
        let mut secret = [0x5Au8; 16];
        let copied = copy_raw_output_and_optionally_scrub(secret.as_mut_ptr(), 16, true)
            .expect("non-empty buffer copied");
        assert_eq!(copied, vec![0x5Au8; 16]);
        assert_eq!(secret, [0u8; 16]);

        // Direct wipe_bytes zeros arbitrary slice
        let mut extra = vec![0xFFu8; 32];
        wipe_bytes(&mut extra);
        assert!(extra.iter().all(|&b| b == 0));

        // Windows DPAPI rejects empty/corrupt payloads cleanly without UB
        #[cfg(windows)]
        {
            assert!(dpapi_unprotect(&[]).is_err());
            assert!(deserialize_hmac_key_from_disk("dpapi:v1:not-base64!!!").is_err());
            let protected = dpapi_protect(&[0x11u8; 32]).expect("dpapi protect");
            let mut unprotected = dpapi_unprotect(&protected).expect("dpapi unprotect");
            assert_eq!(unprotected, vec![0x11u8; 32]);
            wipe_bytes(&mut unprotected);
        }

        // Non-Windows keyring backend stores/loads opaque reference and falls back on daemon failure
        #[cfg(not(windows))]
        {
            use std::collections::HashMap;
            use std::sync::Mutex;

            struct MockKeyring {
                fail: bool,
                store: Mutex<HashMap<String, String>>,
            }
            impl SecretStorageBackend for MockKeyring {
                fn store_secret(
                    &self,
                    account: &str,
                    secret_hex: &str,
                ) -> Result<(), DesktopError> {
                    if self.fail {
                        return Err(DesktopError::ProcessError("daemon unavailable".into()));
                    }
                    self.store
                        .lock()
                        .expect("lock")
                        .insert(account.to_string(), secret_hex.to_string());
                    Ok(())
                }
                fn load_secret(&self, account: &str) -> Result<String, DesktopError> {
                    if self.fail {
                        return Err(DesktopError::ProjectBlocked("daemon unavailable".into()));
                    }
                    self.store
                        .lock()
                        .expect("lock")
                        .get(account)
                        .cloned()
                        .ok_or_else(|| DesktopError::ProjectBlocked("missing key".into()))
                }
            }

            let key = [0x22u8; 32];
            let working = MockKeyring {
                fail: false,
                store: Mutex::new(HashMap::new()),
            };
            let disk_ref = serialize_hmac_key_with_backend(&key, &working).expect("serialize");
            assert!(disk_ref.starts_with(KEYRING_KEY_PREFIX));
            assert!(!disk_ref.contains(&hex::encode(key)));
            let loaded = deserialize_hmac_key_with_backend(&disk_ref, &working).expect("load");
            assert_eq!(loaded, key);

            // Unavailable keyring fails closed for existing keyring:v1: refs
            let broken = MockKeyring {
                fail: true,
                store: Mutex::new(HashMap::new()),
            };
            assert!(deserialize_hmac_key_with_backend(&disk_ref, &broken).is_err());

            // Unavailable keyring falls back cleanly on initial creation
            let fallback = serialize_hmac_key_with_backend(&key, &broken).expect("fallback");
            assert_eq!(fallback, hex::encode(key));
            assert_eq!(
                deserialize_hmac_key_with_backend(&fallback, &broken).expect("fallback load"),
                key
            );
        }
    }

    #[test]
    fn install_receipt_optional_title_preserves_legacy_hmac_and_surfaces_summary_title() {
        let tmp = tempdir().expect("tempdir");
        let install_root = tmp.path().join("games");
        let game_dir = install_root.join("test-game");
        fs::create_dir_all(&game_dir).expect("create game dir");
        let entry_path = game_dir.join("main.py");
        fs::write(&entry_path, b"print('hi')\n").expect("write entry");
        let entry_sha = sha256_file_hex(&entry_path).expect("entry sha");

        let receipt = InstallReceipt {
            slug: "test-game".to_string(),
            title: None,
            asset_id: Some("11111111-1111-4111-8111-111111111111".to_string()),
            version: "v1.0.0".to_string(),
            runtime: NativeRuntime::Python,
            archive_type: ArchiveType::Zip,
            sha256: "a".repeat(64),
            entrypoint: "main.py".to_string(),
            entrypoint_sha256: entry_sha.clone(),
            args: vec![],
            installed_at: "2026-12-29T00:00:00Z".to_string(),
        };

        // When title is None, JSON serialization must omit "title" to preserve legacy HMAC bytes
        let receipt_json = serde_json::to_string(&receipt).expect("serialize receipt");
        assert!(
            !receipt_json.contains("\"title\""),
            "None title must be omitted from JSON: {receipt_json}"
        );

        // Write authenticated receipt with title: None and confirm list_installed_games works
        write_authenticated_install_receipt(&install_root, &receipt, &game_dir)
            .expect("write legacy-compatible receipt");
        let running = HashSet::new();
        let summaries = list_installed_games(&install_root, &running).expect("list games");
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].slug, "test-game");
        assert_eq!(summaries[0].title, None);
        assert!(summaries[0].verified);

        // Update receipt with Some(title) and verify summary surfaces title
        let mut titled_receipt = receipt;
        titled_receipt.title = Some("Test Game Title".to_string());
        write_authenticated_install_receipt(&install_root, &titled_receipt, &game_dir)
            .expect("write titled receipt");
        let titled_summaries =
            list_installed_games(&install_root, &running).expect("list titled games");
        assert_eq!(titled_summaries.len(), 1);
        assert_eq!(
            titled_summaries[0].title.as_deref(),
            Some("Test Game Title")
        );
        assert!(titled_summaries[0].verified);
    }
}
