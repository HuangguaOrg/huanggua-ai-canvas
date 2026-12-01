use super::*;
use crate::app_update_multipart::descriptor_url;
use flate2::write::GzEncoder;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    fs,
    io::Write,
    sync::atomic::{AtomicUsize, Ordering},
};

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn index(parts: &[Vec<u8>]) -> Manifest {
    let url = descriptor_url("1.2.3", "darwin-aarch64").unwrap();
    let descriptor = json!({"schemaVersion":1,"target":"darwin-aarch64","version":"1.2.3",
        "totalBytes":parts.iter().map(Vec::len).sum::<usize>(),"sha256":hash(&parts.concat()),
        "parts":parts.iter().enumerate().map(|(i,v)|json!({
            "url":url.as_str().replace(".update.json",&format!(".part{:03}",i+1)),
            "signature":"fixture","bytes":v.len(),"sha256":hash(v)
        })).collect::<Vec<_>>()
    });
    Manifest::parse(
        &serde_json::to_vec(&descriptor).unwrap(),
        "1.2.3",
        "darwin-aarch64",
    )
    .unwrap()
}

fn fixture(change: impl FnOnce(&mut Value)) -> (Vec<Vec<u8>>, Vec<u8>) {
    let local = b"the installed director resource".repeat(950);
    let tail = b"tar footer";
    let mut target = local.clone();
    target.extend(tail);
    // Flush an ordinary gzip writer at a block boundary. Its last block does not reference
    // earlier data (the suffix below uses distinct bytes). Use stored blocks to guarantee it.
    let mut gzip = GzEncoder::new(Vec::new(), Compression::none());
    gzip.write_all(&local).unwrap();
    gzip.flush().unwrap();
    let split = gzip.get_ref().len();
    gzip.write_all(tail).unwrap();
    let gzip = gzip.finish().unwrap();
    let mut plan = json!({"schema":1,"tarSha256":hash(&target),"segments":[
        {"bytes":local.len(),"sha256":hash(&local),"resource":"director-desk.tar.gz","offset":0},
        {"bytes":tail.len(),"sha256":hash(tail)}]});
    change(&mut plan);
    let json = serde_json::to_vec(&plan).unwrap();
    let mut header = gzip[..10].to_vec();
    header[3] = 4;
    header.extend(((json.len() + 4) as u16).to_le_bytes());
    header.extend(b"H2");
    header.extend((json.len() as u16).to_le_bytes());
    header.extend(json);
    (
        vec![header, gzip[10..split].to_vec(), gzip[split..].to_vec()],
        local,
    )
}

#[test]
fn large_reused_block_leaves_a_complete_boundary_for_the_next_part() {
    // Incompressible data fills the output buffer repeatedly, as installed ZIP resources do.
    let mut state = 0x1234_5678u32;
    let mut plaintext = Vec::with_capacity(1024 * 1024);
    for _ in 0..1024 * 1024 {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        plaintext.push(state as u8);
    }
    let mut stream = compress_reusable_block(&plaintext).unwrap();
    // Independent final stored block with a one-byte payload.
    stream.extend_from_slice(&[0x01, 1, 0, 0xfe, 0xff, b'!']);
    plaintext.push(b'!');
    let mut decoded = Vec::new();
    flate2::read::DeflateDecoder::new(stream.as_slice())
        .read_to_end(&mut decoded)
        .unwrap();
    assert_eq!(hash(&decoded), hash(&plaintext));
}

#[test]
fn recognizes_both_recipe_fields_and_leaves_unknown_fields_to_full_download() {
    let (mut parts, _) = fixture(|_| {});
    for field in [b"H2", b"HG", b"XX"] {
        parts[0][12..14].copy_from_slice(field);
        let parsed = Recipe::parse(&parts[0], parts.len()).unwrap();
        assert_eq!(parsed.is_some(), field != b"XX");
    }
}

struct Folder(PathBuf);
impl Folder {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let parent = std::env::temp_dir();
        loop {
            let path = parent.join(format!(
                "hg-update-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match fs::create_dir(&path) {
                Ok(()) => return Self(path),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("{e}"),
            }
        }
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn fetches_only_missing_signed_parts_and_rebuilds_identical_contents() {
    let (parts, local) = fixture(|_| {});
    let root = Folder::new();
    let manifest = index(&parts);
    for content in [Some(local.as_slice()), Some(b"damaged".as_slice()), None] {
        let path = root.0.join(Resource::Director.name());
        if let Some(bytes) = content {
            fs::write(&path, bytes).unwrap();
        } else {
            fs::remove_file(path).unwrap();
        }
        let requests = RefCell::new(Vec::new());
        let total = RefCell::new(0);
        let got = assemble(
            &manifest,
            Some(root.0.clone()),
            |i, silent| {
                requests.borrow_mut().push((i, silent));
                std::future::ready(Ok(parts[i].clone()))
            },
            |n, initial| {
                assert_eq!(initial, parts[0].len());
                *total.borrow_mut() = n;
            },
        )
        .await
        .unwrap();
        let expected = if content == Some(local.as_slice()) {
            vec![(0, true), (2, false)]
        } else {
            vec![(0, true), (1, false), (2, false)]
        };
        assert_eq!(requests.into_inner(), expected);
        assert_eq!(
            total.into_inner(),
            expected.iter().map(|(i, _)| parts[*i].len()).sum::<usize>()
        );
        let mut plaintext = Vec::new();
        GzDecoder::new(&got[..])
            .read_to_end(&mut plaintext)
            .unwrap();
        assert_eq!(plaintext, [local.as_slice(), b"tar footer"].concat());
    }
}

#[tokio::test]
async fn refuses_bad_remote_part_or_wrong_reconstructed_digest() {
    let root = Folder::new();
    for corrupt_part in [false, true] {
        let (parts, local) = fixture(|p| {
            if !corrupt_part {
                p["tarSha256"] = hash(b"wrong").into();
            }
        });
        fs::write(root.0.join(Resource::Director.name()), local).unwrap();
        let result = assemble(
            &index(&parts),
            Some(root.0.clone()),
            |i, _| {
                let mut data = parts[i].clone();
                if corrupt_part && i == 2 {
                    data[0] ^= 1;
                }
                std::future::ready(Ok(data))
            },
            |_, _| {},
        )
        .await;
        assert!(result.is_err());
    }
}

#[tokio::test]
async fn reads_ordinary_v1_parts_once_with_no_recipe() {
    let parts = vec![b"ordinary".to_vec(), b" update".to_vec()];
    let requests = RefCell::new(vec![]);
    let output = assemble(
        &index(&parts),
        None,
        |i, _| {
            requests.borrow_mut().push(i);
            std::future::ready(Ok(parts[i].clone()))
        },
        |n, _| assert_eq!(n, 15),
    )
    .await
    .unwrap();
    assert_eq!(output, parts.concat());
    assert_eq!(requests.into_inner(), [0, 1]);
}

#[test]
fn validates_header_lengths_and_only_permits_known_resources() {
    let (parts, _) = fixture(|p| p["segments"][0]["resource"] = "../../secret".into());
    assert!(Recipe::parse(&parts[0], parts.len()).is_err());
    let mut cut = parts[0][..14].to_vec();
    cut[10..12].copy_from_slice(&2u16.to_le_bytes());
    assert!(Recipe::parse(&cut, 3).is_err());
    let (parts, _) = fixture(|p| p["segments"][0]["bytes"] = (MAX_RAW_BLOCK + 1).into());
    assert!(Recipe::parse(&parts[0], 3).is_err());
    assert!(installed_resources(Path::new("/tmp/debug/HuangGuaAI")).is_none());
}

#[test]
fn finds_relocated_zip_member_and_skips_only_the_damaged_block() {
    use std::io::Cursor;
    use zip::{write::SimpleFileOptions, CompressionMethod, DateTime, ZipArchive, ZipWriter};

    fn zip(prelude: &[u8]) -> (Vec<u8>, u64, usize) {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .last_modified_time(DateTime::default());
        writer.start_file("manifest.json", options).unwrap();
        writer.write_all(prelude).unwrap();
        writer.start_file("python/runtime", options).unwrap();
        writer.write_all(b"stable runtime").unwrap();
        let bytes = writer.finish().unwrap().into_inner();
        let (offset, size) = {
            let mut archive = ZipArchive::new(Cursor::new(&bytes)).unwrap();
            let entry = archive.by_name("python/runtime").unwrap();
            (
                entry.header_start(),
                (entry.data_start() - entry.header_start() + entry.size()) as usize,
            )
        };
        (bytes, offset, size)
    }

    let root = Folder::new();
    let (mut old, old_offset, _) = zip(b"short");
    let (new, offset, size) = zip(b"the new manifest has grown");
    assert_ne!(old_offset, offset);
    let span = Segment {
        resource: Some(Resource::Studio),
        offset: Some(offset),
        entry: Some("python/runtime".into()),
        skip: Some(0),
        bytes: size,
        sha256: hash(&new[offset as usize..offset as usize + size]),
    };
    let plan = Recipe {
        schema: 1,
        tar_sha256: String::new(),
        segments: vec![span],
    };
    let path = root.0.join(Resource::Studio.name());
    fs::write(&path, &old).unwrap();
    assert!(replacements(Some(&root.0), &plan)[0].is_some());
    old[old_offset as usize + size - 1] ^= 1;
    fs::write(&path, old).unwrap();
    assert!(replacements(Some(&root.0), &plan)[0].is_none());
}
