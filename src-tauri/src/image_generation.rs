//! Jan's bundled offline image-generation engine.
//!
//! The application ships the stable-diffusion.cpp runtime as a private resource.
//! Vulkan failures are retried explicitly on the CPU backend with captured diagnostics.
//! Model weights are downloaded on demand into Jan's own data directory; no
//! Python, ComfyUI installation, browser UI, or separately installed runtime is
//! required by the user.

use futures_util::StreamExt;
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use sha2::{Digest, Sha256};

use crate::core::app::commands::get_jan_data_folder_path;

const SD15_FP16_ID: &str = "sd15-fp16";
const SD15_FP16_FILENAME: &str = "v1-5-pruned-emaonly-fp16.safetensors";
const SD15_FP16_URL: &str = "https://huggingface.co/Comfy-Org/stable-diffusion-1.5/resolve/main/v1-5-pruned-emaonly-fp16.safetensors";
const SD15_FP16_SHA256: &str = "e9476a13728cd75d8279f6ec8bad753a66a1957ca375a1464dc63b37db6e3916";
const FLUX_SCHNELL_ID: &str = "flux1-schnell-q2_k";
const FLUX_DEV_ID: &str = "flux1-dev-q2_k";
const FLUX_DEV_DIFFUSION: &str = "flux1-dev-Q2_K.gguf";
const FLUX_DIFFUSION: &str = "flux1-schnell-Q2_K.gguf";
const FLUX_VAE: &str = "ae.safetensors";
const FLUX_CLIP: &str = "clip_l.safetensors";
const FLUX_T5: &str = "t5xxl_fp8_e4m3fn.safetensors";
const FLUX_COMPONENTS: [(&str, &str); 4] = [
    (FLUX_DIFFUSION, "https://huggingface.co/city96/FLUX.1-schnell-gguf/resolve/main/flux1-schnell-Q2_K.gguf"),
    (FLUX_VAE, "https://huggingface.co/Comfy-Org/Lumina_Image_2.0_Repackaged/resolve/main/split_files/vae/ae.safetensors"),
    (FLUX_CLIP, "https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/clip_l.safetensors"),
    (FLUX_T5, "https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/t5xxl_fp8_e4m3fn.safetensors"),
];
const MAX_PROMPT_LENGTH: usize = 12_000;
const MAX_NEGATIVE_PROMPT_LENGTH: usize = 4_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageModelInfo {
    pub id: String,
    pub name: String,
    pub filename: String,
    pub size_bytes: u64,
    pub installed: bool,
    pub format: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageEngineStatus {
    pub available: bool,
    pub engine: &'static str,
    pub executable: String,
    pub models_directory: String,
    pub output_directory: String,
}

fn image_models_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    get_jan_data_folder_path(app.clone()).join("image-models")
}

fn generated_images_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    get_jan_data_folder_path(app.clone()).join("generated-images")
}

async fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = tokio::fs::File::open(path).await
        .map_err(|e| format!("Could not open model for SHA256 verification: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 8 * 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).await
            .map_err(|e| format!("Could not read model during SHA256 verification: {e}"))?;
        if read == 0 { break; }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn image_engine_executable<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("JAN_IMAGE_ENGINE_BIN") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "JAN_IMAGE_ENGINE_BIN points to {}, which is not a file",
            path.display()
        ));
    }

    let file_name = if cfg!(windows) {
        "sd-cli.exe"
    } else {
        "sd-cli"
    };

    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Could not locate Jan's resources: {e}"))?;
    let bundled = resource_dir
        .join("resources")
        .join("image-engine")
        .join("bin")
        .join(file_name);
    if bundled.is_file() {
        return Ok(bundled);
    }

    // Developer builds can place the engine beside the source tree without
    // changing the installed application's resource layout.
    let source_tree = std::env::current_dir()
        .unwrap_or_default()
        .join("src-tauri")
        .join("resources")
        .join("image-engine")
        .join("bin")
        .join(file_name);
    if source_tree.is_file() {
        return Ok(source_tree);
    }

    Err(format!(
        "Jan's bundled image-generation engine is missing. Expected {}. Reinstall Jan or use a build that includes the image engine.",
        bundled.display()
    ))
}

fn allowed_model_extension(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase())
            .as_deref(),
        Some("safetensors" | "gguf" | "ckpt" | "pt" | "pth")
    )
}

fn safe_model_filename(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 240
        && Path::new(value).file_name().and_then(|name| name.to_str()) == Some(value)
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | ' '))
        && allowed_model_extension(Path::new(value))
}

fn catalog_model<R: Runtime>(app: &AppHandle<R>) -> Result<ImageModelInfo, String> {
    let path = image_models_dir(app).join(SD15_FP16_FILENAME);
    let metadata = fs::metadata(&path).ok();
    Ok(ImageModelInfo {
        id: SD15_FP16_ID.into(),
        name: "Stable Diffusion 1.5 (FP16)".into(),
        filename: SD15_FP16_FILENAME.into(),
        size_bytes: metadata.as_ref().map(|m| m.len()).unwrap_or(0),
        installed: metadata.map(|m| m.is_file()).unwrap_or(false),
        format: "SafeTensors".into(),
    })
}

#[tauri::command]
pub fn image_engine_status<R: Runtime>(app_handle: AppHandle<R>) -> ImageEngineStatus {
    let executable = image_engine_executable(&app_handle).unwrap_or_default();
    let models = image_models_dir(&app_handle);
    let output = generated_images_dir(&app_handle);
    ImageEngineStatus {
        available: executable.is_file(),
        engine: "stable-diffusion.cpp",
        executable: executable.to_string_lossy().into_owned(),
        models_directory: models.to_string_lossy().into_owned(),
        output_directory: output.to_string_lossy().into_owned(),
    }
}

#[tauri::command]
pub fn list_image_models<R: Runtime>(
    app_handle: AppHandle<R>,
) -> Result<Vec<ImageModelInfo>, String> {
    let directory = image_models_dir(&app_handle);
    fs::create_dir_all(&directory)
        .map_err(|e| format!("Could not create the image-model directory: {e}"))?;

    // Only list models with a known download recipe and a tested file layout.
    // The Hub deliberately does not advertise arbitrary SafeTensors files as
    // compatible: architecture and companion-file requirements matter.
    let mut models = Vec::new();
    let sd15_path = directory.join(SD15_FP16_FILENAME);
    let sd15_metadata = fs::metadata(&sd15_path).ok();
    models.push(ImageModelInfo {
        id: SD15_FP16_ID.into(),
        name: "Stable Diffusion 1.5 (FP16)".into(),
        filename: SD15_FP16_FILENAME.into(),
        size_bytes: sd15_metadata.as_ref().map(|m| m.len()).unwrap_or(0),
        installed: sd15_metadata.map(|m| m.is_file()).unwrap_or(false),
        format: "SafeTensors".into(),
    });

    let flux_shared_present = [FLUX_VAE, FLUX_CLIP, FLUX_T5]
        .iter()
        .all(|name| directory.join(name).is_file());
    for (id, name, filename, format) in [
        (FLUX_SCHNELL_ID, "FLUX.1-schnell Q2_K", FLUX_DIFFUSION, "GGUF + SafeTensors encoders"),
        (FLUX_DEV_ID, "FLUX.1-dev Q2_K", FLUX_DEV_DIFFUSION, "GGUF + SafeTensors encoders"),
    ] {
        let model_path = directory.join(filename);
        let metadata = fs::metadata(&model_path).ok();
        let installed = metadata.as_ref().map(|m| m.is_file()).unwrap_or(false)
            && flux_shared_present;
        let size_bytes = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
        models.push(ImageModelInfo {
            id: id.into(),
            name: name.into(),
            filename: filename.into(),
            size_bytes,
            installed,
            format: format.into(),
        });
    }

    // Show locally imported models too, but keep them separate from the
    // curated downloadable catalogue above.
    for entry in fs::read_dir(&directory)
        .map_err(|e| format!("Could not read image-model directory: {e}"))?
    {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if !path.is_file() || !allowed_model_extension(&path) {
            continue;
        }
        let filename = match path.file_name().and_then(|name| name.to_str()) {
            Some(name) => name.to_owned(),
            None => continue,
        };
        if matches!(filename.as_str(), SD15_FP16_FILENAME | FLUX_VAE | FLUX_CLIP | FLUX_T5 | FLUX_DIFFUSION | FLUX_DEV_DIFFUSION) {
            continue;
        }
        let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        models.push(ImageModelInfo {
            id: filename.clone(),
            name: filename.clone(),
            filename,
            size_bytes,
            installed: true,
            format: path.extension().and_then(|value| value.to_str())
                .unwrap_or("unknown").to_ascii_uppercase(),
        });
    }

    models.sort_by_key(|model| model.name.to_lowercase());
    Ok(models)
}

async fn download_model_component<R: Runtime>(
    app: &AppHandle<R>,
    client: &reqwest::Client,
    directory: &Path,
    filename: &str,
    url: &str,
    model_id: &str,
) -> Result<(), String> {
    let destination = directory.join(filename);
    if let Ok(metadata) = tokio::fs::metadata(&destination).await {
        if metadata.is_file() && metadata.len() > 1_000_000 {
            return Ok(());
        }
    }
    let partial = directory.join(format!("{filename}.part"));
    let _ = tokio::fs::remove_file(&partial).await;
    let response = client.get(url).send().await
        .map_err(|e| format!("Could not download {filename}: {e}"))?
        .error_for_status().map_err(|e| format!("Model host rejected {filename}: {e}"))?;
    let host = response.url().host_str().unwrap_or_default();
    if response.url().scheme() != "https" ||
        !(host == "huggingface.co" || host.ends_with(".huggingface.co") ||
          host == "hf.co" || host.ends_with(".hf.co") ||
          host == "xethub.hf.co" || host.ends_with(".xethub.hf.co")) {
        return Err(format!("Model download redirected to untrusted host: {host}"));
    }
    let total = response.content_length().unwrap_or(0);
    let mut stream = response.bytes_stream();
    let mut file = tokio::fs::File::create(&partial).await
        .map_err(|e| format!("Could not create {filename}: {e}"))?;
    let mut downloaded = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Download interrupted for {filename}: {e}"))?;
        file.write_all(&chunk).await.map_err(|e| format!("Could not write {filename}: {e}"))?;
        downloaded += chunk.len() as u64;
        let _ = app.emit("image-model-download-progress", serde_json::json!({
            "modelId": model_id, "filename": filename, "downloadedBytes": downloaded,
            "totalBytes": total,
            "percentage": if total > 0 { (downloaded as f64 / total as f64 * 100.0).min(100.0) } else { 0.0 }
        }));
    }
    file.flush().await.map_err(|e| format!("Could not flush {filename}: {e}"))?;
    drop(file);
    let actual = tokio::fs::metadata(&partial).await
        .map_err(|e| format!("Could not verify {filename}: {e}"))?.len();
    if actual < 1_000_000 || (total > 0 && actual != total) {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(format!("Downloaded component {filename} is incomplete ({actual} bytes)."));
    }
    tokio::fs::rename(&partial, &destination).await
        .map_err(|e| format!("Could not install {filename}: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn download_image_model<R: Runtime>(
    app_handle: AppHandle<R>,
    model_id: String,
) -> Result<ImageModelInfo, String> {
    if model_id == FLUX_SCHNELL_ID || model_id == FLUX_DEV_ID {
        let directory = image_models_dir(&app_handle);
        tokio::fs::create_dir_all(&directory).await
            .map_err(|e| format!("Could not create image-model directory: {e}"))?;
        let client = reqwest::Client::builder()
            .user_agent(concat!("Jan-Desktop/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::limited(10))
            .build().map_err(|e| format!("Could not initialize model downloader: {e}"))?;
        let (diffusion_filename, diffusion_url, model_name) = if model_id == FLUX_DEV_ID {
            (FLUX_DEV_DIFFUSION, "https://huggingface.co/city96/FLUX.1-dev-gguf/resolve/main/flux1-dev-Q2_K.gguf", "FLUX.1-dev Q2_K")
        } else {
            (FLUX_DIFFUSION, "https://huggingface.co/city96/FLUX.1-schnell-gguf/resolve/main/flux1-schnell-Q2_K.gguf", "FLUX.1-schnell Q2_K")
        };
        download_model_component(&app_handle, &client, &directory, diffusion_filename, diffusion_url, &model_id).await?;
        for (filename, url) in FLUX_COMPONENTS.iter().skip(1) {
            download_model_component(&app_handle, &client, &directory, filename, url, &model_id).await?;
        }
        let path = directory.join(diffusion_filename);
        let size = tokio::fs::metadata(&path).await.map(|m| m.len()).unwrap_or(0);
        return Ok(ImageModelInfo {
            id: model_id.clone(),
            name: model_name.into(),
            filename: diffusion_filename.into(),
            size_bytes: size,
            installed: true,
            format: "GGUF + FP8 encoders".into(),
        });
    }
    if model_id != SD15_FP16_ID {
        return Err(format!(
            "Unknown image model '{model_id}'. Available model IDs: '{SD15_FP16_ID}', '{FLUX_SCHNELL_ID}', '{FLUX_DEV_ID}'."
        ));
    }

    let directory = image_models_dir(&app_handle);
    tokio::fs::create_dir_all(&directory)
        .await
        .map_err(|e| format!("Could not create image-model directory: {e}"))?;
    let destination = directory.join(SD15_FP16_FILENAME);
    if let Ok(metadata) = tokio::fs::metadata(&destination).await {
        if metadata.is_file() && metadata.len() > 100_000_000 {
            let actual_hash = sha256_file(&destination).await?;
            if actual_hash.eq_ignore_ascii_case(SD15_FP16_SHA256) {
                return catalog_model(&app_handle);
            }
        }
        // Remove truncated or checksum-mismatched files before the atomic
        // rename; Windows does not replace an existing destination file.
        tokio::fs::remove_file(&destination).await
            .map_err(|e| format!("Could not remove the invalid existing SD 1.5 model: {e}"))?;
    }

    let partial = directory.join(format!("{SD15_FP16_FILENAME}.part"));
    let _ = tokio::fs::remove_file(&partial).await;

    let client = reqwest::Client::builder()
        .user_agent(concat!("Jan-Desktop/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|e| format!("Could not initialize the model downloader: {e}"))?;
    let response = client
        .get(SD15_FP16_URL)
        .send()
        .await
        .map_err(|e| format!("Could not download the image model: {e}"))?
        .error_for_status()
        .map_err(|e| format!("The model host rejected the download: {e}"))?;

    let final_url = response.url();
    let final_host = final_url.host_str().unwrap_or_default();
    let trusted_host = final_url.scheme() == "https"
        && (final_host == "huggingface.co"
            || final_host.ends_with(".huggingface.co")
            || final_host == "hf.co"
            || final_host == "xethub.hf.co"
            || final_host.ends_with(".xethub.hf.co")
            || final_host.ends_with(".hf.co"));
    if !trusted_host {
        return Err(format!(
            "The image model download redirected to an untrusted host: {final_host}"
        ));
    }

    let total_bytes = response.content_length().unwrap_or(0);
    let mut stream = response.bytes_stream();
    let mut file = tokio::fs::File::create(&partial)
        .await
        .map_err(|e| format!("Could not create the model file: {e}"))?;
    let mut downloaded_bytes: u64 = 0;

    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(bytes) => bytes,
            Err(error) => {
                let _ = tokio::fs::remove_file(&partial).await;
                return Err(format!("Image model download interrupted: {error}"));
            }
        };
        if let Err(error) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(format!("Could not write the downloaded model: {error}"));
        }
        downloaded_bytes += chunk.len() as u64;
        let _ = app_handle.emit(
            "image-model-download-progress",
            serde_json::json!({
                "modelId": SD15_FP16_ID,
                "downloadedBytes": downloaded_bytes,
                "totalBytes": total_bytes,
                "percentage": if total_bytes > 0 {
                    (downloaded_bytes as f64 / total_bytes as f64 * 100.0).min(100.0)
                } else {
                    0.0
                }
            }),
        );
    }

    file.flush()
        .await
        .map_err(|e| format!("Could not finish writing the model: {e}"))?;
    drop(file);

    let actual_bytes = tokio::fs::metadata(&partial)
        .await
        .map_err(|e| format!("Could not verify the downloaded model: {e}"))?
        .len();
    if actual_bytes < 100_000_000 || (total_bytes > 0 && actual_bytes != total_bytes) {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(format!(
            "The downloaded model is incomplete ({actual_bytes} bytes). Please retry the download."
        ));
    }

    let actual_hash = sha256_file(&partial).await?;
    if !actual_hash.eq_ignore_ascii_case(SD15_FP16_SHA256) {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(format!("Stable Diffusion 1.5 checkpoint SHA256 mismatch. Expected {SD15_FP16_SHA256}, received {actual_hash}. The file was rejected; retry the download."));
    }

    tokio::fs::rename(&partial, &destination)
        .await
        .map_err(|e| format!("Could not install the verified model: {e}"))?;

    let _ = app_handle.emit(
        "image-model-download-progress",
        serde_json::json!({
            "modelId": SD15_FP16_ID,
            "downloadedBytes": actual_bytes,
            "totalBytes": actual_bytes,
            "percentage": 100.0
        }),
    );
    catalog_model(&app_handle)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn generate_image<R: Runtime>(
    app_handle: AppHandle<R>,
    prompt: String,
    negative_prompt: Option<String>,
    model_file: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    steps: Option<u32>,
    cfg_scale: Option<f32>,
    seed: Option<i64>,
) -> Result<String, String> {
    let prompt = prompt.trim().to_owned();
    if prompt.is_empty() || prompt.len() > MAX_PROMPT_LENGTH {
        return Err(format!(
            "The image prompt must contain between 1 and {MAX_PROMPT_LENGTH} characters."
        ));
    }
    let negative_prompt = negative_prompt.unwrap_or_default();
    if negative_prompt.len() > MAX_NEGATIVE_PROMPT_LENGTH {
        return Err(format!(
            "The negative prompt must be no longer than {MAX_NEGATIVE_PROMPT_LENGTH} characters."
        ));
    }

    let executable = image_engine_executable(&app_handle)?;
    let models_directory = image_models_dir(&app_handle);
    fs::create_dir_all(&models_directory)
        .map_err(|e| format!("Could not create image-model directory: {e}"))?;
    let selected_filename = match model_file {
        Some(value) if !value.trim().is_empty() => value.trim().to_owned(),
        _ => {
            let preferred_sd15 = models_directory.join(SD15_FP16_FILENAME);
            if preferred_sd15.is_file() {
                SD15_FP16_FILENAME.to_owned()
            } else {
            let mut installed = fs::read_dir(&models_directory)
                .map_err(|e| format!("Could not read image-model directory: {e}"))?
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.is_file() && allowed_model_extension(path))
                .filter_map(|path| path.file_name().and_then(|name| name.to_str()).map(str::to_owned))
                .filter(|name| !matches!(name.as_str(), FLUX_VAE | FLUX_CLIP | FLUX_T5 | FLUX_DIFFUSION | FLUX_DEV_DIFFUSION))
                .collect::<Vec<_>>();
            installed.sort();
            installed.into_iter().next().ok_or_else(|| {
                "No image-generation model is installed. Ask Jan to download the recommended Stable Diffusion 1.5 model first.".to_string()
            })?
            }
        }
    };

    if !safe_model_filename(&selected_filename) {
        return Err("The selected model filename is invalid.".into());
    }
    let model_path = models_directory.join(&selected_filename);
    if !model_path.is_file() {
        return Err(format!(
            "Image model '{selected_filename}' was not found. Download it from Jan's image-model manager first."
        ));
    }

    let output_directory = generated_images_dir(&app_handle);
    fs::create_dir_all(&output_directory)
        .map_err(|e| format!("Could not create generated-images directory: {e}"))?;
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let output_path = output_directory.join(format!(
        "jan-image-{timestamp}-{}.png",
        uuid::Uuid::new_v4().simple()
    ));

    let width = width.unwrap_or(512).clamp(256, 1024) / 8 * 8;
    let height = height.unwrap_or(512).clamp(256, 1024) / 8 * 8;
    let steps = steps.unwrap_or(24).clamp(1, 60);
    let cfg_scale = cfg_scale.unwrap_or(7.0).clamp(1.0, 20.0);
    let seed = seed.unwrap_or(-1).to_string();
    let app_for_generation = app_handle.clone();
    let generated_path = output_path.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        // Prefer an available Vulkan GPU (including AMD Radeon) for the diffusion
        // network. If no Vulkan device is enumerated, leave backend selection to
        // the engine so CPU-only systems can still generate images.
        let mut device_probe = Command::new(&executable);
        device_probe
            .current_dir(executable.parent().unwrap_or_else(|| Path::new(".")))
            .arg("--list-devices");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            device_probe.creation_flags(0x0800_0000);
        }
        let vulkan_device = device_probe.output().ok().and_then(|devices| {
            if !devices.status.success() {
                return None;
            }
            let listing = format!(
                "{}\n{}",
                String::from_utf8_lossy(&devices.stdout),
                String::from_utf8_lossy(&devices.stderr)
            );
            listing.lines().find_map(|line| {
                let name = line.split('\t').next()?.trim();
                name.to_ascii_lowercase()
                    .starts_with("vulkan")
                    .then(|| name.to_owned())
            })
        });

        let use_vulkan = vulkan_device.is_some();
        let mut command = Command::new(&executable);
        command.arg("--log-level").arg("debug");
        let is_flux = selected_filename.to_ascii_lowercase().contains("flux1-");
        if is_flux {
            let vae = models_directory.join(FLUX_VAE);
            let clip = models_directory.join(FLUX_CLIP);
            let t5 = models_directory.join(FLUX_T5);
            for component in [&vae, &clip, &t5] {
                if !component.is_file() {
                    return Err(format!("FLUX model component is missing: {}. Install FLUX.1-schnell from Jan's model manager.", component.display()));
                }
            }
            command
                .current_dir(executable.parent().unwrap_or_else(|| Path::new(".")))
                .arg("--diffusion-model").arg(&model_path)
                .arg("--vae").arg(&vae)
                .arg("--clip_l").arg(&clip)
                .arg("--t5xxl").arg(&t5)
                .arg("--clip-on-cpu")
                .arg("--sampling-method").arg("euler")
                .arg("--cfg-scale").arg("1.0")
                .arg("--steps").arg(steps.min(4).to_string())
                .arg("-p").arg(&prompt)
                .arg("-W").arg(width.to_string())
                .arg("-H").arg(height.to_string())
                .arg("--rng").arg("cpu")
                .arg("-s").arg(seed)
                .arg("-o").arg(&generated_path);
        } else {
            command
                .current_dir(executable.parent().unwrap_or_else(|| Path::new(".")))
                .arg("-m")
                .arg(&model_path)
                .arg("-p")
            .arg(&prompt)
            .arg("-n")
            .arg(&negative_prompt)
            .arg("-W")
            .arg(width.to_string())
            .arg("-H")
            .arg(height.to_string())
            .arg("--steps")
            .arg(steps.to_string())
            .arg("--cfg-scale")
            .arg(cfg_scale.to_string())
            .arg("--rng")
            .arg("cpu")
            .arg("-s")
            .arg(seed)
            .arg("-o")
            .arg(&generated_path);
        }

        if let Some(device) = vulkan_device {
            // stable-diffusion.cpp backend identifiers are lowercase (e.g. vulkan0).
            command.arg("--backend").arg(format!("diffusion={}", device.to_ascii_lowercase()));
        }

        // Preserve the exact arguments before spawning; Windows fast-fail exits
        // often have no stderr, so an explicit CPU retry is the only reliable
        // way to distinguish a Vulkan-only failure from a shared engine crash.
        let mut fallback_args = Vec::new();
        let mut skip_backend_value = false;
        for arg in command.get_args() {
            if skip_backend_value {
                skip_backend_value = false;
                continue;
            }
            if arg == "--backend" {
                skip_backend_value = true;
                continue;
            }
            fallback_args.push(arg.to_os_string());
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }

        let mut output = command
            .output()
            .map_err(|e| format!("Could not start Jan's image engine '{}': {e}", executable.display()))?;

        let mut attempted_cpu_fallback = false;
        if !output.status.success() && use_vulkan {
            attempted_cpu_fallback = true;
            let first_status = output.status.to_string();
            let first_stdout = String::from_utf8_lossy(&output.stdout).into_owned();
            let first_stderr = String::from_utf8_lossy(&output.stderr).into_owned();

            let mut fallback = Command::new(&executable);
            fallback
                .current_dir(executable.parent().unwrap_or_else(|| Path::new(".")))
                .args(&fallback_args)
                .arg("--backend").arg("cpu")
                .arg("--log-level").arg("debug");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                fallback.creation_flags(0x0800_0000);
            }
            output = fallback.output().map_err(|e| format!(
                "Vulkan image generation failed ({first_status}) and CPU fallback could not start: {e}\nVulkan stdout:\n{first_stdout}\nVulkan stderr:\n{first_stderr}"
            ))?;
            if !output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(format!(
                    "Image generation failed on both Vulkan and CPU.\nEngine: {}\nModel: {}\nVulkan exit: {}\nVulkan stdout:\n{}\nVulkan stderr:\n{}\nCPU exit: {}\nCPU stdout:\n{}\nCPU stderr:\n{}",
                    executable.display(), model_path.display(), first_status,
                    first_stdout.trim(), first_stderr.trim(), output.status,
                    stdout.trim(), stderr.trim()
                ));
            }
        }

        if !output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            let combined = format!("{}\n{}", stdout.trim(), stderr.trim());
            let detail = combined.trim();
            let detail = detail.chars().rev().take(8_000).collect::<String>().chars().rev().collect::<String>();
            return Err(if detail.is_empty() {
                format!("Image generation failed (exit status {}). Engine: {}. Model: {}. CPU fallback attempted: {}. Check the bundled stable-diffusion.cpp checkpoint compatibility and Windows crash diagnostics.", output.status, executable.display(), model_path.display(), attempted_cpu_fallback)
            } else {
                format!("Image generation failed (exit status {}).\nEngine: {}\nModel: {}\nCPU fallback attempted: {}\nEngine output:\n{}", output.status, executable.display(), model_path.display(), attempted_cpu_fallback, detail)
            });
        }
        if !generated_path.is_file() {
            return Err("The image engine finished without creating an output image.".into());
        }
        Ok::<PathBuf, String>(generated_path)
    })
    .await
    .map_err(|e| format!("Image generation task failed: {e}"))??;

    app_for_generation
        .asset_protocol_scope()
        .allow_file(&result)
        .map_err(|e| format!("Could not expose the generated image to Jan: {e}"))?;
    Ok(result.to_string_lossy().into_owned())
}
