//! Native Typst PDF backend for vector-first, searchable documents.
//! The unmodified Typst CLI is bundled with the Windows MSI for English-only vector PDF output.
use base64::Engine;
use serde::Deserialize;
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use tauri::{AppHandle, Manager, Runtime};
use uuid::Uuid;

const TYPST_VERSION: &str = "0.15.1";
const ENGINE_VERSION: &str = "0.4.2-jan.0";
const ENGINE_NAME: &str = "Jan Vector PDF Engine";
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
        .join("document-engine").join(format!("typst-vector-{ENGINE_VERSION}"))
}

fn bundled_engine_root<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path()
        .resource_dir()
        .ok()
        .and_then(|resource_dir| find_bundled_engine_root(&resource_dir))
}

// Tauri preserves the source directory structure for array-style bundle
// resources. The Windows config currently stages resources/typst-engine/**
// beneath the app resource directory, while older/custom bundles may place
// the engine directly at typst-engine/. Accept both layouts.
fn find_bundled_engine_root(resource_dir: &Path) -> Option<PathBuf> {
    [
        resource_dir.join("typst-engine"),
        resource_dir.join("resources").join("typst-engine"),
    ]
    .into_iter()
    .find(|path| engine_package_ready(path))
}

fn active_engine_root<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    let installed = engine_root(app);
    if engine_package_ready(&installed) {
        return installed;
    }
    bundled_engine_root(app)
        .filter(|path| engine_package_ready(path))
        .unwrap_or(installed)
}

#[cfg(windows)]
fn executable<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    active_engine_root(app).join("typst.exe")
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
        && field("name") == Some(ENGINE_NAME)
        && field("version") == Some(ENGINE_VERSION)
        && field("typstVersion") == Some(TYPST_VERSION)
        && field("target") == Some("x86_64-pc-windows-msvc")
        && field("executable") == Some("typst.exe")
        && field("typstRepository") == Some("Sovichea/typst")
        && field("typstCommit") == Some("e3a60d5aa897d718b465efc3de0031c7d74efb3b")
        && field("krillaRepository") == Some("Sovichea/krilla")
        && field("krillaCommit") == Some("bb0873416484587814b9ecb682e262056f8effe2")
        && field("typstPatch") == Some("disabled")
        && field("textMode") == Some("english-only")
        && field("license") == Some("Apache-2.0")
}

#[tauri::command]
pub fn typst_engine_status<R: Runtime>(app_handle: AppHandle<R>) -> serde_json::Value {
    let root = active_engine_root(&app_handle);
    let exe = root.join("typst.exe");
    json!({
        "engine": ENGINE_NAME,
        "engineVersion": ENGINE_VERSION,
        "typstVersion": TYPST_VERSION,
        "license": "Apache-2.0",
        "source": "Sovichea/typst 0.15.1 unmodified source; Bengali PDF patch disabled",
        "available": engine_package_ready(&root),
        "bundled": bundled_engine_root(&app_handle).is_some_and(|path| engine_package_ready(&path)),
        "executable": exe.to_string_lossy(),
        "textMode": "english-only",
        "patch": "disabled",
        "purpose": "Selectable/searchable English vector text, tables and graphics. Bengali PDF shaping is temporarily disabled."
    })
}

#[tauri::command]
pub async fn download_typst_engine<R: Runtime>(app_handle: AppHandle<R>) -> Result<serde_json::Value, String> {
    #[cfg(not(windows))]
    {
        let _ = app_handle;
        Err("The Jan Vector PDF Engine currently supports Windows x64.".into())
    }
    #[cfg(windows)]
    {
        let bundled = bundled_engine_root(&app_handle)
            .filter(|path| engine_package_ready(path))
            .ok_or_else(|| "The bundled Jan Vector PDF Engine is missing from the application resources. Reinstall the MSI package.".to_string())?;
        let root = engine_root(&app_handle);
        let bundled_for_task = bundled.clone();
        let root_for_task = root.clone();
        tauri::async_runtime::spawn_blocking(move || {
            fs::create_dir_all(&root_for_task)
                .map_err(|e| format!("Could not create enhanced PDF engine directory: {e}"))?;
            for name in ["typst.exe", "LICENSE", "ENGINE_RELEASE.json"] {
                fs::copy(bundled_for_task.join(name), root_for_task.join(name))
                    .map_err(|e| format!("Could not install bundled PDF engine file '{name}': {e}"))?;
            }
            let version = Command::new(root_for_task.join("typst.exe")).arg("--version").output()
                .map_err(|e| format!("Enhanced Typst was installed but could not start: {e}"))?;
            if !version.status.success() || !String::from_utf8_lossy(&version.stdout).contains(TYPST_VERSION) {
                return Err("The bundled enhanced Typst executable failed its version check.".into());
            }
            Ok::<(), String>(())
        }).await.map_err(|e| format!("Jan PDF engine installation task failed: {e}"))??;

        if !engine_package_ready(&root) {
            return Err("The installed Jan Vector PDF Engine failed its license or source-manifest verification.".into());
        }

        Ok(json!({
            "engine": ENGINE_NAME,
            "engineVersion": ENGINE_VERSION,
            "typstVersion": TYPST_VERSION,
            "license": "Apache-2.0",
            "source": "Sovichea/typst 0.15.1 unmodified source; Bengali PDF patch disabled",
            "available": true,
            "bundled": true,
            "executable": executable(&app_handle).to_string_lossy(),
            "message": "The bundled English-only vector PDF engine was installed and verified."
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
    if source.chars().any(|ch| ('\u{0980}'..='\u{09FF}').contains(&ch)) {
        return Err("PDF export is temporarily English-only while Bengali Unicode shaping is disabled. Use DOCX for Bengali or mixed Bengali-English documents.".into());
    }
    if images.len() > 64 {
        return Err("A maximum of 64 embedded document images is allowed.".into());
    }
    let root = active_engine_root(&app_handle);
    let exe = root.join("typst.exe");
    if !engine_package_ready(&root) {
        return Err("The Jan Vector PDF Engine is missing or incomplete. Check get_jan_pdf_engine_status and ask the user to reinstall the Windows MSI.".into());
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
                "name": ENGINE_NAME,
                "version": ENGINE_VERSION,
                "target": "x86_64-pc-windows-msvc",
                "executable": "typst.exe",
                "typstVersion": TYPST_VERSION,
                "typstRepository": "Sovichea/typst",
                "typstCommit": "e3a60d5aa897d718b465efc3de0031c7d74efb3b",
                "krillaRepository": "Sovichea/krilla",
                "krillaCommit": "bb0873416484587814b9ecb682e262056f8effe2",
                "typstPatch": "disabled",
                "textMode": "english-only",
                "license": "Apache-2.0"
            }))
            .expect("serialize source manifest"),
        )
        .expect("write source manifest");
    }

    #[test]
    fn bundled_engine_lookup_accepts_tauri_preserved_resources_directory() {
        let resource_dir = temp_engine_root("resource-layout");
        let nested = resource_dir.join("resources").join("typst-engine");
        write_valid_package(&nested);
        assert_eq!(find_bundled_engine_root(&resource_dir), Some(nested));
        let _ = fs::remove_dir_all(resource_dir);
    }

    #[test]
    fn bundled_engine_lookup_accepts_direct_resources_directory() {
        let resource_dir = temp_engine_root("direct-resource-layout");
        let direct = resource_dir.join("typst-engine");
        write_valid_package(&direct);
        assert_eq!(find_bundled_engine_root(&resource_dir), Some(direct));
        let _ = fs::remove_dir_all(resource_dir);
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
    fn pinned_english_vector_package_is_ready() {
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
