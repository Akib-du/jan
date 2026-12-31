//! Native local document output for the Jan assistant extension.
use base64::Engine;
use std::{fs, path::Path};
use tauri::{AppHandle, Runtime};

use crate::core::app::commands::get_jan_data_folder_path;

#[tauri::command]
pub fn write_generated_document<R: Runtime>(
    app_handle: AppHandle<R>,
    filename: String,
    content_base64: String,
) -> Result<String, String> {
    let filename = filename.trim();
    if filename.is_empty() || filename.len() > 160 ||
        Path::new(filename).file_name().and_then(|n| n.to_str()) != Some(filename) ||
        !filename.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ')) {
        return Err("Invalid document filename.".into());
    }
    let extension = Path::new(filename).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(extension.as_str(), "pdf" | "docx" | "xlsx" | "pptx") {
        return Err("Only PDF, DOCX, XLSX, and PPTX files can be saved.".into());
    }
    if content_base64.len() > 100 * 1024 * 1024 {
        return Err("Generated document exceeds the 75 MB decoded size limit.".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(content_base64.as_bytes())
        .map_err(|e| format!("Invalid generated document data: {e}"))?;
    if bytes.is_empty() {
        return Err("The document generator returned an empty file.".into());
    }
    let directory = get_jan_data_folder_path(app_handle).join("generated-documents");
    fs::create_dir_all(&directory).map_err(|e| format!("Could not create document folder: {e}"))?;
    let destination = directory.join(filename);
    fs::write(&destination, bytes).map_err(|e| format!("Could not save generated document: {e}"))?;
    Ok(destination.to_string_lossy().into_owned())
}
