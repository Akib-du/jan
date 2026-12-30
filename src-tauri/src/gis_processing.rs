//! Jan-managed WhiteboxTools backend for chat-driven geospatial processing.
//! The engine is downloaded on demand and runs only against paths the user has
//! explicitly granted to Jan (picked files or safe @path references).

use crate::core::{
    app::commands::get_jan_data_folder_path,
    filesystem::grants::ReadGrants,
};
use serde_json::{json, Value};
#[cfg(windows)]
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
#[cfg(windows)]
use std::io::Cursor;
use tauri::{AppHandle, Manager, Runtime};
use uuid::Uuid;

const ENGINE_VERSION: &str = "2.4.0";
#[cfg(windows)]
const WINDOWS_URL: &str =
    "https://www.whiteboxgeo.com/WBT_Windows/WhiteboxTools_win_amd64.zip";
#[cfg(windows)]
const WINDOWS_SHA256: &str =
    "2b39f0fc90f73b295467850bd470bfacd3dab34e84b8550c049d30b4f7600d6b";

fn engine_root<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    get_jan_data_folder_path(app.clone())
        .join("gis-engine")
        .join(format!("whiteboxtools-{ENGINE_VERSION}"))
}

fn executable_name() -> &'static str {
    if cfg!(windows) { "whitebox_tools.exe" } else { "whitebox_tools" }
}

fn find_executable(root: &Path) -> Option<PathBuf> {
    let expected = executable_name();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let Ok(entries) = fs::read_dir(directory) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                pending.push(path);
            } else if path.file_name().and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case(expected)) {
                return Some(path);
            }
        }
    }
    None
}

fn status_value<R: Runtime>(app: &AppHandle<R>) -> Value {
    let root = engine_root(app);
    let executable = find_executable(&root);
    json!({
        "engine": "WhiteboxTools",
        "version": ENGINE_VERSION,
        "available": executable.is_some(),
        "engineDirectory": root.to_string_lossy(),
        "executable": executable.map(|path| path.to_string_lossy().into_owned()),
        "supportedPlatforms": ["Windows x64"],
        "supportedInputs": [
            "ESRI Shapefile (.shp; keep .shx/.dbf/.prj sidecars beside it)",
            "GeoTIFF (.tif, .tiff)",
            "Whitebox raster (.dep)",
            "CSV for Whitebox tools that accept point tables",
            "LiDAR (.las, .laz)"
        ],
        "outputDirectory": get_jan_data_folder_path(app.clone()).join("generated-gis").to_string_lossy()
    })
}

#[tauri::command]
pub fn gis_engine_status<R: Runtime>(app_handle: AppHandle<R>) -> Value {
    status_value(&app_handle)
}

#[cfg(windows)]
fn extract_verified_archive(bytes: Vec<u8>, root: &Path) -> Result<PathBuf, String> {
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual_hash = hex::encode(hasher.finalize());
    if actual_hash != WINDOWS_SHA256 {
        return Err(format!(
            "WhiteboxTools archive checksum mismatch. Expected {WINDOWS_SHA256}, received {actual_hash}."
        ));
    }

    if root.exists() {
        fs::remove_dir_all(root)
            .map_err(|error| format!("Could not replace the previous GIS engine folder: {error}"))?;
    }
    fs::create_dir_all(root)
        .map_err(|error| format!("Could not create GIS engine folder: {error}"))?;

    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| format!("Invalid WhiteboxTools ZIP archive: {error}"))?;
    if archive.len() > 5000 {
        return Err("WhiteboxTools archive contains an unreasonable number of files.".into());
    }

    for index in 0..archive.len() {
        let mut entry = archive.by_index(index)
            .map_err(|error| format!("Could not read GIS engine archive entry: {error}"))?;
        let Some(relative_path) = entry.enclosed_name() else {
            return Err("WhiteboxTools archive contains an unsafe file path.".into());
        };
        if entry.size() > 512 * 1024 * 1024 {
            return Err("WhiteboxTools archive contains a file larger than the safety limit.".into());
        }
        let destination = root.join(relative_path);
        if entry.is_dir() {
            fs::create_dir_all(&destination)
                .map_err(|error| format!("Could not create GIS engine folder: {error}"))?;
            continue;
        }
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("Could not create GIS engine folder: {error}"))?;
        }
        let mut output = fs::File::create(&destination)
            .map_err(|error| format!("Could not write GIS engine file: {error}"))?;
        std::io::copy(&mut entry, &mut output)
            .map_err(|error| format!("Could not extract GIS engine file: {error}"))?;
    }

    let executable = find_executable(root)
        .ok_or_else(|| "WhiteboxTools archive did not contain its executable.".to_string())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(&executable).map_err(|error| error.to_string())?.permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&executable, permissions)
            .map_err(|error| format!("Could not mark WhiteboxTools as executable: {error}"))?;
    }
    Ok(executable)
}

#[tauri::command]
pub async fn download_gis_engine<R: Runtime>(app_handle: AppHandle<R>) -> Result<Value, String> {
    #[cfg(not(windows))]
    {
        let _ = app_handle;
        Err("The Jan-managed WhiteboxTools installer currently supports Windows x64 only.".into())
    }

    #[cfg(windows)]
    {
        let response = reqwest::get(WINDOWS_URL).await
            .map_err(|error| format!("Could not download WhiteboxTools: {error}"))?;
        if !response.status().is_success() {
            return Err(format!("WhiteboxTools download returned HTTP {}.", response.status()));
        }
        let bytes = response.bytes().await
            .map_err(|error| format!("Could not read WhiteboxTools download: {error}"))?;
        if bytes.len() > 80 * 1024 * 1024 {
            return Err("WhiteboxTools download exceeded the 80 MB safety limit.".into());
        }
        let root = engine_root(&app_handle);
        let executable = tauri::async_runtime::spawn_blocking(move || {
            extract_verified_archive(bytes.to_vec(), &root)
        }).await.map_err(|error| format!("GIS engine installation task failed: {error}"))??;

        let version_check = Command::new(&executable).arg("--version").output()
            .map_err(|error| format!("WhiteboxTools was extracted but could not start: {error}"))?;
        if !version_check.status.success() {
            return Err(format!(
                "WhiteboxTools installation failed its startup check: {}",
                String::from_utf8_lossy(&version_check.stderr)
            ));
        }
        Ok(json!({
            "engine": "WhiteboxTools",
            "version": ENGINE_VERSION,
            "available": true,
            "executable": executable.to_string_lossy(),
            "message": "WhiteboxTools was downloaded, checksum-verified, extracted, and started successfully."
        }))
    }
}

fn executable_from_app<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    status_value(app).get("executable").and_then(Value::as_str).map(PathBuf::from)
        .ok_or_else(|| "The GIS engine is not installed. Ask the user for permission to download WhiteboxTools first.".to_string())
}

fn capture_text(output: std::process::Output) -> (bool, String, String) {
    (
        output.status.success(),
        String::from_utf8_lossy(&output.stdout).trim().to_string(),
        String::from_utf8_lossy(&output.stderr).trim().to_string(),
    )
}

#[tauri::command]
pub fn list_gis_tools<R: Runtime>(app_handle: AppHandle<R>) -> Result<Value, String> {
    let executable = executable_from_app(&app_handle)?;
    let output = Command::new(executable).arg("--listtools").output()
        .map_err(|error| format!("Could not start WhiteboxTools: {error}"))?;
    let (success, stdout, stderr) = capture_text(output);
    if !success {
        return Err(format!("WhiteboxTools could not list its tools: {stdout}\n{stderr}"));
    }
    Ok(json!({
        "engine": "WhiteboxTools",
        "version": ENGINE_VERSION,
        "tools": format!("{stdout}\n{stderr}").chars().take(18000).collect::<String>()
    }))
}

fn validate_tool_name(tool_name: &str) -> Result<(), String> {
    if tool_name.is_empty() || tool_name.len() > 100
        || !tool_name.chars().all(|character| character.is_ascii_alphanumeric()) {
        return Err("Invalid WhiteboxTools tool name.".into());
    }
    Ok(())
}

#[tauri::command]
pub fn gis_tool_help<R: Runtime>(app_handle: AppHandle<R>, tool_name: String) -> Result<String, String> {
    validate_tool_name(&tool_name)?;
    let executable = executable_from_app(&app_handle)?;
    let output = Command::new(executable).arg(format!("--toolhelp={tool_name}")).output()
        .map_err(|error| format!("Could not start WhiteboxTools: {error}"))?;
    let (success, stdout, stderr) = capture_text(output);
    let text = format!("{stdout}\n{stderr}").trim().to_string();
    if !success || text.is_empty() {
        return Err(format!("Could not retrieve help for '{tool_name}': {text}"));
    }
    Ok(text.chars().take(12000).collect())
}

fn is_path_parameter(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    matches!(key.as_str(),
        "input" | "input1" | "input2" | "input_file" | "input_raster" |
        "input_vector" | "dem" | "streams" | "pour_pts" | "points" |
        "vector" | "raster" | "source" | "overlay" | "mask" | "base" |
        "stream" | "flow_accumulation" | "flow_pointer" | "weights" |
        "predictors" | "training" | "reference" | "clip" | "polygons" |
        "lines" | "outlet_pts" | "streams_file" | "destination"
    ) || key.ends_with("_file")
      || key.ends_with("_raster")
      || key.ends_with("_vector")
      || key.ends_with("_shapefile")
      || key.ends_with("_pts")
      || key.ends_with("_dem")
      || key.ends_with("_mask")
      || key.ends_with("_lidar")
}

fn is_output_parameter(key: &str) -> bool {
    matches!(key.to_ascii_lowercase().as_str(),
        "output" | "output_file" | "output_raster" | "output_vector" | "out_file"
    )
}

fn validate_and_resolve_input<R: Runtime>(app: &AppHandle<R>, value: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(value.trim());
    if !path.is_absolute() {
        return Err(format!("GIS input paths must be absolute paths: {value}"));
    }
    let canonical = fs::canonicalize(&path)
        .map_err(|error| format!("Could not access GIS input {value}: {error}"))?;
    if !canonical.is_file() {
        return Err(format!("GIS input is not a file: {value}"));
    }
    let extension = canonical.extension().and_then(|extension| extension.to_str())
        .unwrap_or("").to_ascii_lowercase();
    if !matches!(extension.as_str(), "shp" | "tif" | "tiff" | "dep" | "csv" | "las" | "laz" | "txt") {
        return Err(format!(
            "Unsupported GIS input type .{extension}. WhiteboxTools 2.4 accepts Shapefile, GeoTIFF, Whitebox raster, CSV for compatible tools, and LAS/LAZ."
        ));
    }

    let data_root = fs::canonicalize(get_jan_data_folder_path(app.clone()))
        .unwrap_or_else(|_| get_jan_data_folder_path(app.clone()));
    let inside_data = canonical.starts_with(&data_root);
    let grants = app.try_state::<ReadGrants>()
        .ok_or_else(|| "Jan's file access permissions are not ready yet.".to_string())?;
    if !inside_data && !grants.allows(&canonical) && !grants.allows_typed_reference(&canonical) {
        return Err("Jan is not allowed to read this file. Attach/select it in Jan or reference it with @path, then retry.".into());
    }
    Ok(canonical)
}

fn safe_output_name(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 120 {
        return Err("Output filename must contain 1–120 characters.".into());
    }
    let path = Path::new(trimmed);
    if path.file_name().and_then(|name| name.to_str()) != Some(trimmed)
        || trimmed.contains("..")
        || !trimmed.chars().all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-' | ' ')) {
        return Err("Output must be a simple filename, not a path.".into());
    }
    let extension = path.extension().and_then(|extension| extension.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(extension.as_str(), "tif" | "tiff" | "dep" | "shp" | "csv" | "las" | "laz" | "txt") {
        return Err("Output extension must be .tif, .tiff, .dep, .shp, .csv, .las, .laz, or .txt.".into());
    }
    Ok(trimmed.to_string())
}

fn run_tool_blocking<R: Runtime>(app: AppHandle<R>, tool_name: String, parameters: Value) -> Result<Value, String> {
    validate_tool_name(&tool_name)?;
    let executable = executable_from_app(&app)?;
    let catalogue_output = Command::new(&executable).arg("--listtools").output()
        .map_err(|error| format!("Could not start WhiteboxTools: {error}"))?;
    let (catalogue_ok, catalogue, catalogue_error) = capture_text(catalogue_output);
    if !catalogue_ok {
        return Err(format!("Could not verify WhiteboxTools tool catalogue: {catalogue_error}"));
    }
    let found = catalogue.split(|character: char| !character.is_ascii_alphanumeric())
        .any(|token| token.eq_ignore_ascii_case(&tool_name));
    if !found {
        return Err(format!("WhiteboxTools does not list '{tool_name}'. Call list_jan_gis_tools and choose an exact tool name."));
    }

    let object = parameters.as_object()
        .ok_or_else(|| "parameters must be a JSON object of WhiteboxTools parameter names and values.".to_string())?;
    if object.len() > 40 {
        return Err("A maximum of 40 parameters is allowed per GIS operation.".into());
    }
    let run_id = Uuid::new_v4().to_string();
    let output_dir = get_jan_data_folder_path(app.clone()).join("generated-gis").join(&run_id);
    fs::create_dir_all(&output_dir).map_err(|error| format!("Could not create GIS output folder: {error}"))?;

    let mut args = vec![format!("--run={tool_name}"), format!("--wd={}", output_dir.to_string_lossy())];
    let mut outputs: Vec<PathBuf> = Vec::new();
    let mut input_paths: Vec<String> = Vec::new();

    for (key, value) in object {
        if key.is_empty() || key.len() > 64
            || !key.chars().all(|character| character.is_ascii_alphanumeric() || character == '_')
            || key.starts_with('_') {
            return Err(format!("Invalid WhiteboxTools parameter name: {key}"));
        }
        if is_output_parameter(key) {
            let name = safe_output_name(value.as_str().unwrap_or("result.tif"))?;
            let path = output_dir.join(name);
            args.push(format!("--{key}={}", path.to_string_lossy()));
            outputs.push(path);
            continue;
        }
        let string_value = value.as_str();
        let looks_like_path = string_value.is_some_and(|text| Path::new(text).is_absolute());
        if is_path_parameter(key) || looks_like_path {
            let value = string_value.ok_or_else(|| format!("GIS input parameter '{key}' must be a file path string."))?;
            let canonical = validate_and_resolve_input(&app, value)?;
            input_paths.push(canonical.to_string_lossy().into_owned());
            args.push(format!("--{key}={}", canonical.to_string_lossy()));
            continue;
        }
        match value {
            Value::String(text) => {
                if text.len() > 4000 { return Err(format!("Parameter '{key}' exceeds 4000 characters.")); }
                args.push(format!("--{key}={text}"));
            }
            Value::Number(number) => args.push(format!("--{key}={number}")),
            Value::Bool(true) => args.push(format!("--{key}")),
            Value::Bool(false) | Value::Null => {}
            _ => return Err(format!("Parameter '{key}' must be a string, number, boolean, or null.")),
        }
    }

    let working_dir = executable.parent().ok_or_else(|| "WhiteboxTools executable has no parent folder.".to_string())?;
    let result = Command::new(&executable).current_dir(working_dir).args(&args).output()
        .map_err(|error| format!("Could not execute WhiteboxTools: {error}"))?;
    let (success, stdout, stderr) = capture_text(result);
    if !success {
        return Err(format!(
            "WhiteboxTools operation '{tool_name}' failed.\n{}\n{}",
            stdout.chars().take(7000).collect::<String>(),
            stderr.chars().take(7000).collect::<String>()
        ));
    }

    let mut generated_files = Vec::new();
    if let Ok(entries) = fs::read_dir(&output_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                generated_files.push(path.to_string_lossy().into_owned());
            }
        }
    }
    for path in outputs {
        let output_string = path.to_string_lossy().into_owned();
        if path.exists() && !generated_files.iter().any(|item| item == &output_string) {
            generated_files.push(output_string);
        }
    }

    Ok(json!({
        "success": true,
        "engine": "WhiteboxTools",
        "tool": tool_name,
        "inputs": input_paths,
        "output_files": generated_files,
        "output_directory": output_dir.to_string_lossy(),
        "stdout": stdout.chars().take(12000).collect::<String>(),
        "stderr": stderr.chars().take(5000).collect::<String>()
    }))
}

#[tauri::command]
pub async fn run_gis_tool<R: Runtime>(app_handle: AppHandle<R>, tool_name: String, parameters: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || run_tool_blocking(app_handle, tool_name, parameters))
        .await
        .map_err(|error| format!("GIS processing task failed: {error}"))?
}
