//! Native Typst PDF backend for vector-first, searchable documents.
//! The optional Typst CLI is downloaded from its pinned official GitHub release.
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
#[cfg(windows)]
const TYPST_URL: &str = "https://github.com/typst/typst/releases/download/v0.15.1/typst-x86_64-pc-windows-msvc.zip";
#[cfg(windows)]
const TYPST_SHA256: &str = "19ce3551153c2fe7ee9fa2f95208310c8f4d3209fedb699e0333faf8913f6736";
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
        .join("document-engine").join(format!("typst-{TYPST_VERSION}"))
}

fn executable<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    engine_root(app).join("typst.exe")
}

#[tauri::command]
pub fn typst_engine_status<R: Runtime>(app_handle: AppHandle<R>) -> serde_json::Value {
    let exe = executable(&app_handle);
    json!({
        "engine": "Typst",
        "version": TYPST_VERSION,
        "available": exe.is_file(),
        "executable": exe.to_string_lossy(),
        "purpose": "Vector PDF output with embedded fonts and searchable/selectable text."
    })
}

#[tauri::command]
pub async fn download_typst_engine<R: Runtime>(app_handle: AppHandle<R>) -> Result<serde_json::Value, String> {
    #[cfg(not(windows))]
    {
        let _ = app_handle;
        return Err("The managed Typst runtime currently supports Windows x64.".into());
    }
    #[cfg(windows)]
    {
        let response = reqwest::get(TYPST_URL).await
            .map_err(|e| format!("Could not download Typst: {e}"))?;
        if !response.status().is_success() {
            return Err(format!("Typst download returned HTTP {}.", response.status()));
        }
        let bytes = response.bytes().await
            .map_err(|e| format!("Could not read Typst download: {e}"))?;
        if bytes.is_empty() || bytes.len() > MAX_ARCHIVE_BYTES {
            return Err("Typst archive is empty or exceeds the 40 MB safety limit.".into());
        }
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let actual = hex::encode(hasher.finalize());
        if actual != TYPST_SHA256 {
            return Err(format!("Typst archive SHA-256 mismatch: expected {TYPST_SHA256}, got {actual}."));
        }
        let root = engine_root(&app_handle);
        let bytes = bytes.to_vec();
        let root_for_task = root.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let archive = zip::ZipArchive::new(Cursor::new(bytes))
                .map_err(|e| format!("Invalid Typst archive: {e}"))?;
            let mut archive = archive;
            let mut found = false;
            for index in 0..archive.len() {
                let mut entry = archive.by_index(index)
                    .map_err(|e| format!("Could not read Typst archive: {e}"))?;
                let Some(relative) = entry.enclosed_name() else {
                    return Err("Typst archive contains an unsafe path.".into());
                };
                if relative.file_name().and_then(|n| n.to_str()) != Some("typst.exe") {
                    continue;
                }
                fs::create_dir_all(&root_for_task)
                    .map_err(|e| format!("Could not create document engine directory: {e}"))?;
                let mut file = fs::File::create(root_for_task.join("typst.exe"))
                    .map_err(|e| format!("Could not write Typst executable: {e}"))?;
                std::io::copy(&mut entry, &mut file)
                    .map_err(|e| format!("Could not extract Typst executable: {e}"))?;
                found = true;
                break;
            }
            if !found {
                return Err("The official Typst archive did not contain typst.exe.".into());
            }
            let version = Command::new(root_for_task.join("typst.exe")).arg("--version").output()
                .map_err(|e| format!("Typst was extracted but could not start: {e}"))?;
            if !version.status.success() || !String::from_utf8_lossy(&version.stdout).contains(TYPST_VERSION) {
                return Err("The downloaded Typst executable failed its version check.".into());
            }
            Ok::<(), String>(())
        }).await.map_err(|e| format!("Typst installation task failed: {e}"))??;

        Ok(json!({
            "engine": "Typst",
            "version": TYPST_VERSION,
            "available": true,
            "executable": executable(&app_handle).to_string_lossy(),
            "message": "Official Typst binary downloaded, SHA-256 verified, and version checked."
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
    let exe = executable(&app_handle);
    if !exe.is_file() {
        return Err("The vector PDF engine is not installed. Ask the user before calling download_typst_engine.".into());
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
