use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use serde_json::json;
use url::Url;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(windows)]
mod windows;

#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(windows)]
pub use windows::*;

const NATIVE_HOST: &str = "org.qbutt.qcatch";
const CRX_ID: &str = include_str!("../../release/crx-id.txt");

pub fn extension_origins() -> [String; 2] {
    [crate::EXTENSION_ID, CRX_ID].map(|id| format!("chrome-extension://{}", id.trim()))
}

pub fn native_origins() -> [String; 2] {
    extension_origins().map(|origin| format!("{origin}/"))
}

fn native_manifest(executable: &Path) -> serde_json::Result<Vec<u8>> {
    serde_json::to_vec_pretty(&json!({
        "name": NATIVE_HOST,
        "description": "qcatch browser connection",
        "path": executable,
        "type": "stdio",
        "allowed_origins": native_origins(),
    }))
}

fn setup_page(executable: &Path, browser: &str) -> Result<(PathBuf, Url)> {
    let directory = executable
        .parent()
        .context("Application directory missing")?;
    let extension = directory.join("extension");
    let setup = directory.join("setup.html");
    ensure!(
        extension.join("manifest.json").is_file(),
        "Extension files are missing. Reinstall qcatch."
    );
    ensure!(
        setup.is_file(),
        "The setup page is missing. Reinstall qcatch."
    );
    // Chromium ignores privileged extensions-page URLs passed on the command line.
    let mut page =
        Url::from_file_path(setup).map_err(|_| anyhow::anyhow!("Invalid setup page path"))?;
    page.query_pairs_mut().append_pair("browser", browser);
    Ok((extension, page))
}
