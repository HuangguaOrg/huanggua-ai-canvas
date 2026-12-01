//! An authenticated RFC 1952 extra field indexes byte-aligned DEFLATE blocks in the full update.
//! A local block with the same signed plaintext digest can be re-encoded without fetching it.
use crate::app_update_multipart::{valid_hash, Manifest, MAX_ARCHIVE_BYTES};
use flate2::{read::GzDecoder, Compress, Compression, FlushCompress};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    future::Future,
    io::{self, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

const MAX_HEADER: usize = 12 + u16::MAX as usize;
const MAX_RAW_BLOCK: usize = 168 * 1024 * 1024;
const MAX_RAW_TOTAL: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Recipe {
    schema: u32,
    tar_sha256: String,
    segments: Vec<Segment>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Segment {
    bytes: usize,
    sha256: String,
    resource: Option<Resource>,
    offset: Option<u64>,
    entry: Option<String>,
    skip: Option<u64>,
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
enum Resource {
    #[serde(rename = "huanggua-studio.zip")]
    Studio,
    #[serde(rename = "director-desk.tar.gz")]
    Director,
}

impl Resource {
    fn name(self) -> &'static str {
        match self {
            Self::Studio => "huanggua-studio.zip",
            Self::Director => "director-desk.tar.gz",
        }
    }
}

impl Recipe {
    fn parse(header: &[u8], part_count: usize) -> Result<Option<Self>, String> {
        // H2 lets older clients download all signed parts. HG is the original reuse recipe.
        if !header.starts_with(&[0x1f, 0x8b, 8, 4])
            || !matches!(header.get(12..14), Some(b"H2" | b"HG"))
        {
            return Ok(None);
        }
        let length = |i: usize| {
            header
                .get(i..i + 2)
                .map(|v| u16::from_le_bytes([v[0], v[1]]) as usize)
        };
        if header.len() < 16
            || length(10) != header.len().checked_sub(12)
            || length(14) != header.len().checked_sub(16)
        {
            return Err("增量更新头长度无效".into());
        }
        let recipe: Self = serde_json::from_slice(&header[16..]).map_err(|_| "增量更新清单无效")?;
        if recipe.schema != 1
            || recipe.segments.is_empty()
            || recipe.segments.len() + 1 != part_count
            || !valid_hash(&recipe.tar_sha256)
            || recipe.segments.last().is_some_and(|s| s.resource.is_some())
        {
            return Err("增量分片与签名清单不一致".into());
        }
        for s in &recipe.segments {
            if !(1..=MAX_RAW_BLOCK).contains(&s.bytes)
                || !valid_hash(&s.sha256)
                || s.resource.is_some() != s.offset.is_some()
                || s.entry.is_some() != s.skip.is_some()
                || s.entry.is_some() && s.resource != Some(Resource::Studio)
            {
                return Err("增量更新资源范围无效".into());
            }
        }
        if recipe.raw_bytes() > MAX_RAW_TOTAL {
            return Err("增量更新解压大小超限".into());
        }
        Ok(Some(recipe))
    }

    fn raw_bytes(&self) -> u64 {
        self.segments.iter().map(|s| s.bytes as u64).sum()
    }

    fn verify(&self, archive: &[u8]) -> Result<(), String> {
        let mut digest = Sha256::new();
        let mut gzip = GzDecoder::new(archive).take(self.raw_bytes() + 1);
        let count = io::copy(&mut gzip, &mut digest).map_err(|_| "重建更新包解压或校验失败")?;
        if count != self.raw_bytes() || format!("{:x}", digest.finalize()) != self.tar_sha256 {
            return Err("重建更新包与签名版本不符，未安装更新".into());
        }
        Ok(())
    }
}

pub fn installed_resources(executable: &Path) -> Option<PathBuf> {
    let macos = executable.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    if macos.file_name()? != "MacOS"
        || contents.file_name()? != "Contents"
        || app.extension()? != "app"
    {
        return None;
    }
    let resources = contents.join("Resources");
    if resources.canonicalize().ok()? != app.canonicalize().ok()?.join("Contents/Resources") {
        return None;
    }
    Some(resources)
}

fn open_resource(root: &Path, resource: Resource) -> Option<File> {
    let path = root.join(resource.name());
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    (file.metadata().ok()?.len() <= MAX_RAW_TOTAL).then_some(file)
}

fn local_block(file: &mut File, offset: u64, segment: &Segment) -> Option<Vec<u8>> {
    let end = offset.checked_add(segment.bytes as u64)?;
    if end > file.metadata().ok()?.len() {
        return None;
    }
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = vec![0; segment.bytes];
    file.read_exact(&mut bytes).ok()?;
    if format!("{:x}", Sha256::digest(&bytes)) != segment.sha256 {
        return None;
    }
    compress_reusable_block(&bytes)
}

fn compress_reusable_block(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = Compress::new(Compression::fast(), false);
    let mut compressed = Vec::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let offset = encoder.total_in() as usize;
        let before = encoder.total_out();
        encoder
            .compress(&bytes[offset..], &mut buffer, FlushCompress::Sync)
            .ok()?;
        let written = (encoder.total_out() - before) as usize;
        compressed.extend_from_slice(&buffer[..written]);
        // A full output buffer can leave the byte-alignment marker pending.
        // Keep the same flush mode until there is space left; the next signed block follows it.
        let consumed = encoder.total_in() as usize;
        if consumed == bytes.len() && written < buffer.len() {
            return Some(compressed);
        }
        if written == 0 && consumed == offset {
            return None;
        }
    }
}

fn replacements(root: Option<&Path>, recipe: &Recipe) -> Vec<Option<Vec<u8>>> {
    let mut studio = root.and_then(|p| open_resource(p, Resource::Studio));
    let mut director = root.and_then(|p| open_resource(p, Resource::Director));
    let mut zip = root
        .and_then(|p| open_resource(p, Resource::Studio))
        .and_then(|f| zip::ZipArchive::new(BufReader::new(f)).ok());
    recipe
        .segments
        .iter()
        .map(|s| {
            // Even a missing ZIP index can reuse bytes still present at the target offset.
            let offset = s
                .entry
                .as_ref()
                .and_then(|name| {
                    zip.as_mut()?
                        .by_name(name)
                        .ok()?
                        .header_start()
                        .checked_add(s.skip?)
                })
                .or(s.offset)?;
            let file = match s.resource? {
                Resource::Studio => studio.as_mut()?,
                Resource::Director => director.as_mut()?,
            };
            local_block(file, offset, s)
        })
        .collect()
}

/// Every fetched part is first authenticated by the native updater. The signed v1 descriptor
/// independently binds its size and hash. Only the installed application is a reuse candidate.
pub async fn assemble<F, Fut>(
    manifest: &Manifest,
    resources: Option<PathBuf>,
    mut fetch: F,
    started: impl FnOnce(usize, usize),
) -> Result<Vec<u8>, String>
where
    F: FnMut(usize, bool) -> Fut,
    Fut: Future<Output = Result<Vec<u8>, String>>,
{
    let mut first = None;
    let mut recipe = None;
    let mut local: Vec<Option<Vec<u8>>> = Vec::new();
    if manifest.parts.len() > 1 && manifest.parts[0].bytes <= MAX_HEADER {
        let bytes = fetch(0, true).await?;
        manifest.parts[0].verify(&bytes)?;
        if let Some(plan) = Recipe::parse(&bytes, manifest.parts.len())? {
            let (plan, blocks) = tokio::task::spawn_blocking(move || {
                let blocks = replacements(resources.as_deref(), &plan);
                (plan, blocks)
            })
            .await
            .map_err(|_| "检查本地更新资源失败")?;
            let length: usize = manifest.parts[0].bytes
                + manifest.parts[1..]
                    .iter()
                    .zip(&blocks)
                    .map(|(p, b)| b.as_ref().map_or(p.bytes, Vec::len))
                    .sum::<usize>();
            if length <= MAX_ARCHIVE_BYTES && blocks.iter().any(Option::is_some) {
                recipe = Some(plan);
                local = blocks;
            }
        }
        first = Some(bytes);
    }

    let mut remaining = manifest.total_bytes;
    let mut length = manifest.total_bytes;
    for (part, block) in manifest.parts[1..].iter().zip(&local) {
        if let Some(data) = block {
            remaining -= part.bytes;
            length = length - part.bytes + data.len();
        }
    }
    started(remaining, first.as_ref().map_or(0, Vec::len));
    let mut archive = Vec::new();
    archive
        .try_reserve_exact(length)
        .map_err(|_| "更新包所需内存不足")?;
    for (index, part) in manifest.parts.iter().enumerate() {
        if index > 0 {
            if let Some(block) = local.get_mut(index - 1).and_then(Option::take) {
                archive.extend_from_slice(&block);
                continue;
            }
        }
        let bytes = match first.take() {
            Some(header) => header,
            None => fetch(index, false).await?,
        };
        if recipe.is_some() {
            part.verify(&bytes)?;
            archive.extend_from_slice(&bytes);
        } else {
            manifest.append_part(&mut archive, index, &bytes)?;
        }
    }
    if let Some(plan) = recipe {
        tokio::task::spawn_blocking(move || {
            plan.verify(&archive)?;
            Ok(archive)
        })
        .await
        .map_err(|_| "校验重建更新包失败")?
    } else {
        manifest.verify_archive(&archive)?;
        Ok(archive)
    }
}

#[cfg(test)]
mod tests;
