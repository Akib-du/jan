//! Jan-managed OSGeo4W geospatial engine.
//! Installs GDAL/OGR, PROJ, GEOS and GRASS in Jan's application data directory.
//! Processing is exposed as a strict allow-listed argument-vector API (never a shell).
use crate::core::{
    app::commands::get_jan_data_folder_path,
    filesystem::grants::ReadGrants,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use tauri::{AppHandle, Manager, Runtime};
use uuid::Uuid;

#[cfg(windows)]
const OSGEO4W_SETUP_URL: &str = "https://download.osgeo.org/osgeo4w/v2/osgeo4w-setup.exe";
#[cfg(windows)]
const OSGEO4W_SITE: &str = "https://download.osgeo.org/osgeo4w/v2/";
#[cfg(windows)]
const MAX_SETUP_BYTES: usize = 32 * 1024 * 1024;
const ALLOWED_TOOLS: &[&str] = &[
    "gdalinfo", "gdal_create", "gdal_translate", "gdalwarp", "gdal_rasterize",
    "gdaladdo", "gdal_grid", "gdaltransform", "gdaldem", "gdalbuildvrt", "gdal_contour", "ogrinfo",
    "ogr2ogr", "gdalsrsinfo", "projinfo",
];

fn engine_root<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    get_jan_data_folder_path(app.clone()).join("gis-engine").join("osgeo4w")
}

fn binary(root: &Path, name: &str) -> PathBuf {
    root.join("bin").join(format!("{name}.exe"))
}

fn status<R: Runtime>(app: &AppHandle<R>) -> Value {
    let root = engine_root(app);
    let tools: Vec<&str> = ALLOWED_TOOLS.iter()
        .copied()
        .filter(|name| binary(&root, name).is_file())
        .collect();
    json!({
        "engine": "OSGeo4W",
        "available": binary(&root, "gdalinfo").is_file()
            && binary(&root, "ogr2ogr").is_file()
            && binary(&root, "projinfo").is_file()
            && (root.join("bin").join("geos_c.dll").is_file()
                || root.join("bin").join("geos.dll").is_file()),
        "engineDirectory": root.to_string_lossy(),
        "components": {
            "GDAL": binary(&root, "gdalinfo").is_file(),
            "OGR": binary(&root, "ogr2ogr").is_file(),
            "PROJ": binary(&root, "projinfo").is_file(),
            "GEOS": root.join("bin").join("geos_c.dll").is_file()
                || root.join("bin").join("geos.dll").is_file(),
            "GRASS": root.join("apps").join("grass").is_dir()
        },
        "availableTools": tools,
        "supportedFormats": [
            "GeoTIFF", "COG", "VRT", "IMG", "NetCDF", "HDF",
            "Shapefile", "GeoPackage", "GeoJSON", "KML", "GML",
            "CSV", "FlatGeobuf", "LAS/LAZ when the corresponding driver is present"
        ],
        "outputDirectory": get_jan_data_folder_path(app.clone())
            .join("generated-gis").to_string_lossy()
    })
}

#[tauri::command]
pub fn gis_native_status<R: Runtime>(app_handle: AppHandle<R>) -> Value {
    status(&app_handle)
}

#[tauri::command]
pub async fn install_gis_native_engine<R: Runtime>(app_handle: AppHandle<R>) -> Result<Value, String> {
    #[cfg(not(windows))]
    {
        let _ = app_handle;
        return Err("The managed OSGeo4W installer currently supports Windows x64.".into());
    }
    #[cfg(windows)]
    {
        let response = reqwest::get(OSGEO4W_SETUP_URL).await
            .map_err(|e| format!("Could not download the official OSGeo4W installer: {e}"))?;
        if !response.status().is_success() {
            return Err(format!("OSGeo4W installer download returned HTTP {}.", response.status()));
        }
        let bytes = response.bytes().await
            .map_err(|e| format!("Could not read the OSGeo4W installer: {e}"))?;
        if bytes.is_empty() || bytes.len() > MAX_SETUP_BYTES {
            return Err("The OSGeo4W installer download is empty or exceeds the 32 MB safety limit.".into());
        }

        let root = engine_root(&app_handle);
        let cache = get_jan_data_folder_path(app_handle.clone())
            .join("gis-engine").join("osgeo4w-package-cache");
        fs::create_dir_all(&root).map_err(|e| format!("Could not create GIS engine folder: {e}"))?;
        fs::create_dir_all(&cache).map_err(|e| format!("Could not create GIS package cache: {e}"))?;
        let installer = get_jan_data_folder_path(app_handle.clone())
            .join("gis-engine").join("osgeo4w-setup.exe");
        fs::write(&installer, &bytes).map_err(|e| format!("Could not save OSGeo4W installer: {e}"))?;

        let root_for_task = root.clone();
        let cache_for_task = cache.clone();
        let installer_for_task = installer.clone();
        tauri::async_runtime::spawn_blocking(move || {
            // OSGeo4W resolves and verifies each package from its HTTPS package
            // catalogue. Install only the command-line geospatial stack; no QGIS
            // desktop UI is pulled into Jan.
            let output = Command::new(&installer_for_task)
                .arg("-q").arg("-A").arg("-a").arg("x86_64").arg("-k")
                .arg("-R").arg(&root_for_task)
                .arg("-l").arg(&cache_for_task)
                .arg("-s").arg(OSGEO4W_SITE)
                .arg("-P").arg("gdal,proj,geos,grass")
                .output()
                .map_err(|e| format!("Could not launch OSGeo4W setup: {e}"))?;
            if !output.status.success() {
                return Err(format!(
                    "OSGeo4W setup failed ({}).\n{}\n{}",
                    output.status,
                    String::from_utf8_lossy(&output.stdout).chars().take(6000).collect::<String>(),
                    String::from_utf8_lossy(&output.stderr).chars().take(6000).collect::<String>()
                ));
            }
            for required in ["gdalinfo", "ogr2ogr", "projinfo"] {
                if !binary(&root_for_task, required).is_file() {
                    return Err(format!("OSGeo4W finished but required component '{required}' is missing."));
                }
            }
            if !root_for_task.join("bin").join("geos_c.dll").is_file()
                && !root_for_task.join("bin").join("geos.dll").is_file() {
                return Err("OSGeo4W finished but the GEOS geometry library is missing.".into());
            }
            Ok::<(), String>(())
        }).await.map_err(|e| format!("GIS installation task failed: {e}"))??;
        Ok(json!({
            "engine": "OSGeo4W",
            "available": true,
            "engineDirectory": root.to_string_lossy(),
            "components": ["GDAL", "OGR", "PROJ", "GEOS", "GRASS"],
            "message": "OSGeo4W installed and the GDAL/OGR/PROJ command-line components passed their presence checks."
        }))
    }
}

fn validate_input<R: Runtime>(app: &AppHandle<R>, value: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(value.trim());
    if !path.is_absolute() {
        return Err(format!("Input paths must be absolute: {value}"));
    }
    let canonical = fs::canonicalize(&path)
        .map_err(|e| format!("Could not access GIS input '{value}': {e}"))?;
    if !canonical.is_file() {
        return Err(format!("GIS input is not a file: {value}"));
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
    let path = Path::new(value);
    if value.is_empty() || value.len() > 160
        || path.file_name().and_then(|name| name.to_str()) != Some(value)
        || value.contains("..")
        || !value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' )) {
        return Err(format!("Unsafe GIS output filename: {value}"));
    }
    let extension = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(extension.as_str(),
        "tif" | "tiff" | "vrt" | "img" | "gpkg" | "shp" | "geojson" |
        "json" | "kml" | "gml" | "csv" | "fgb" | "nc" | "las" | "laz" | "txt") {
        return Err(format!("Unsupported GIS output extension: .{extension}"));
    }
    Ok(value.to_string())
}

fn run_blocking<R: Runtime>(
    app: AppHandle<R>,
    tool_name: String,
    arguments: Vec<String>,
    inputs: Vec<String>,
    outputs: Vec<String>,
) -> Result<Value, String> {
    if !ALLOWED_TOOLS.contains(&tool_name.as_str()) {
        return Err(format!("'{tool_name}' is not an allowed OSGeo4W command. Use list_jan_gis_native_tools."));
    }
    if arguments.len() > 100 || inputs.len() > 20 || outputs.len() > 20 {
        return Err("GIS operation exceeds the maximum number of arguments or files.".into());
    }
    let root = engine_root(&app);
    let executable = binary(&root, &tool_name);
    if !executable.is_file() {
        return Err("The managed GDAL/OGR/PROJ engine is not installed. Ask the user before calling install_jan_gis_native_engine.".into());
    }

    let mut resolved_inputs = Vec::new();
    for input in &inputs {
        resolved_inputs.push(validate_input(&app, input)?);
    }
    let run_id = Uuid::new_v4().to_string();
    let output_dir = get_jan_data_folder_path(app.clone()).join("generated-gis").join(run_id);
    fs::create_dir_all(&output_dir).map_err(|e| format!("Could not create GIS output directory: {e}"))?;
    let mut resolved_outputs = Vec::new();
    for output in &outputs {
        let name = safe_output_name(output)?;
        resolved_outputs.push(output_dir.join(name));
    }

    let mut args = Vec::with_capacity(arguments.len());
    for argument in arguments {
        if argument.len() > 8192 {
            return Err("A GIS command argument exceeds 8192 characters.".into());
        }
        if Path::new(&argument).is_absolute() {
            return Err("Pass file paths through {input:N} or {output:N} placeholders.".into());
        }
        let mut resolved = argument;
        for (index, path) in resolved_inputs.iter().enumerate() {
            resolved = resolved.replace(&format!("{{input:{index}}}"), &path.to_string_lossy());
        }
        for (index, path) in resolved_outputs.iter().enumerate() {
            resolved = resolved.replace(&format!("{{output:{index}}}"), &path.to_string_lossy());
        }
        if resolved.contains("{input:") || resolved.contains("{output:") {
            return Err(format!("GIS argument contains an invalid file placeholder: {resolved}"));
        }
        args.push(resolved);
    }

    let mut command = Command::new(&executable);
    command.args(&args)
        .env("OSGEO4W_ROOT", &root)
        .env("GDAL_DATA", root.join("share").join("gdal"))
        .env("PROJ_DATA", root.join("share").join("proj"))
        .env("PROJ_LIB", root.join("share").join("proj"));
    let old_path = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![root.join("bin")];
    paths.extend(std::env::split_paths(&old_path));
    if let Ok(joined) = std::env::join_paths(paths) { command.env("PATH", joined); }
    let result = command.output().map_err(|e| format!("Could not execute {tool_name}: {e}"))?;
    let stdout = String::from_utf8_lossy(&result.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&result.stderr).trim().to_string();
    if !result.status.success() {
        return Err(format!(
            "{tool_name} failed ({}).\n{}\n{}",
            result.status,
            stdout.chars().take(10000).collect::<String>(),
            stderr.chars().take(6000).collect::<String>()
        ));
    }

    let mut generated = Vec::new();
    if let Ok(entries) = fs::read_dir(&output_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                generated.push(path.to_string_lossy().into_owned());
            }
        }
    }
    for path in resolved_outputs {
        let path_string = path.to_string_lossy().into_owned();
        if path.exists() && !generated.iter().any(|existing| existing == &path_string) {
            generated.push(path_string);
        }
    }
    Ok(json!({
        "success": true,
        "engine": "OSGeo4W / GDAL / OGR / PROJ / GEOS",
        "tool": tool_name,
        "inputs": resolved_inputs.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>(),
        "output_files": generated,
        "output_directory": output_dir.to_string_lossy(),
        "stdout": stdout.chars().take(16000).collect::<String>(),
        "stderr": stderr.chars().take(8000).collect::<String>()
    }))
}

#[tauri::command]
pub async fn run_gis_native_tool<R: Runtime>(
    app_handle: AppHandle<R>,
    tool_name: String,
    arguments: Vec<String>,
    inputs: Vec<String>,
    outputs: Vec<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_blocking(app_handle, tool_name, arguments, inputs, outputs)
    }).await.map_err(|e| format!("GIS processing task failed: {e}"))?
}

#[tauri::command]
pub fn list_gis_native_tools<R: Runtime>(app_handle: AppHandle<R>) -> Value {
    let state = status(&app_handle);
    json!({
        "engine": "OSGeo4W",
        "components": state.get("components"),
        "available": state.get("available"),
        "tools": state.get("availableTools"),
        "examples": [
            {"tool":"gdalinfo","arguments":["-json","{input:0}"],"inputs":["raster.tif"],"outputs":[]},
            {"tool":"gdal_translate","arguments":["-of","GTiff","{input:0}","{output:0}"],"inputs":["source.tif"],"outputs":["converted.tif"]},
            {"tool":"gdalwarp","arguments":["-t_srs","EPSG:32646","-r","bilinear","{input:0}","{output:0}"],"inputs":["source.tif"],"outputs":["reprojected.tif"]},
            {"tool":"ogr2ogr","arguments":["-f","GPKG","{output:0}","{input:0}"],"inputs":["source.shp"],"outputs":["converted.gpkg"]},
            {"tool":"gdaldem","arguments":["slope","{input:0}","{output:0}","-compute_edges"],"inputs":["dem.tif"],"outputs":["slope.tif"]},
            {"tool":"ogrinfo","arguments":["-so","-al","{input:0}"],"inputs":["vector.gpkg"],"outputs":[]},
            {"tool":"projinfo","arguments":["EPSG:32646"],"inputs":[],"outputs":[]}
        ]
    })
}
