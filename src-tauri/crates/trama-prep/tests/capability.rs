//! Capability install against a local HTTP server: the checksum is enforced and a
//! good archive ends up executable, with its marker, in `<dir>/<name>/<version>/`.

use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use trama_prep::capability::{install_asset, Asset, Format, Phase, Spec, MARKER};

fn archive() -> Vec<u8> {
    let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
    let body = b"#!/bin/sh\necho fake\n";
    let mut header = tar::Header::new_gnu();
    header.set_size(body.len() as u64);
    header.set_mode(0o644);
    header.set_cksum();
    tar.append_data(&mut header, "pkg/tool", &body[..]).unwrap();
    tar.into_inner().unwrap().finish().unwrap()
}

async fn serve(body: Vec<u8>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            let body = body.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf).await;
                let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = s.write_all(head.as_bytes()).await;
                let _ = s.write_all(&body).await;
            });
        }
    });
    format!("http://{addr}/tool.tar.gz")
}

fn leak(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

fn dir(name: &str) -> PathBuf {
    let d = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/prep-test-cache").join(format!("{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}

#[tokio::test]
async fn a_wrong_digest_installs_nothing_and_a_right_one_installs_with_a_marker() {
    let body = archive();
    let digest: String = Sha256::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
    let url = leak(serve(body.clone()).await);
    let spec = Spec { name: "tool", version: "1.0.0", program: "tool", assets: &[] };
    let phases = Arc::new(Mutex::new(vec![]));
    let p = phases.clone();
    let progress = move |pr: trama_prep::Progress| p.lock().unwrap().push(pr.phase);

    let d = dir("cap-wrong");
    let wrong = Asset { target: "any", url, format: Format::TarGz, binary: "pkg/tool", bytes: body.len() as u64, sha256: leak("0".repeat(64)) };
    let e = install_asset(&d, &spec, &wrong, &progress).await.unwrap_err();
    assert_eq!(e.code, "checksum");
    assert!(spec.ready_binary(&d).is_none());
    assert_eq!(std::fs::read_dir(d.join("tool")).unwrap().count(), 0, "no partial install is left");
    assert_eq!(phases.lock().unwrap().last(), Some(&Phase::Error));

    let right = Asset { sha256: leak(digest.clone()), ..wrong };
    phases.lock().unwrap().clear();
    let bin = install_asset(&d, &spec, &right, &progress).await.unwrap();
    assert_eq!(bin, d.join("tool/1.0.0").join(if cfg!(windows) { "tool.exe" } else { "tool" }));
    assert_eq!(std::fs::read_to_string(d.join("tool/1.0.0").join(MARKER)).unwrap(), digest);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&bin).unwrap().permissions().mode() & 0o111, 0o111);
    }
    assert_eq!(*phases.lock().unwrap(), [Phase::Download, Phase::Verify, Phase::Extract, Phase::Done]);
    let _ = std::fs::remove_dir_all(&d);
}
