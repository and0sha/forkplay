use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use subtle::ConstantTimeEq;
use url::{Host, Url};
use uuid::Uuid;

use crate::error::DesktopError;
use crate::state::{now_iso8601, ArchiveType, InstallReceipt, InstalledGameSummary, NativeRuntime};

const FORBIDDEN_SCRIPT_EXTENSIONS: &[&str] =
    &[".bat", ".cmd", ".ps1", ".vbs", ".sh", ".js", ".hta"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallGameRequest {
    pub slug: String,
    #[serde(default)]
    pub asset_id: Option<String>,
    pub version: Option<String>,
    pub runtime: NativeRuntime,
    #[serde(default = "default_archive_type")]
    pub archive_type: ArchiveType,
    pub entrypoint: String,
    #[serde(default)]
    pub args: Vec<String>,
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

fn default_archive_type() -> ArchiveType {
    ArchiveType::Zip
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseAccessResponse {
    project_slug: String,
    version_tag: String,
    url: String,
    sha256: Option<String>,
    trust_tier: String,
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

pub fn validate_safe_relative_path(raw: &str) -> Result<PathBuf, DesktopError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 256
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains(':')
    {
        return Err(DesktopError::ZipSlip(format!(
            "Unsafe relative path '{raw}'"
        )));
    }

    let mut clean = PathBuf::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(DesktopError::ZipSlip(format!(
                "Disallowed path segment in '{raw}'"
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
    let lower = entrypoint.trim().to_ascii_lowercase();

    match runtime {
        NativeRuntime::Python => {
            if !lower.ends_with(".py") {
                return Err(DesktopError::InvalidEntrypoint(format!(
                    "PYTHON runtime requires a .py entrypoint, got '{entrypoint}'"
                )));
            }
        }
        NativeRuntime::RustBin | NativeRuntime::CppBin | NativeRuntime::Godot => {
            if FORBIDDEN_SCRIPT_EXTENSIONS
                .iter()
                .any(|ext| lower.ends_with(ext))
            {
                return Err(DesktopError::InvalidEntrypoint(format!(
                    "Runtime {} forbids script entrypoint '{entrypoint}'",
                    runtime.as_str()
                )));
            }
        }
    }

    Ok(rel)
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
                ';' | '&' | '|' | '`' | '$' | '<' | '>' | '(' | ')' | '\r' | '\n' | '\0'
            )
        }) {
            return Err(DesktopError::InvalidArgument(format!(
                "Disallowed shell metacharacter in argument '{trimmed}'"
            )));
        }
        out.push(trimmed.to_string());
    }
    Ok(out)
}

fn is_forbidden_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 0b0100_0000;
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || is_cgnat
}

fn is_forbidden_ipv6(ip: std::net::Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(v4);
    }
    let seg0 = ip.segments()[0];
    let is_ula = (seg0 & 0xfe00) == 0xfc00;
    let is_link_local = (seg0 & 0xffc0) == 0xfe80;
    ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() || is_ula || is_link_local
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
                    "Private or loopback IPv4 host '{ip}' is blocked"
                )));
            }
        }
        Some(Host::Ipv6(ip)) => {
            if is_forbidden_ipv6(ip) {
                return Err(DesktopError::UnsafeUrl(format!(
                    "Private or loopback IPv6 host '{ip}' is blocked"
                )));
            }
        }
        Some(Host::Domain(domain)) => {
            let lower = domain.to_ascii_lowercase();
            if lower == "localhost"
                || lower.ends_with(".localhost")
                || lower.ends_with(".local")
                || lower.ends_with(".internal")
            {
                return Err(DesktopError::UnsafeUrl(format!(
                    "Local/internal domain '{domain}' is blocked"
                )));
            }
        }
        None => {
            return Err(DesktopError::UnsafeUrl("URL has no host".to_string()));
        }
    }

    Ok(())
}

pub fn build_ssrf_safe_client(api_base: &Url) -> Result<reqwest::Client, DesktopError> {
    let allowed_origin = api_base.clone();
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

pub fn extract_zip_safe(archive_path: &Path, dest_dir: &Path) -> Result<(), DesktopError> {
    let file = File::open(archive_path)?;
    let mut archive = zip::ZipArchive::new(file)?;
    fs::create_dir_all(dest_dir)?;

    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx)?;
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
        let out_path = dest_dir.join(&rel_path);

        if entry.is_dir() {
            fs::create_dir_all(&out_path)?;
            continue;
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }

        let mut out_file = File::create(&out_path)?;
        std::io::copy(&mut entry, &mut out_file)?;
        out_file.flush()?;
    }

    Ok(())
}

fn build_download_request(
    client: &reqwest::Client,
    download_url: &Url,
    api_base: &Url,
    auth_token: Option<&str>,
) -> reqwest::RequestBuilder {
    let mut req = client.get(download_url.clone());
    if is_same_configured_api_origin(download_url, api_base) {
        if let Some(token) = auth_token.filter(|t| !t.trim().is_empty()) {
            req = req.bearer_auth(token.trim());
        }
    }
    req
}

pub async fn install_native_game(
    request: InstallGameRequest,
    api_base_url: &str,
    install_root: &Path,
    auth_token: Option<&str>,
) -> Result<InstallReceipt, DesktopError> {
    validate_slug(&request.slug)?;
    let parsed_asset_id = validate_mandatory_asset_id(request.asset_id.as_deref())?;
    let entrypoint_rel = validate_entrypoint_for_runtime(&request.entrypoint, request.runtime)?;
    let clean_args = validate_cli_args(&request.args)?;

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
    if access.project_slug != request.slug {
        return Err(DesktopError::InvalidArgument(format!(
            "Asset belongs to '{}' rather than '{}'",
            access.project_slug, request.slug
        )));
    }

    let resolved_url_str = access.url;
    let resolved_sha_opt = access.sha256;
    let resolved_version = access.version_tag;
    let resolved_trust = Some(access.trust_tier);

    if matches!(resolved_trust.as_deref(), Some("BLOCKED")) {
        return Err(DesktopError::ProjectBlocked(
            "Release trustTier is BLOCKED".to_string(),
        ));
    }

    let expected_sha_str = resolved_sha_opt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DesktopError::InvalidArgument(
                "Missing mandatory expected_sha256 for native install".to_string(),
            )
        })?
        .to_ascii_lowercase();
    let expected_digest = validate_sha256_hex(&expected_sha_str)?;

    let download_url = resolve_and_validate_url(&resolved_url_str, api_base_url)?;

    let tmp_root = install_root.join(".tmp");
    fs::create_dir_all(&tmp_root)?;
    let part_path = tmp_root.join(format!("{}.part", Uuid::new_v4()));

    let dl_resp = build_download_request(&client, &download_url, &api_base, auth_token)
        .send()
        .await?;
    if !dl_resp.status().is_success() {
        return Err(DesktopError::NetworkError(format!(
            "Artifact download failed with HTTP {}",
            dl_resp.status()
        )));
    }

    let mut hasher = Sha256::new();
    {
        let mut part_file = File::create(&part_path)?;
        let mut stream = dl_resp.bytes_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(err) => {
                    let _ = fs::remove_file(&part_path);
                    return Err(DesktopError::NetworkError(err.to_string()));
                }
            };
            hasher.update(&chunk);
            if let Err(err) = part_file.write_all(&chunk) {
                let _ = fs::remove_file(&part_path);
                return Err(DesktopError::IoError(err.to_string()));
            }
        }
        part_file.flush()?;
    }

    let actual_bytes: [u8; 32] = hasher.finalize().into();
    let actual_hex = hex::encode(actual_bytes);
    if !verify_bytes_sha256_constant_time(&actual_bytes, &expected_digest) {
        let _ = fs::remove_file(&part_path);
        return Err(DesktopError::ChecksumMismatch {
            expected: expected_sha_str,
            actual: actual_hex,
        });
    }

    let stage_dir = tmp_root.join(format!("extract-{}", Uuid::new_v4()));
    let extract_res = match request.archive_type {
        ArchiveType::Zip => extract_zip_safe(&part_path, &stage_dir),
        ArchiveType::Raw => {
            let target = stage_dir.join(&entrypoint_rel);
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

    let staged_entry = stage_dir.join(&entrypoint_rel);
    if !staged_entry.is_file() {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(DesktopError::InvalidEntrypoint(format!(
            "Entrypoint '{}' not found in extracted archive",
            request.entrypoint
        )));
    }

    let entrypoint_sha256 = sha256_file_hex(&staged_entry)?;

    let install_dir = install_root.join(&request.slug);
    if install_dir.exists() {
        fs::remove_dir_all(&install_dir)?;
    }
    if let Some(parent) = install_dir.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&stage_dir, &install_dir)?;

    let receipt = InstallReceipt {
        slug: request.slug.clone(),
        asset_id: Some(canonical_asset_id),
        version: resolved_version,
        runtime: request.runtime,
        archive_type: request.archive_type,
        sha256: expected_sha_str,
        entrypoint: request.entrypoint.trim().to_string(),
        entrypoint_sha256,
        args: clean_args,
        installed_at: now_iso8601(),
    };

    let receipt_tmp = install_dir.join("install_receipt.json.tmp");
    let receipt_path = install_dir.join("install_receipt.json");
    fs::write(&receipt_tmp, serde_json::to_vec_pretty(&receipt)?)?;
    fs::rename(&receipt_tmp, &receipt_path)?;

    Ok(receipt)
}

pub fn read_install_receipt(
    install_root: &Path,
    slug: &str,
) -> Result<InstallReceipt, DesktopError> {
    validate_slug(slug)?;
    let install_dir = install_root.join(slug);
    let receipt_path = install_dir.join("install_receipt.json");
    if !receipt_path.is_file() {
        return Err(DesktopError::NotInstalled(slug.to_string()));
    }
    let bytes = fs::read(&receipt_path)?;
    let receipt: InstallReceipt = serde_json::from_slice(&bytes)?;
    if receipt.slug != slug {
        return Err(DesktopError::InvalidArgument(
            "Receipt slug mismatch".to_string(),
        ));
    }
    Ok(receipt)
}

pub fn verify_installed_game_integrity(
    install_root: &Path,
    slug: &str,
) -> Result<(InstallReceipt, PathBuf, PathBuf), DesktopError> {
    let receipt = read_install_receipt(install_root, slug)?;
    let entry_rel = validate_entrypoint_for_runtime(&receipt.entrypoint, receipt.runtime)?;
    let expected_entry_bytes = validate_sha256_hex(&receipt.entrypoint_sha256)?;

    let install_dir = install_root.join(slug);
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

    let actual_hex = sha256_file_hex(&canonical_entry)?;
    let actual_bytes = validate_sha256_hex(&actual_hex)?;
    if !verify_bytes_sha256_constant_time(&actual_bytes, &expected_entry_bytes) {
        return Err(DesktopError::ChecksumMismatch {
            expected: receipt.entrypoint_sha256.clone(),
            actual: actual_hex,
        });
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
    use std::io::Cursor;
    use tempfile::tempdir;
    use zip::write::SimpleFileOptions;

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
    fn bearer_auth_is_only_attached_for_configured_api_origin() {
        let api_base = Url::parse("http://localhost:3001").expect("api base");
        let client = build_ssrf_safe_client(&api_base).expect("client");

        let same_origin =
            Url::parse("http://localhost:3001/api/projects/eyes-of-a-squirrel/native-bundle")
                .expect("same origin");
        let same_req = build_download_request(&client, &same_origin, &api_base, Some("tok-123"))
            .build()
            .expect("build same req");
        assert_eq!(
            same_req
                .headers()
                .get(reqwest::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok()),
            Some("Bearer tok-123")
        );

        let third_party =
            Url::parse("https://github.com/org/repo/releases/download/v1.0.0/game.zip")
                .expect("third party");
        let ext_req = build_download_request(&client, &third_party, &api_base, Some("tok-123"))
            .build()
            .expect("build ext req");
        assert!(
            ext_req
                .headers()
                .get(reqwest::header::AUTHORIZATION)
                .is_none(),
            "Third-party artifact host must never receive desktop bearer token"
        );

        let diff_port = Url::parse("http://localhost:3999/artifact.zip").expect("diff port");
        let diff_port_req = build_download_request(&client, &diff_port, &api_base, Some("tok-123"))
            .build()
            .expect("build diff port req");
        assert!(diff_port_req
            .headers()
            .get(reqwest::header::AUTHORIZATION)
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

        let app =
            Router::new()
                .route(
                    "/api/projects/eyes-of-a-squirrel/native-bundle",
                    get(move || {
                        let bytes = zip_bytes_clone.clone();
                        async move {
                            ([(header::CONTENT_TYPE, "application/zip")], bytes).into_response()
                        }
                    }),
                )
                .route(
                    "/api/releases/11111111-1111-4111-8111-111111111111/access",
                    get(move || {
                        let sha = zip_sha_clone.clone();
                        async move {
                            Json(serde_json::json!({
                                "assetId": VALID_ASSET_ID,
                                "projectSlug": "eyes-of-a-squirrel",
                                "versionTag": "v0.9.0",
                                "title": "Native",
                                "kind": "BUILD_BINARY",
                                "url": "/api/projects/eyes-of-a-squirrel/native-bundle",
                                "sha256": sha,
                                "trustTier": "TRUSTED_OFFICIAL",
                                "unlockStatus": "PUBLIC_FORKABLE"
                            }))
                        }
                    }),
                )
                .route(
                    "/api/releases/22222222-2222-4222-8222-222222222222/access",
                    get(|| async {
                        Json(serde_json::json!({
                            "assetId": BAD_HASH_ASSET_ID,
                            "projectSlug": "bad-hash-game",
                            "versionTag": "v1.0.0",
                            "title": "BadHash",
                            "kind": "BUILD_BINARY",
                            "url": "/api/projects/eyes-of-a-squirrel/native-bundle",
                            "sha256": "f".repeat(64),
                            "trustTier": "TRUSTED_OFFICIAL",
                            "unlockStatus": "PUBLIC_FORKABLE"
                        }))
                    }),
                )
                .route(
                    "/api/releases/33333333-3333-4333-8333-333333333333/access",
                    get(|| async {
                        Json(serde_json::json!({
                            "assetId": BLOCKED_ASSET_ID,
                            "projectSlug": "eyes-of-a-squirrel",
                            "versionTag": "v0.9.0",
                            "title": "Blocked",
                            "kind": "BUILD_BINARY",
                            "url": "/api/projects/eyes-of-a-squirrel/native-bundle",
                            "sha256": "0".repeat(64),
                            "trustTier": "BLOCKED",
                            "unlockStatus": "PUBLIC_FORKABLE"
                        }))
                    }),
                )
                .route(
                    "/api/releases/44444444-4444-4444-8444-444444444444/access",
                    get(|| async {
                        Json(serde_json::json!({
                            "assetId": MISSING_SHA_ASSET_ID,
                            "projectSlug": "no-sha",
                            "versionTag": "v1.0.0",
                            "title": "NoSha",
                            "kind": "BUILD_BINARY",
                            "url": "/api/missing-sha",
                            "sha256": null,
                            "trustTier": "TRUSTED_OFFICIAL",
                            "unlockStatus": "PUBLIC_FORKABLE"
                        }))
                    }),
                )
                .route(
                    "/api/releases/55555555-5555-4555-8555-555555555555/access",
                    get(move || {
                        let sha = zip_sha_ssrf.clone();
                        async move {
                            Json(serde_json::json!({
                                "assetId": SSRF_ASSET_ID,
                                "projectSlug": "ssrf-redirect",
                                "versionTag": "v1.0.0",
                                "title": "SsrfRedirect",
                                "kind": "BUILD_BINARY",
                                "url": "/api/redirect-ssrf",
                                "sha256": sha,
                                "trustTier": "TRUSTED_OFFICIAL",
                                "unlockStatus": "PUBLIC_FORKABLE"
                            }))
                        }
                    }),
                )
                .route(
                    "/api/redirect-ssrf",
                    get(|| async {
                        Redirect::temporary("http://169.254.169.254/latest/meta-data")
                    }),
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

        // 1. Valid install via /api/releases/:id/access
        let receipt = install_native_game(
            InstallGameRequest {
                slug: "eyes-of-a-squirrel".to_string(),
                asset_id: Some(VALID_ASSET_ID.to_string()),
                version: None,
                runtime: NativeRuntime::Python,
                archive_type: ArchiveType::Zip,
                entrypoint: "squirrel_world/main.py".to_string(),
                args: vec!["--headless-check".to_string()],
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect("valid install succeeds");
        assert_eq!(receipt.sha256, zip_sha);
        assert_eq!(receipt.asset_id.as_deref(), Some(VALID_ASSET_ID));
        assert!(install_root
            .join("eyes-of-a-squirrel/install_receipt.json")
            .is_file());

        // 2. SHA-256 mismatch deletes .part and fails closed
        let mismatch_err = install_native_game(
            InstallGameRequest {
                slug: "bad-hash-game".to_string(),
                asset_id: Some(BAD_HASH_ASSET_ID.to_string()),
                version: Some("v1".to_string()),
                runtime: NativeRuntime::Python,
                archive_type: ArchiveType::Zip,
                entrypoint: "squirrel_world/main.py".to_string(),
                args: vec![],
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
                runtime: NativeRuntime::Python,
                archive_type: ArchiveType::Zip,
                entrypoint: "squirrel_world/main.py".to_string(),
                args: vec![],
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
                runtime: NativeRuntime::Python,
                archive_type: ArchiveType::Zip,
                entrypoint: "squirrel_world/main.py".to_string(),
                args: vec![],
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
                runtime: NativeRuntime::Python,
                archive_type: ArchiveType::Zip,
                entrypoint: "squirrel_world/main.py".to_string(),
                args: vec![],
            },
            &api_base,
            &install_root,
            None,
        )
        .await
        .expect_err("redirect to metadata IP must fail");
        assert_eq!(ssrf_err.code(), "NETWORK_ERROR");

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
                runtime: NativeRuntime::Python,
                archive_type: ArchiveType::Zip,
                entrypoint: "squirrel_world/main.py".to_string(),
                args: vec![],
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
                    runtime: NativeRuntime::Python,
                    archive_type: ArchiveType::Zip,
                    entrypoint: "squirrel_world/main.py".to_string(),
                    args: vec![],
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
}
