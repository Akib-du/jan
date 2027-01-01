//! Jan-managed OSGeo4W geospatial engine.
//! Installs GDAL/OGR, PROJ, GEOS and GRASS in Jan's application data directory.
//! Processing is exposed as a strict allow-listed argument-vector API (never a shell).
use base64::Engine as _;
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
        "rasterThematicMapReady": binary(&root, "gdalinfo").is_file()
            && binary(&root, "gdaldem").is_file()
            && binary(&root, "gdal_translate").is_file(),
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
        Err("The managed OSGeo4W installer currently supports Windows x64.".into())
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
                .arg("-P").arg("gdal,proj,geos,grass,python3-core,python3-pip,python3-gdal,python3-numpy,python3-pandas,python3-scipy,python3-shapely,python3-pyproj,python3-rasterio,python3-geopandas,python3-networkx")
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


fn run_gdal_for_map(root: &Path, tool: &str, arguments: &[String]) -> Result<String, String> {
    if !matches!(tool, "gdalinfo" | "gdaldem" | "gdal_translate" | "gdalsrsinfo") {
        return Err(format!("Unsupported raster-map command: {tool}"));
    }
    let executable = binary(root, tool);
    if !executable.is_file() {
        return Err(format!(
            "The managed OSGeo4W installation is missing required command '{tool}'. Reinstall the Jan GIS engine and retry."
        ));
    }
    let mut command = Command::new(&executable);
    command.args(arguments)
        .env("OSGEO4W_ROOT", root)
        .env("GDAL_DATA", root.join("share").join("gdal"))
        .env("PROJ_DATA", root.join("share").join("proj"))
        .env("PROJ_LIB", root.join("share").join("proj"));
    let old_path = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![root.join("bin")];
    paths.extend(std::env::split_paths(&old_path));
    if let Ok(joined) = std::env::join_paths(paths) {
        command.env("PATH", joined);
    }
    let output = command.output()
        .map_err(|error| format!("Could not start {tool}: {error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(format!(
            "{tool} failed ({}).\n{}\n{}",
            output.status,
            stdout.chars().take(8000).collect::<String>(),
            stderr.chars().take(8000).collect::<String>()
        ));
    }
    Ok(stdout)
}

fn json_number(value: Option<&Value>) -> Option<f64> {
    value.and_then(|item| {
        item.as_f64().or_else(|| item.as_str().and_then(|text| text.parse::<f64>().ok()))
    }).filter(|number| number.is_finite())
}

fn raster_stat(band: &Value, name: &str) -> Option<f64> {
    let computed = if name == "minimum" { "computedMin" } else { "computedMax" };
    json_number(band.get(name))
        .or_else(|| json_number(band.get(computed)))
        .or_else(|| band.get("metadata")
            .and_then(|metadata| metadata.get(""))
            .and_then(|metadata| metadata.get(if name == "minimum" { "STATISTICS_MINIMUM" } else { "STATISTICS_MAXIMUM" }))
            .and_then(|value| value.as_str().and_then(|text| text.parse::<f64>().ok())))
        .filter(|number| number.is_finite())
}

fn svg_escape(value: &str) -> String {
    value.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn short_number(value: f64) -> String {
    let mut text = format!("{value:.4}");
    while text.contains('.') && text.ends_with('0') {
        text.pop();
    }
    if text.ends_with('.') {
        text.pop();
    }
    if text == "-0" { "0".into() } else { text }
}

fn raster_extent(transform: &[f64; 6], width: u64, height: u64) -> (f64, f64, f64, f64) {
    let corners = [
        (0.0, 0.0),
        (width as f64, 0.0),
        (0.0, height as f64),
        (width as f64, height as f64),
    ];
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for (pixel, line) in corners {
        let x = transform[0] + pixel * transform[1] + line * transform[2];
        let y = transform[3] + pixel * transform[4] + line * transform[5];
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    (min_x, min_y, max_x, max_y)
}

fn is_geographic_crs(wkt: &str) -> bool {
    let root = wkt.trim_start().to_ascii_lowercase();
    root.starts_with("geogcrs[") || root.starts_with("geogcs[")
}

fn metres_per_pixel(transform: &[f64; 6], height: u64, wkt: &str) -> Option<f64> {
    let lower = wkt.to_ascii_lowercase();
    if is_geographic_crs(wkt) {
        // Geographic-coordinate scale is approximate at the raster centre latitude.
        let latitude = (transform[3] + transform[5] * (height as f64 / 2.0)).clamp(-89.9, 89.9);
        let longitude_scale = 111_320.0 * latitude.to_radians().cos().abs();
        let pixel_metres = (transform[1] * longitude_scale).hypot(transform[4] * 110_574.0);
        return (pixel_metres.is_finite() && pixel_metres > 0.0).then_some(pixel_metres);
    }

    let unit_to_metres = if lower.contains("lengthunit[\"metre\",1")
        || lower.contains("lengthunit[\"meter\",1")
        || lower.contains("unit[\"metre\",1")
        || lower.contains("unit[\"meter\",1") {
        1.0
    } else if lower.contains("lengthunit[\"foot\",0.3048")
        || lower.contains("unit[\"foot\",0.3048") {
        0.3048
    } else if lower.contains("lengthunit[\"us survey foot\",0.3048006096")
        || lower.contains("unit[\"us survey foot\",0.3048006096") {
        0.3048006096
    } else {
        return None;
    };
    let pixel_metres = transform[1].hypot(transform[4]) * unit_to_metres;
    (pixel_metres.is_finite() && pixel_metres > 0.0).then_some(pixel_metres)
}

fn nice_scale_length(maximum_metres: f64) -> Option<f64> {
    if !maximum_metres.is_finite() || maximum_metres <= 0.0 {
        return None;
    }
    let power = 10_f64.powf(maximum_metres.log10().floor());
    [5.0, 2.0, 1.0, 0.5, 0.2, 0.1]
        .into_iter()
        .map(|factor| factor * power)
        .find(|candidate| *candidate <= maximum_metres)
}

struct RasterMapLayout<'a> {
    title: &'a str,
    preview_base64: &'a str,
    raster_width: u64,
    raster_height: u64,
    source_width: u64,
    source_height: u64,
    minimum: f64,
    maximum: f64,
    crs_label: &'a str,
    extent: (f64, f64, f64, f64),
    scale_metres_per_pixel: Option<f64>,
    north_up: bool,
    scale_is_approximate: bool,
    source_name: &'a str,
}

fn raster_map_svg(layout: RasterMapLayout<'_>) -> String {
    let RasterMapLayout {
        title,
        preview_base64,
        raster_width,
        raster_height,
        source_width,
        source_height,
        minimum,
        maximum,
        crs_label,
        extent,
        scale_metres_per_pixel,
        north_up,
        scale_is_approximate,
        source_name,
    } = layout;
    const MAP_X: f64 = 64.0;
    const MAP_Y: f64 = 142.0;
    const MAP_AREA_WIDTH: f64 = 1472.0;
    const MAP_AREA_HEIGHT: f64 = 790.0;

    let image_scale = (MAP_AREA_WIDTH / raster_width as f64)
        .min(MAP_AREA_HEIGHT / raster_height as f64);
    let image_width = raster_width as f64 * image_scale;
    let image_height = raster_height as f64 * image_scale;
    let image_x = MAP_X + (MAP_AREA_WIDTH - image_width) / 2.0;
    let image_y = MAP_Y + (MAP_AREA_HEIGHT - image_height) / 2.0;
    let title = svg_escape(title);
    let crs = svg_escape(crs_label);
    let source = svg_escape(source_name);
    let extent_text = format!(
        "X: {} to {}    Y: {} to {}",
        short_number(extent.0), short_number(extent.2),
        short_number(extent.1), short_number(extent.3)
    );

    let north_arrow = if north_up {
        format!(
            r##"<g transform="translate({:.1},{:.1})"><circle r="30" fill="#fff" fill-opacity=".92" stroke="#475569" stroke-width="1.5"/><path d="M 0,-22 L 13,11 L 0,4 L -13,11 Z" fill="#1f2937"/><path d="M 0,-22 L 0,4 L -13,11 Z" fill="#f8fafc"/><text x="0" y="-37" text-anchor="middle" font-family="Arial,sans-serif" font-size="19" font-weight="700" fill="#111827">N</text></g>"##,
            image_x + image_width - 55.0,
            image_y + 58.0
        )
    } else {
        String::new()
    };

    let scale_bar = if let Some(metres_per_pixel) = scale_metres_per_pixel {
        if let Some(scale_metres) = nice_scale_length(metres_per_pixel * image_width * 0.20) {
            let bar_width = scale_metres / metres_per_pixel * image_width / raster_width as f64;
            let label = if scale_metres >= 1000.0 {
                format!("{} km", short_number(scale_metres / 1000.0))
            } else {
                format!("{} m", short_number(scale_metres))
            };
            format!(
                r##"<g transform="translate({:.1},{:.1})"><rect x="-16" y="-39" width="{:.1}" height="70" rx="6" fill="#fff" fill-opacity=".88"/><rect x="0" y="0" width="{:.1}" height="12" fill="#111827"/><rect x="{:.1}" y="0" width="{:.1}" height="12" fill="#fff" stroke="#111827" stroke-width="1"/><text x="{:.1}" y="-9" font-family="Arial,sans-serif" font-size="18" fill="#111827">{}</text><text x="0" y="30" font-family="Arial,sans-serif" font-size="13" fill="#334155">Scale at raster centre</text></g>"##,
                image_x + 34.0,
                image_y + image_height - 42.0,
                bar_width + 32.0,
                bar_width / 2.0,
                bar_width / 2.0,
                bar_width / 2.0,
                bar_width + 5.0,
                label
            )
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let scale_note = if scale_bar.is_empty() {
        "Scale bar omitted: CRS units are not recognised.".to_string()
    } else if scale_is_approximate {
        "Scale bar is approximate at the raster centre latitude.".to_string()
    } else {
        "Scale bar derived from the raster geotransform and CRS units.".to_string()
    };

    format!(
        r##"<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1600" height="1160" viewBox="0 0 1600 1160">
<defs>
  <linearGradient id="raster-ramp" x1="0%" y1="0%" x2="100%" y2="0%">
    <stop offset="0%" stop-color="#008000"/><stop offset="25%" stop-color="#80c040"/><stop offset="50%" stop-color="#ffff00"/><stop offset="75%" stop-color="#ff8030"/><stop offset="100%" stop-color="#dc0000"/>
  </linearGradient>
</defs>
<rect width="1600" height="1160" fill="#ffffff"/>
<text x="64" y="62" font-family="Arial,sans-serif" font-size="36" font-weight="700" fill="#17324d">{title}</text>
<text x="64" y="98" font-family="Arial,sans-serif" font-size="17" fill="#526579">Single-band continuous raster  •  Green → red colour ramp  •  NoData transparent</text>
<rect x="{MAP_X}" y="{MAP_Y}" width="{MAP_AREA_WIDTH}" height="{MAP_AREA_HEIGHT}" fill="#f1f5f9" stroke="#64748b" stroke-width="1.5"/>
<image x="{image_x:.2}" y="{image_y:.2}" width="{image_width:.2}" height="{image_height:.2}" xlink:href="data:image/png;base64,{preview_base64}" preserveAspectRatio="none"/>
{north_arrow}
{scale_bar}
<text x="64" y="978" font-family="Arial,sans-serif" font-size="19" font-weight="700" fill="#1f2937">Raster value</text>
<rect x="64" y="994" width="930" height="24" rx="3" fill="url(#raster-ramp)" stroke="#475569" stroke-width=".7"/>
<text x="64" y="1046" font-family="Arial,sans-serif" font-size="17" fill="#1f2937">{minimum_label}</text>
<text x="529" y="1046" text-anchor="middle" font-family="Arial,sans-serif" font-size="17" fill="#1f2937">{middle_label}</text>
<text x="994" y="1046" text-anchor="end" font-family="Arial,sans-serif" font-size="17" fill="#1f2937">{maximum_label}</text>
<text x="1045" y="1002" font-family="Arial,sans-serif" font-size="17" font-weight="700" fill="#1f2937">Map information</text>
<text x="1045" y="1030" font-family="Arial,sans-serif" font-size="15" fill="#334155">CRS: {crs}</text>
<text x="1045" y="1057" font-family="Arial,sans-serif" font-size="15" fill="#334155">{width} × {height} pixels</text>
<text x="64" y="1090" font-family="Arial,sans-serif" font-size="14" fill="#475569">{source}</text>
<text x="64" y="1117" font-family="Arial,sans-serif" font-size="13" fill="#64748b">{extent_text}</text>
<text x="1045" y="1090" font-family="Arial,sans-serif" font-size="13" fill="#64748b">{scale_note}</text>
<text x="64" y="1145" font-family="Arial,sans-serif" font-size="12" fill="#94a3b8">Rendered from original raster pixels using GDAL. Colour stretch: {minimum_label} to {maximum_label}.</text>
</svg>"##,
        title = title,
        MAP_X = MAP_X,
        MAP_Y = MAP_Y,
        MAP_AREA_WIDTH = MAP_AREA_WIDTH,
        MAP_AREA_HEIGHT = MAP_AREA_HEIGHT,
        image_x = image_x,
        image_y = image_y,
        image_width = image_width,
        image_height = image_height,
        preview_base64 = preview_base64,
        north_arrow = north_arrow,
        scale_bar = scale_bar,
        minimum_label = short_number(minimum),
        middle_label = short_number((minimum + maximum) / 2.0),
        maximum_label = short_number(maximum),
        crs = crs,
        width = source_width,
        height = source_height,
        source = source,
        extent_text = svg_escape(&extent_text),
        scale_note = svg_escape(&scale_note),
    )
}

fn render_raster_map_blocking<R: Runtime>(
    app: AppHandle<R>,
    input_path: String,
    title: Option<String>,
    minimum: Option<f64>,
    maximum: Option<f64>,
) -> Result<Value, String> {
    let input = validate_input(&app, &input_path)?;
    let extension = input.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(extension.as_str(), "tif" | "tiff") {
        return Err("Raster thematic maps currently require a georeferenced GeoTIFF (.tif or .tiff).".into());
    }

    let root = engine_root(&app);
    for tool in ["gdalinfo", "gdaldem", "gdal_translate"] {
        if !binary(&root, tool).is_file() {
            return Err(format!("Jan's OSGeo4W GIS engine is missing '{tool}'. Install or repair the GIS engine before making a raster map."));
        }
    }

    let info_text = run_gdal_for_map(&root, "gdalinfo", &[
        "-json".into(), "-mm".into(), input.to_string_lossy().into_owned()
    ])?;
    let info: Value = serde_json::from_str(&info_text)
        .map_err(|error| format!("GDAL returned invalid raster metadata: {error}"))?;
    let dimensions = info.get("size").and_then(Value::as_array)
        .ok_or_else(|| "GDAL did not report raster dimensions.".to_string())?;
    let raster_width = dimensions.first().and_then(Value::as_u64)
        .filter(|value| *value > 0).ok_or_else(|| "Raster width is missing or zero.".to_string())?;
    let raster_height = dimensions.get(1).and_then(Value::as_u64)
        .filter(|value| *value > 0).ok_or_else(|| "Raster height is missing or zero.".to_string())?;
    let bands = info.get("bands").and_then(Value::as_array)
        .ok_or_else(|| "GDAL did not report raster bands.".to_string())?;
    if bands.len() != 1 {
        return Err(format!(
            "Raster thematic map currently expects a single-band continuous raster; this GeoTIFF has {} bands.",
            bands.len()
        ));
    }
    let band = &bands[0];
    let actual_minimum = raster_stat(band, "minimum")
        .ok_or_else(|| "GDAL could not calculate the raster minimum. Check NoData values and pixel data.".to_string())?;
    let actual_maximum = raster_stat(band, "maximum")
        .ok_or_else(|| "GDAL could not calculate the raster maximum. Check NoData values and pixel data.".to_string())?;
    let (minimum, maximum) = match (minimum, maximum) {
        (Some(minimum), Some(maximum)) => (minimum, maximum),
        (None, None) => (actual_minimum, actual_maximum),
        _ => return Err("Provide both minimum and maximum values, or leave both on automatic stretch.".into()),
    };
    if !minimum.is_finite() || !maximum.is_finite() || minimum >= maximum {
        return Err("The raster stretch requires finite values with minimum smaller than maximum.".into());
    }

    let transform_values = info.get("geoTransform").and_then(Value::as_array)
        .ok_or_else(|| "This GeoTIFF has no affine geotransform; a georeferenced raster is required for a map.".to_string())?;
    if transform_values.len() != 6 {
        return Err("GDAL returned an invalid raster geotransform.".into());
    }
    let mut transform = [0.0_f64; 6];
    for (index, value) in transform_values.iter().enumerate() {
        transform[index] = value.as_f64()
            .ok_or_else(|| "GDAL returned a non-numeric geotransform.".to_string())?;
    }
    let wkt = info.get("coordinateSystem").and_then(|value| value.get("wkt"))
        .and_then(Value::as_str).unwrap_or("");
    let crs_label = if wkt.is_empty() {
        "CRS not defined".to_string()
    } else {
        match run_gdal_for_map(&root, "gdalsrsinfo", &["-o".into(), "epsg".into(), input.to_string_lossy().into_owned()]) {
            Ok(output) if !output.trim().is_empty() => output.lines().find(|line| line.trim().starts_with("EPSG:"))
                .unwrap_or("CRS defined (see source GeoTIFF)").trim().to_string(),
            _ => "CRS defined (see source GeoTIFF)".to_string(),
        }
    };

    let output_dir = get_jan_data_folder_path(app.clone()).join("generated-gis").join(Uuid::new_v4().to_string());
    fs::create_dir_all(&output_dir).map_err(|error| format!("Could not create raster map output directory: {error}"))?;
    let stem = input.file_stem().and_then(|value| value.to_str()).unwrap_or("raster");
    let base: String = stem.chars()
        .map(|character| if character.is_ascii_alphanumeric() || matches!(character, '_' | '-') { character } else { '_' })
        .take(80).collect();
    let base = if base.trim_matches('_').is_empty() { "raster" } else { base.as_str() };
    let palette_path = output_dir.join("green_to_red.txt");
    let colorized_path = output_dir.join(format!("{base}_green_to_red.tif"));
    let preview_path = output_dir.join(format!("{base}_preview.png"));
    let map_path = output_dir.join(format!("{base}_thematic_map.svg"));

    let span = maximum - minimum;
    let stops = [
        (minimum, 0, 128, 0),
        (minimum + span * 0.25, 128, 192, 64),
        (minimum + span * 0.50, 255, 255, 0),
        (minimum + span * 0.75, 255, 128, 48),
        (maximum, 220, 0, 0),
    ];
    let mut palette = String::from("nv 0 0 0 0\n");
    for (value, red, green, blue) in stops {
        palette.push_str(&format!("{value:.15} {red} {green} {blue} 255\n"));
    }
    fs::write(&palette_path, palette)
        .map_err(|error| format!("Could not write raster colour ramp: {error}"))?;

    run_gdal_for_map(&root, "gdaldem", &[
        "color-relief".into(),
        input.to_string_lossy().into_owned(),
        palette_path.to_string_lossy().into_owned(),
        colorized_path.to_string_lossy().into_owned(),
        "-alpha".into(),
        "-co".into(), "COMPRESS=DEFLATE".into(),
        "-co".into(), "TILED=YES".into(),
    ])?;

    let output_scale = (1800.0 / raster_width as f64)
        .min(1400.0 / raster_height as f64)
        .min(1.0);
    let preview_width = ((raster_width as f64 * output_scale).round() as u64).max(1);
    let preview_height = ((raster_height as f64 * output_scale).round() as u64).max(1);
    run_gdal_for_map(&root, "gdal_translate", &[
        "-of".into(), "PNG".into(),
        "-outsize".into(), preview_width.to_string(), preview_height.to_string(),
        colorized_path.to_string_lossy().into_owned(),
        preview_path.to_string_lossy().into_owned(),
    ])?;
    let preview_bytes = fs::read(&preview_path)
        .map_err(|error| format!("Could not read rendered raster preview: {error}"))?;
    let preview_base64 = base64::engine::general_purpose::STANDARD.encode(&preview_bytes);

    let map_title = title.filter(|value| !value.trim().is_empty())
        .map(|value| value.trim().chars().filter(|character| !character.is_control()).take(160).collect::<String>())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| format!("{stem} Thematic Map"));
    let extent = raster_extent(&transform, raster_width, raster_height);
    let north_up = transform[2].abs() < 1e-10 && transform[4].abs() < 1e-10
        && transform[1] > 0.0 && transform[5] < 0.0;
    let scale = metres_per_pixel(&transform, raster_height, wkt);
    let svg = raster_map_svg(RasterMapLayout {
        title: &map_title,
        preview_base64: &preview_base64,
        raster_width: preview_width,
        raster_height: preview_height,
        source_width: raster_width,
        source_height: raster_height,
        minimum,
        maximum,
        crs_label: &crs_label,
        extent,
        scale_metres_per_pixel: scale,
        north_up,
        scale_is_approximate: is_geographic_crs(wkt),
        source_name: input.file_name().and_then(|value| value.to_str()).unwrap_or("input.tif"),
    });
    fs::write(&map_path, svg.as_bytes())
        .map_err(|error| format!("Could not write raster thematic map layout: {error}"))?;

    Ok(json!({
        "success": true,
        "engine": "GDAL / OSGeo4W",
        "input": input.to_string_lossy(),
        "map_svg": map_path.to_string_lossy(),
        "preview_png": preview_path.to_string_lossy(),
        "colorized_geotiff": colorized_path.to_string_lossy(),
        "minimum": minimum,
        "maximum": maximum,
        "source_minimum": actual_minimum,
        "source_maximum": actual_maximum,
        "crs": crs_label,
        "width": raster_width,
        "height": raster_height,
        "palette": "green → light green → yellow → orange → red",
        "output_directory": output_dir.to_string_lossy()
    }))
}

#[tauri::command]
pub async fn render_raster_thematic_map<R: Runtime>(
    app_handle: AppHandle<R>,
    input_path: String,
    title: Option<String>,
    minimum: Option<f64>,
    maximum: Option<f64>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        render_raster_map_blocking(app_handle, input_path, title, minimum, maximum)
    }).await.map_err(|error| format!("Raster thematic map task failed: {error}"))?
}


#[cfg(test)]
mod raster_map_tests {
    use super::*;

    #[test]
    fn computes_extent_from_all_four_raster_corners() {
        let transform = [100.0, 10.0, 0.0, 200.0, 0.0, -10.0];
        assert_eq!(raster_extent(&transform, 20, 10), (100.0, 100.0, 300.0, 200.0));
    }

    #[test]
    fn estimates_geographic_pixel_width_at_raster_centre() {
        let transform = [90.0, 0.001, 0.0, 24.0, 0.0, -0.001];
        let metres = metres_per_pixel(&transform, 100, r#"GEOGCRS["WGS 84"]"#)
            .expect("geographic scale estimate");
        assert!(metres > 90.0 && metres < 110.0);
    }

    #[test]
    fn map_layout_embeds_real_preview_and_reports_source_dimensions() {
        let svg = raster_map_svg(RasterMapLayout {
            title: "NDVI <Study Area>",
            preview_base64: "AA==",
            raster_width: 800,
            raster_height: 400,
            source_width: 4000,
            source_height: 2000,
            minimum: -1.0,
            maximum: 1.0,
            crs_label: "EPSG:32646",
            extent: (300000.0, 2500000.0, 304000.0, 2502000.0),
            scale_metres_per_pixel: Some(10.0),
            north_up: true,
            scale_is_approximate: false,
            source_name: "ndvi.tif",
        });
        assert!(svg.contains("NDVI &lt;Study Area&gt;"));
        assert!(svg.contains("data:image/png;base64,AA=="));
        assert!(svg.contains("4000 × 2000 pixels"));
        assert!(svg.contains("Green → red colour ramp"));
        assert!(svg.contains("stop-color=\"#008000\""));
        assert!(svg.contains("ndvi.tif"));
    }

    #[test]
    fn projected_crs_with_embedded_base_geographic_crs_is_not_misclassified() {
        let projected = r#"PROJCRS["WGS 84 / UTM zone 46N",BASEGEOGCRS["WGS 84"]]"#;
        assert!(!is_geographic_crs(projected));
        assert!(is_geographic_crs(r#"GEOGCRS["WGS 84"]"#));
    }

    #[test]
    fn scale_length_uses_readable_round_distances() {
        assert_eq!(nice_scale_length(850.0), Some(500.0));
        assert_eq!(nice_scale_length(0.0), None);
    }
}
