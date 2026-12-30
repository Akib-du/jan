//! Native Typst PDF backend for vector-first, searchable documents.
//! The optional Typsastra Enhanced Unicode CLI is downloaded from its pinned, Apache-2.0 licensed third-party release.
use base64::Engine;
use serde::Deserialize;
use serde_json::json;
#[cfg(windows)]
use sha2::{Digest, Sha256};
#[cfg(windows)]
use std::io::Cursor;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use tauri::{AppHandle, Runtime};
use uuid::Uuid;

const TYPST_VERSION: &str = "0.15.1";
const ENHANCED_ENGINE_VERSION: &str = "0.4.1";
#[cfg(windows)]
const TYPST_URL: &str = "https://github.com/Sovichea/typsastra/releases/download/enhanced-unicode-v0.4.1/typsastra-enhanced-unicode-v0.4.1-x86_64-pc-windows-msvc.zip";
#[cfg(windows)]
const TYPST_SHA256: &str = "7d3191d8d09a514e596762d785e9d68042dcbdb493104eee5aba85df0b2122c1";
#[cfg(windows)]
const MAX_ARCHIVE_BYTES: usize = 40 * 1024 * 1024;
const MAX_SOURCE_BYTES: usize = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedImage {
    pub name: String,
    pub data_base64: String,
}

fn engine_root<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    crate::core::app::commands::get_jan_data_folder_path(app.clone())
        .join("document-engine").join(format!("typsastra-enhanced-{ENHANCED_ENGINE_VERSION}"))
}

fn executable<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    engine_root(app).join("typst.exe")
}

/// A partial extraction must never be reported as an installed engine.
/// Verify the executable, Apache-2.0 license, and pinned source manifest.
fn engine_package_ready(root: &Path) -> bool {
    if !root.join("typst.exe").is_file() || !root.join("LICENSE").is_file() {
        return false;
    }
    let Ok(manifest_text) = fs::read_to_string(root.join("ENGINE_RELEASE.json")) else {
        return false;
    };
    let Ok(manifest) = serde_json::from_str::<serde_json::Value>(&manifest_text) else {
        return false;
    };
    let field = |key: &str| manifest.get(key).and_then(serde_json::Value::as_str);
    manifest.get("schemaVersion").and_then(serde_json::Value::as_u64) == Some(1)
        && field("name") == Some("Typsastra Enhanced Unicode Engine")
        && field("version") == Some(ENHANCED_ENGINE_VERSION)
        && field("typstVersion") == Some(TYPST_VERSION)
        && field("target") == Some("x86_64-pc-windows-msvc")
        && field("executable") == Some("typst.exe")
        && field("typstRepository") == Some("Sovichea/typst")
        && field("typstCommit") == Some("e3a60d5aa897d718b465efc3de0031c7d74efb3b")
        && field("krillaRepository") == Some("Sovichea/krilla")
        && field("krillaCommit") == Some("bb0873416484587814b9ecb682e262056f8effe2")
        && field("license") == Some("Apache-2.0")
}

#[tauri::command]
pub fn typst_engine_status<R: Runtime>(app_handle: AppHandle<R>) -> serde_json::Value {
    let root = engine_root(&app_handle);
    let exe = executable(&app_handle);
    json!({
        "engine": "Typsastra Enhanced Unicode",
        "engineVersion": ENHANCED_ENGINE_VERSION,
        "typstVersion": TYPST_VERSION,
        "license": "Apache-2.0",
        "source": "Sovichea/typsastra enhanced-unicode-v0.4.1",
        "available": engine_package_ready(&root),
        "executable": exe.to_string_lossy(),
        "purpose": "Vector PDF output with searchable/selectable logical Unicode text for complex scripts."
    })
}

#[tauri::command]
pub async fn download_typst_engine<R: Runtime>(app_handle: AppHandle<R>) -> Result<serde_json::Value, String> {
    #[cfg(not(windows))]
    {
        let _ = app_handle;
        Err("The Typsastra Enhanced Unicode PDF runtime currently supports Windows x64.".into())
    }
    #[cfg(windows)]
    {
        let response = reqwest::get(TYPST_URL).await
            .map_err(|e| format!("Could not download the Typsastra Enhanced Unicode engine: {e}"))?;
        if !response.status().is_success() {
            return Err(format!("Typsastra engine download returned HTTP {}.", response.status()));
        }
        let bytes = response.bytes().await
            .map_err(|e| format!("Could not read the Typsastra engine download: {e}"))?;
        if bytes.is_empty() || bytes.len() > MAX_ARCHIVE_BYTES {
            return Err("Typsastra engine archive is empty or exceeds the 40 MB safety limit.".into());
        }
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let actual = hex::encode(hasher.finalize());
        if actual != TYPST_SHA256 {
            return Err(format!("Typsastra engine SHA-256 mismatch: expected {TYPST_SHA256}, got {actual}."));
        }
        let root = engine_root(&app_handle);
        let bytes = bytes.to_vec();
        let root_for_task = root.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
                .map_err(|e| format!("Invalid Typsastra engine archive: {e}"))?;
            let mut found_executable = false;
            let mut found_license = false;
            let mut found_metadata = false;
            fs::create_dir_all(&root_for_task)
                .map_err(|e| format!("Could not create enhanced PDF engine directory: {e}"))?;
            for index in 0..archive.len() {
                let mut entry = archive.by_index(index)
                    .map_err(|e| format!("Could not read Typsastra engine archive: {e}"))?;
                let Some(relative) = entry.enclosed_name() else {
                    return Err("Typsastra engine archive contains an unsafe path.".into());
                };
                let name = relative.file_name().and_then(|n| n.to_str()).unwrap_or("");
                let destination_name = match name {
                    "typst.exe" => { found_executable = true; "typst.exe" }
                    "LICENSE" => { found_license = true; "LICENSE" }
                    "ENGINE_RELEASE.json" => { found_metadata = true; "ENGINE_RELEASE.json" }
                    _ => continue,
                };
                if entry.size() > 64 * 1024 * 1024 {
                    return Err(format!("Typsastra archive entry '{destination_name}' exceeds the safety limit."));
                }
                let mut file = fs::File::create(root_for_task.join(destination_name))
                    .map_err(|e| format!("Could not write Typsastra file '{destination_name}': {e}"))?;
                std::io::copy(&mut entry, &mut file)
                    .map_err(|e| format!("Could not extract Typsastra file '{destination_name}': {e}"))?;
            }
            if !found_executable || !found_license || !found_metadata {
                return Err(format!(
                    "Typsastra archive is incomplete (typst.exe: {found_executable}, LICENSE: {found_license}, ENGINE_RELEASE.json: {found_metadata})."
                ));
            }
            let version = Command::new(root_for_task.join("typst.exe")).arg("--version").output()
                .map_err(|e| format!("Enhanced Typst was extracted but could not start: {e}"))?;
            if !version.status.success() || !String::from_utf8_lossy(&version.stdout).contains(TYPST_VERSION) {
                return Err("The downloaded enhanced Typst executable failed its version check.".into());
            }
            Ok::<(), String>(())
        }).await.map_err(|e| format!("Typsastra installation task failed: {e}"))??;

        if !engine_package_ready(&engine_root(&app_handle)) {
            return Err("The extracted Typsastra package failed its license and pinned source-manifest verification.".into());
        }

        Ok(json!({
            "engine": "Typsastra Enhanced Unicode",
            "engineVersion": ENHANCED_ENGINE_VERSION,
            "typstVersion": TYPST_VERSION,
            "license": "Apache-2.0",
            "source": "Sovichea/typsastra enhanced-unicode-v0.4.1",
            "available": true,
            "executable": executable(&app_handle).to_string_lossy(),
            "message": "Typsastra Enhanced Unicode engine downloaded, SHA-256 verified, license and source metadata preserved, and Typst CLI version checked."
        }))
    }
}

fn safe_asset_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 100
        && Path::new(name).file_name().and_then(|n| n.to_str()) == Some(name)
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && !name.contains("..")
}

#[tauri::command]
pub async fn render_typst_pdf<R: Runtime>(
    app_handle: AppHandle<R>,
    source: String,
    images: Vec<EmbeddedImage>,
) -> Result<String, String> {
    if source.is_empty() || source.len() > MAX_SOURCE_BYTES {
        return Err("Typst source is empty or exceeds the 8 MB safety limit.".into());
    }
    if images.len() > 64 {
        return Err("A maximum of 64 embedded document images is allowed.".into());
    }
    let root = engine_root(&app_handle);
    let exe = executable(&app_handle);
    if !engine_package_ready(&root) {
        return Err("The Typsastra Enhanced Unicode PDF engine is missing or incomplete. Check get_jan_pdf_engine_status and ask the user before calling download_jan_pdf_engine.".into());
    }
    let work = crate::core::app::commands::get_jan_data_folder_path(app_handle)
        .join("generated-documents").join(".typst-work").join(Uuid::new_v4().to_string());
    let asset_dir = work.join("assets");
    fs::create_dir_all(&asset_dir).map_err(|e| format!("Could not create PDF working directory: {e}"))?;
    let result = (|| {
        let mut total_image_bytes = 0usize;
        for image in images {
            if !safe_asset_name(&image.name) {
                return Err(format!("Unsafe embedded image filename: {}", image.name));
            }
            let decoded = base64::engine::general_purpose::STANDARD.decode(image.data_base64.as_bytes())
                .map_err(|e| format!("Invalid base64 image '{}': {e}", image.name))?;
            total_image_bytes = total_image_bytes.saturating_add(decoded.len());
            if total_image_bytes > MAX_IMAGE_BYTES {
                return Err("Embedded images exceed the 8 MB safety limit.".into());
            }
            fs::write(asset_dir.join(&image.name), decoded)
                .map_err(|e| format!("Could not write embedded image '{}': {e}", image.name))?;
        }
        let input = work.join("document.typ");
        let output = work.join("document.pdf");
        fs::write(&input, source.as_bytes()).map_err(|e| format!("Could not write Typst source: {e}"))?;
        let mut command = Command::new(&exe);
        command.current_dir(&work)
            .arg("compile")
            .arg("--root").arg(&work)
            .arg("--font-path").arg(r"C:\Windows\Fonts")
            .arg(&input).arg(&output);
        let process = command.output().map_err(|e| format!("Could not start Typst: {e}"))?;
        if !process.status.success() {
            return Err(format!(
                "Typst could not compile the vector PDF ({}).\n{}\n{}",
                process.status,
                String::from_utf8_lossy(&process.stdout).chars().take(6000).collect::<String>(),
                String::from_utf8_lossy(&process.stderr).chars().take(10000).collect::<String>()
            ));
        }
        let pdf = fs::read(&output).map_err(|e| format!("Typst did not create the PDF: {e}"))?;
        if pdf.len() < 100 || !pdf.starts_with(b"%PDF-") {
            return Err("Typst returned an invalid PDF file.".into());
        }
        Ok(base64::engine::general_purpose::STANDARD.encode(pdf))
    })();
    let _ = fs::remove_dir_all(&work);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_engine_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!("jan-typst-{label}-{}", Uuid::new_v4()))
    }

    fn write_valid_package(root: &Path) {
        fs::create_dir_all(root).expect("create fixture engine root");
        fs::write(root.join("typst.exe"), b"test executable").expect("write executable");
        fs::write(root.join("LICENSE"), b"Apache License").expect("write license");
        fs::write(
            root.join("ENGINE_RELEASE.json"),
            serde_json::to_vec(&serde_json::json!({
                "schemaVersion": 1,
                "name": "Typsastra Enhanced Unicode Engine",
                "version": ENHANCED_ENGINE_VERSION,
                "target": "x86_64-pc-windows-msvc",
                "executable": "typst.exe",
                "typstVersion": TYPST_VERSION,
                "typstRepository": "Sovichea/typst",
                "typstCommit": "e3a60d5aa897d718b465efc3de0031c7d74efb3b",
                "krillaRepository": "Sovichea/krilla",
                "krillaCommit": "bb0873416484587814b9ecb682e262056f8effe2",
                "license": "Apache-2.0"
            }))
            .expect("serialize source manifest"),
        )
        .expect("write source manifest");
    }

    #[test]
    fn incomplete_pdf_engine_package_is_not_ready() {
        let root = temp_engine_root("incomplete");
        fs::create_dir_all(&root).expect("create fixture engine root");
        fs::write(root.join("typst.exe"), b"test executable").expect("write executable");
        assert!(!engine_package_ready(&root));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn pinned_enhanced_unicode_package_is_ready() {
        let root = temp_engine_root("valid");
        write_valid_package(&root);
        assert!(engine_package_ready(&root));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn package_with_unexpected_source_revision_is_not_ready() {
        let root = temp_engine_root("wrong-source");
        write_valid_package(&root);
        let manifest_path = root.join("ENGINE_RELEASE.json");
        let mut manifest: serde_json::Value = serde_json::from_slice(
            &fs::read(&manifest_path).expect("read source manifest"),
        )
        .expect("parse source manifest");
        manifest["typstCommit"] = serde_json::json!("0000000000000000000000000000000000000000");
        fs::write(
            &manifest_path,
            serde_json::to_vec(&manifest).expect("serialize changed manifest"),
        )
        .expect("write changed source manifest");
        assert!(!engine_package_ready(&root));
        let _ = fs::remove_dir_all(root);
    }
}
