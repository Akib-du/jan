// Keep the managed Python interpreter and Scripts directory available to pip.
//! Python GIS execution bridge for the managed OSGeo4W Python environment.
use crate::core::{app::commands::get_jan_data_folder_path, filesystem::grants::ReadGrants};
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}, process::{Command, Stdio}, thread, time::{Duration, Instant}};
use tauri::{AppHandle, Manager, Runtime};
use uuid::Uuid;

fn python_runtime(root: &Path) -> Result<(PathBuf, PathBuf), String> {
    let apps = root.join("apps");
    let mut candidates = Vec::new();
    if let Ok(entries) = fs::read_dir(&apps) {
        for entry in entries.flatten() {
            let dir = entry.path();
            let name = dir.file_name().and_then(|v| v.to_str()).unwrap_or("");
            if name.to_ascii_lowercase().starts_with("python") {
                let exe = dir.join("python.exe");
                if exe.is_file() { candidates.push((exe, dir)); }
            }
        }
    }
    candidates.sort_by(|a,b| b.1.cmp(&a.1));
    candidates.into_iter().next().ok_or_else(|| "OSGeo4W Python is not installed. Call run_jan_python_gis with operation=install after asking the user for approval.".to_string())
}

fn validate_input<R: Runtime>(app: &AppHandle<R>, value: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(value.trim());
    if !path.is_absolute() { return Err(format!("Input paths must be absolute: {value}")); }
    let canonical = fs::canonicalize(&path).map_err(|e| format!("Could not access GIS input '{value}': {e}"))?;
    if !canonical.is_file() { return Err(format!("GIS input is not a file: {value}")); }
    let data_root = fs::canonicalize(get_jan_data_folder_path(app.clone())).unwrap_or_else(|_| get_jan_data_folder_path(app.clone()));
    let grants = app.try_state::<ReadGrants>().ok_or_else(|| "Jan file access permissions are not ready.".to_string())?;
    if !canonical.starts_with(&data_root) && !grants.allows(&canonical) && !grants.allows_typed_reference(&canonical) {
        return Err("Jan is not allowed to read this file. Attach/select it in Jan or reference it with @path, then retry.".into());
    }
    Ok(canonical)
}

fn safe_output_name(value: &str) -> Result<String, String> {
    let path = Path::new(value);
    let ext = path.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase();
    if value.is_empty() || value.len() > 160 || path.file_name().and_then(|v| v.to_str()) != Some(value)
        || value.contains("..") || !value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.'|'_'|'-'))
        || !matches!(ext.as_str(), "tif"|"tiff"|"gpkg"|"shp"|"shx"|"dbf"|"prj"|"geojson"|"json"|"csv"|"gpkg"|"vrt"|"img"|"nc"|"png"|"jpg"|"jpeg"|"pdf"|"svg"|"html"|"txt"|"xlsx"|"parquet"|"fgb"|"kml"|"las"|"laz") {
        return Err(format!("Unsafe or unsupported GIS output filename: {value}"));
    }
    Ok(value.to_string())
}

#[tauri::command]
pub fn gis_python_status<R: Runtime>(app_handle: AppHandle<R>) -> Value {
    let root = get_jan_data_folder_path(app_handle).join("gis-engine").join("osgeo4w");
    let (python, python_dir) = match python_runtime(&root) {
        Ok(runtime) => runtime,
        Err(error) => return json!({"available": false, "engine": "OSGeo4W Python", "message": error}),
    };
    let probe = r#"import os, sys
root = os.environ['OSGEO4W_ROOT']
handles = [os.add_dll_directory(os.path.join(root, 'bin'))]
for candidate in (os.path.join(sys.prefix, 'DLLs'), os.path.join(sys.prefix, 'Library', 'bin')):
    if os.path.isdir(candidate):
        handles.append(os.add_dll_directory(candidate))
import pip, geopandas, shapely, rasterio, pyproj, numpy, pandas, scipy, networkx
from osgeo import gdal, ogr
print('Python', sys.version.split()[0])
print('pip', pip.__version__)
print('GeoPandas', geopandas.__version__)
print('Shapely', shapely.__version__)
print('Rasterio', rasterio.__version__)
print('GDAL', gdal.VersionInfo())
print('PyProj', pyproj.__version__)
print('NumPy', numpy.__version__)
print('Pandas', pandas.__version__)
print('SciPy', scipy.__version__)
print('NetworkX', networkx.__version__)
"#;
    let windows = std::env::var("WINDIR").unwrap_or_else(|_| "C:\\Windows".into());
    let output = Command::new(&python)
        .arg("-c").arg(probe)
        .current_dir(&root)
        .env("OSGEO4W_ROOT", &root)
        .env("GDAL_DATA", root.join("share").join("gdal"))
        .env("PROJ_DATA", root.join("share").join("proj"))
        .env("PROJ_LIB", root.join("share").join("proj"))
        .env("PATH", format!("{};{};{};{};{}", python_dir.join("Scripts").display(), python_dir.display(), root.join("bin").display(), Path::new(&windows).join("System32").display(), windows))
        .output();
    match output {
        Ok(result) if result.status.success() => {
            let versions = String::from_utf8_lossy(&result.stdout).trim().to_string();
            json!({"available": true, "python": python.to_string_lossy(), "engine": "OSGeo4W Python", "libraries": ["geopandas","shapely","rasterio","osgeo.gdal","osgeo.ogr","pyproj","numpy","pandas","scipy","networkx"], "versions": versions, "outputDirectory": "generated-gis"})
        }
        Ok(result) => {
            let detail = String::from_utf8_lossy(&result.stderr).trim().to_string();
            json!({"available": false, "python": python.to_string_lossy(), "engine": "OSGeo4W Python", "message": "Python is installed but one or more required GIS libraries failed to import. Install or repair the Jan GIS engine.", "diagnostics": detail.chars().take(5000).collect::<String>()})
        }
        Err(error) => json!({"available": false, "python": python.to_string_lossy(), "engine": "OSGeo4W Python", "message": format!("Could not verify the Python GIS runtime: {error}")})
    }
}

#[tauri::command]
pub async fn run_gis_python<R: Runtime>(
    app_handle: AppHandle<R>, code: String, inputs: Vec<String>, outputs: Vec<String>
) -> Result<Value, String> {
    if code.trim().is_empty() || code.len() > 262_144 { return Err("Python code must contain 1–262144 bytes.".into()); }
    if inputs.len() > 20 || outputs.len() > 30 { return Err("Python GIS accepts at most 20 inputs and 30 outputs.".into()); }
    let root = get_jan_data_folder_path(app_handle.clone()).join("gis-engine").join("osgeo4w");
    let (python, python_dir) = python_runtime(&root)?;
    let mut resolved_inputs = Vec::new();
    for input in &inputs { resolved_inputs.push(validate_input(&app_handle, input)?.to_string_lossy().to_string()); }
    let mut output_names = Vec::new();
    for output in &outputs { output_names.push(safe_output_name(output)?); }
    let output_dir = get_jan_data_folder_path(app_handle).join("generated-gis").join(Uuid::new_v4().to_string());
    fs::create_dir_all(&output_dir).map_err(|e| format!("Could not create GIS output directory: {e}"))?;
    let input_json = serde_json::to_string(&resolved_inputs).map_err(|e| e.to_string())?;
    let output_json = serde_json::to_string(&output_names).map_err(|e| e.to_string())?;
    let output_dir_string = output_dir.to_string_lossy().to_string();
    let bootstrap = format!(
        "import json, os, sys\n_OSGEO4W_ROOT=os.environ.get('OSGEO4W_ROOT', '')\n_DLL_HANDLES=[]\nif _OSGEO4W_ROOT:\n    _DLL_HANDLES.append(os.add_dll_directory(os.path.join(_OSGEO4W_ROOT, 'bin')))\nfor _candidate in (os.path.join(sys.prefix, 'DLLs'), os.path.join(sys.prefix, 'Library', 'bin')):\n    if os.path.isdir(_candidate):\n        _DLL_HANDLES.append(os.add_dll_directory(_candidate))\nINPUTS=json.loads({input_json:?})\n_OUTPUT_NAMES=json.loads({output_json:?})\nOUTPUT_DIR={output_dir_string:?}\nos.makedirs(OUTPUT_DIR, exist_ok=True)\nOUTPUTS={{name: os.path.join(OUTPUT_DIR, name) for name in _OUTPUT_NAMES}}\nos.chdir(OUTPUT_DIR)\n"
    );
    let script_path = output_dir.join(".jan_python_gis_task.py");
    fs::write(&script_path, format!("{bootstrap}\n# User-authored task code follows.\n{code}\n"))
        .map_err(|e| format!("Could not write GIS Python task: {e}"))?;
    let stdout_path = output_dir.join(".stdout.log");
    let stderr_path = output_dir.join(".stderr.log");
    let stdout_file = fs::File::create(&stdout_path).map_err(|e| e.to_string())?;
    let stderr_file = fs::File::create(&stderr_path).map_err(|e| e.to_string())?;
    let mut command = Command::new(&python);
    command.arg(&script_path).current_dir(&output_dir)
        .env("OSGEO4W_ROOT", &root)
        .env("GDAL_DATA", root.join("share").join("gdal"))
        .env("PROJ_DATA", root.join("share").join("proj"))
        .env("PROJ_LIB", root.join("share").join("proj"))
        .env("PATH", format!("{};{};{};{};{}", python_dir.join("Scripts").display(), python_dir.display(), root.join("bin").display(), std::env::var("WINDIR").unwrap_or_else(|_| "C:\\Windows".into()) + "\\System32", std::env::var("WINDIR").unwrap_or_else(|_| "C:\\Windows".into())))
        .stdout(Stdio::from(stdout_file)).stderr(Stdio::from(stderr_file));
    let mut child = command.spawn().map_err(|e| format!("Could not start OSGeo4W Python: {e}"))?;
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| format!("Could not monitor Python GIS task: {e}"))? { break status; }
        if started.elapsed() > Duration::from_secs(600) {
            let _ = child.kill(); let _ = child.wait();
            return Err("Python GIS task exceeded the 10-minute execution limit and was stopped.".into());
        }
        thread::sleep(Duration::from_millis(150));
    };
    let read_log = |path: &Path, limit: usize| -> String {
        fs::read_to_string(path).unwrap_or_default().chars().take(limit).collect()
    };
    let stdout = read_log(&stdout_path, 12_000);
    let stderr = read_log(&stderr_path, 4_000);
    let _ = fs::remove_file(&script_path);
    let _ = fs::remove_file(&stdout_path);
    let _ = fs::remove_file(&stderr_path);
    if !status.success() { return Err(format!("Python GIS failed ({status}).\n{stdout}\n{stderr}")); }
    let output_files: Vec<String> = output_names.iter().map(|name| output_dir.join(name))
        .filter(|path| path.is_file()).map(|path| path.to_string_lossy().to_string()).collect();
    let missing: Vec<String> = output_names.iter().filter(|name| !output_dir.join(name).is_file()).cloned().collect();
    if !missing.is_empty() { return Err(format!("Python completed but declared outputs are missing: {}.\n{stdout}\n{stderr}", missing.join(", "))); }
    let version = Command::new(&python).arg("--version").output().ok()
        .map(|v| String::from_utf8_lossy(&v.stdout).trim().to_string()).unwrap_or_default();
    Ok(json!({"success": true, "python_version": version, "output_directory": output_dir.to_string_lossy(), "output_files": output_files, "stdout": stdout, "stderr": stderr}))
}
