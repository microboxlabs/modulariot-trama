use crate::attachments;
use crate::board_assets;
use crate::projects::{folder_name, valid_board_id, BOARDS, WORK};
use crate::recipes::INSTALLED_FILE;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use tempfile::{NamedTempFile, TempDir};
use walkdir::WalkDir;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

pub const EXT: &str = "tramaz";
const MANIFEST: &str = "manifest.json";
const FORMAT: &str = "trama-project";
const VERSION: u32 = 1;
const MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 8192;
const MAX_ENTRIES: usize = 50_000;
const MAX_DEPTH: usize = 64;
/// Prepared data of the project; its engine scratch folder `.tmp` stays behind.
const DATA: &str = trama_prep::layout::DATOS;
const ROOTS: [&str; 7] = [BOARDS, WORK, attachments::DIR, DATA, "AGENTS.md", "CLAUDE.md", INSTALLED_FILE];

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Serialize, Deserialize)]
struct Manifest {
    format: String,
    version: u32,
    name: String,
}

#[derive(Deserialize)]
struct BoardHeader {
    format: String,
    version: u32,
    id: String,
}

pub struct ImportedProject {
    pub path: PathBuf,
    pub name: String,
}

pub fn is_project_file(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case(EXT))
}

pub fn export(root: &Path, name: &str, destination: &Path) -> Result<()> {
    checked_path(&folder_name(name)?)?;
    let destination = if is_project_file(destination) {
        destination.to_path_buf()
    } else {
        let mut name = destination.as_os_str().to_os_string();
        name.push(format!(".{EXT}"));
        PathBuf::from(name)
    };
    let parent = destination
        .parent()
        .ok_or("Elige dónde guardar el proyecto.")?
        .canonicalize()?;
    let file_name = destination
        .file_name()
        .ok_or("El archivo necesita un nombre.")?;
    let destination = parent.join(file_name);
    let root = root.canonicalize()?;
    if parent
        .strip_prefix(&root)
        .ok()
        .and_then(|path| path.iter().next())
        .is_some_and(|dir| {
            [BOARDS, WORK, attachments::DIR]
                .iter()
                .any(|name| dir == *name)
        })
    {
        return Err("Guarda el archivo .tramaz fuera de las subcarpetas del proyecto.".into());
    }

    let mut output = NamedTempFile::new_in(parent)?;
    write_bundle(&root, name, output.as_file_mut())?;
    output.as_file().sync_all()?;
    if let Err(error) = output.persist_noclobber(destination) {
        if error.error.kind() == io::ErrorKind::AlreadyExists {
            return Err("Ya existe un archivo con ese nombre. Elige otro nombre.".into());
        }
        return Err(error.error.into());
    }
    Ok(())
}

fn write_bundle(root: &Path, name: &str, output: &mut File) -> Result<()> {
    let mut zip = ZipWriter::new(BufWriter::new(output));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let manifest = serde_json::to_vec(&Manifest {
        format: FORMAT.into(),
        version: VERSION,
        name: name.into(),
    })?;
    if manifest.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("El nombre del proyecto es demasiado largo.".into());
    }
    zip.start_file(MANIFEST, options)?;
    zip.write_all(&manifest)?;

    let mut total = manifest.len() as u64;
    let mut entries = 1;
    for top in ROOTS {
        let path = root.join(top);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_symlink() => continue,
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        }
        for item in WalkDir::new(path)
            .follow_links(false)
            .max_depth(MAX_DEPTH)
            .sort_by_file_name()
        {
            let item = item?;
            let kind = item.file_type();
            if !kind.is_file() && !kind.is_dir() {
                continue;
            }
            let relative = item.path().strip_prefix(root)?;
            if !allowed_entry(relative, kind.is_dir()) {
                continue;
            }
            let zip_path = relative
                .iter()
                .map(|part| {
                    part.to_str()
                        .ok_or("El proyecto tiene un nombre de archivo no compatible.")
                })
                .collect::<std::result::Result<Vec<_>, _>>()?
                .join("/");
            checked_path(&zip_path)?;
            entries += 1;
            if entries > MAX_ENTRIES {
                return Err("El proyecto contiene demasiados archivos.".into());
            }
            if kind.is_dir() {
                zip.add_directory(zip_path, options)?;
            } else {
                zip.start_file(zip_path, options)?;
                let mut source =
                    BufReader::new(File::open(item.path())?).take(MAX_BYTES - total + 1);
                total += io::copy(&mut source, &mut zip)?;
                check_size(total)?;
            }
        }
    }
    zip.finish()?.flush()?;
    Ok(())
}

pub fn import(source: &Path, parent: &Path) -> Result<ImportedProject> {
    if !is_project_file(source) {
        return Err("Selecciona un archivo de proyecto .tramaz.".into());
    }
    let input = File::open(source)?;
    if !input.metadata()?.is_file() || input.metadata()?.len() > MAX_BYTES + 64 * 1024 * 1024 {
        return Err(
            "El archivo de proyecto es demasiado grande o no es un archivo regular.".into(),
        );
    }
    let mut zip = ZipArchive::new(BufReader::new(input))?;
    if zip.len() > MAX_ENTRIES {
        return Err("El proyecto contiene demasiados archivos.".into());
    }
    let manifest = {
        let file = zip
            .by_name(MANIFEST)
            .map_err(|_| "El archivo no contiene un proyecto de Trama.")?;
        if !file.is_file() || file.size() > MAX_MANIFEST_BYTES {
            return Err("El manifiesto del proyecto no es válido.".into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_MANIFEST_BYTES {
            return Err("El manifiesto del proyecto no es válido.".into());
        }
        serde_json::from_slice::<Manifest>(&bytes)?
    };
    if manifest.format != FORMAT || manifest.version != VERSION {
        return Err("El formato o la versión del proyecto no es compatible.".into());
    }
    let folder = folder_name(&manifest.name)?;
    checked_path(&folder)?;
    let stage = TempDir::new_in(parent)?;
    extract_bundle(&mut zip, stage.path())?;
    let path = install(stage.path(), parent, &folder)?;
    let name = if path.file_name().is_some_and(|name| name == folder.as_str()) {
        manifest.name.trim().into()
    } else {
        path.file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    };
    Ok(ImportedProject { path, name })
}

fn extract_bundle(zip: &mut ZipArchive<BufReader<File>>, stage: &Path) -> Result<()> {
    let mut total = 0u64;
    let mut seen = HashSet::new();
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index)?;
        let path = checked_path(&entry.name()?)?;
        if !seen.insert(path.clone()) {
            return Err("El proyecto contiene rutas duplicadas.".into());
        }
        if path == Path::new(MANIFEST) {
            continue;
        }
        if entry.is_symlink() || !allowed_entry(&path, entry.is_dir()) {
            return Err("El proyecto contiene un archivo o enlace no compatible.".into());
        }
        let destination = stage.join(&path);
        if entry.is_dir() {
            fs::create_dir_all(destination)?;
            continue;
        }
        let size = entry.size();
        check_size(total.saturating_add(size))?;
        fs::create_dir_all(destination.parent().ok_or("Ruta de archivo no válida.")?)?;
        let mut output = BufWriter::new(File::create_new(&destination)?);
        let written = io::copy(&mut (&mut entry).take(size + 1), &mut output)?;
        if written != size {
            return Err("El tamaño de un archivo del proyecto no coincide.".into());
        }
        output.flush()?;
        if path.starts_with(BOARDS) {
            if path.extension().is_some_and(|ext| ext == "trama") {
                check_board(&destination, &path)?;
            } else if board_assets::kind_of(&fs::read(&destination)?).is_none() {
                return Err(format!("«{}» no es una imagen.", path.display()).into());
            }
        }
        total += written;
    }
    Ok(())
}

fn allowed_entry(path: &Path, directory: bool) -> bool {
    let mut parts = path.iter();
    match parts.next().and_then(OsStr::to_str) {
        Some(BOARDS) => match (parts.next().and_then(OsStr::to_str), parts.next().and_then(OsStr::to_str), parts.next()) {
            (None, ..) => directory,
            (Some(part), None, _) if !directory => part.strip_suffix(".trama").is_some_and(valid_board_id),
            (Some(board), None, _) => valid_board_id(board),
            (Some(board), Some(asset), None) => !directory && valid_board_id(board) && board_assets::valid_name(asset),
            _ => false,
        },
        Some(WORK | attachments::DIR) => directory || parts.next().is_some(),
        Some(DATA) => match parts.next().and_then(OsStr::to_str) {
            None => directory,
            Some(".tmp") => false,
            Some(_) => true,
        },
        Some("AGENTS.md" | "CLAUDE.md" | INSTALLED_FILE) => !directory && parts.next().is_none(),
        _ => false,
    }
}

fn checked_path(name: &str) -> Result<PathBuf> {
    let parts = name.strip_suffix('/').unwrap_or(name).split('/');
    if name.len() > 4096
        || parts.clone().count() > MAX_DEPTH
        || parts.clone().any(|component| {
            component.is_empty()
                || component == "."
                || component == ".."
                || component
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '\\' | ':'))
                || !Path::new(component)
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_)))
        })
    {
        return Err("El proyecto contiene una ruta de archivo no válida.".into());
    }
    Ok(parts.collect())
}

fn check_board(file: &Path, relative: &Path) -> Result<()> {
    let header: BoardHeader =
        serde_json::from_reader(BufReader::new(File::open(file)?)).map_err(|error| {
            format!(
                "No se pudo leer la pizarra «{}». {error}",
                relative.display()
            )
        })?;
    if header.format != "miot-board"
        || !(3..=5).contains(&header.version)
        || relative
            .file_stem()
            .is_none_or(|stem| stem != header.id.as_str())
    {
        return Err(format!(
            "La pizarra «{}» tiene un formato o identificador no válido.",
            relative.display()
        )
        .into());
    }
    Ok(())
}

fn check_size(bytes: u64) -> Result<()> {
    if bytes > MAX_BYTES {
        return Err("El proyecto supera los 2 GB de contenido.".into());
    }
    Ok(())
}

fn install(stage: &Path, parent: &Path, name: &str) -> Result<PathBuf> {
    for number in 1..=10_000 {
        let folder = if number == 1 {
            name.to_owned()
        } else {
            format!("{name} ({number})")
        };
        let target = parent.join(folder);
        match fs::create_dir(&target) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
        let result = fs::read_dir(stage).and_then(|entries| {
            for entry in entries {
                let entry = entry?;
                fs::rename(entry.path(), target.join(entry.file_name()))?;
            }
            Ok(())
        });
        if let Err(error) = result {
            let _ = fs::remove_dir_all(&target);
            return Err(error.into());
        }
        return Ok(target);
    }
    Err("No se pudo encontrar un nombre disponible para el proyecto.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_to_export_names_import_cannot_use() {
        let test = tempfile::tempdir().unwrap();
        let bundle = test.path().join("Proyecto.tramaz");
        for name in ["...".to_owned(), "ñ".repeat(81)] {
            assert!(export(test.path(), &name, &bundle).is_err());
            assert!(!bundle.exists());
        }
    }

    #[test]
    fn accepts_boards_with_queries() {
        let test = TempDir::new().unwrap();
        let file = test.path().join("b_live.json");
        for version in [4, 5] {
            let doc = serde_json::json!({ "format": "miot-board", "version": version, "id": "b_live", "title": "Planta", "queries": {} });
            std::fs::write(&file, doc.to_string()).unwrap();
            assert!(check_board(&file, Path::new("b_live.json")).is_ok());
        }
        std::fs::write(&file, serde_json::json!({ "format": "miot-board", "version": 6, "id": "b_live" }).to_string()).unwrap();
        assert!(check_board(&file, Path::new("b_live.json")).is_err());
    }

    fn board(id: &str, title: &str, archived: bool) -> String {
        let mut board = serde_json::json!({
            "format": "miot-board", "version": 3, "id": id, "title": title,
            "nodes": {"nota": {"spec": {"text": "Esto también se conserva"}}},
            "createdAt": "2026-11-28T18:00:00Z", "updatedAt": "2026-11-28T19:00:00Z"
        });
        if archived {
            board["archivedAt"] = "2026-11-28T20:00:00Z".into();
        }
        board.to_string()
    }

    #[test]
    fn round_trip_copies_each_board_and_support_file_without_overwriting() {
        let test = TempDir::new().unwrap();
        let source = test.path().join("original");
        let copies = test.path().join("copias");
        fs::create_dir(&copies).unwrap();
        for dir in [
            "pizarras/b_1",
            "trabajo/informes",
            "adjuntos/noviembre",
            "trabajo/vacía",
            "datos/tablas/viajes",
            "datos/.tmp/e1-0",
        ] {
            fs::create_dir_all(source.join(dir)).unwrap();
        }
        let files = [
            (
                "pizarras/b_1.trama",
                board("b_1", "Primera", false).into_bytes(),
            ),
            (
                "pizarras/b_2.trama",
                board("b_2", "Segunda", true).into_bytes(),
            ),
            (
                "pizarras/b_1/0123456789abcdef0123456789abcdef.png",
                b"\x89PNG\r\n\x1a\nimagen".to_vec(),
            ),
            ("trabajo/informes/avance.txt", b"avance".to_vec()),
            ("adjuntos/noviembre/imagen.bin", vec![0, 128, 255]),
            ("datos/tablas/viajes/datos.parquet", b"PAR1datos".to_vec()),
            ("AGENTS.md", b"# Notas del proyecto".to_vec()),
            ("CLAUDE.md", b"# Material del proyecto".to_vec()),
            (
                INSTALLED_FILE,
                br#"{"format":1,"installed":[{"recipeId":"ejemplo","prepBoardId":"b_1","boardIds":["b_2"]}]}"#.to_vec(),
            ),
        ];
        for (name, bytes) in &files {
            fs::write(source.join(name), bytes).unwrap();
        }
        fs::write(source.join(".env"), b"user-local").unwrap();
        fs::write(source.join("datos/.tmp/e1-0/scratch.bin"), b"scratch").unwrap();
        fs::write(source.join("pizarras/b_1/notas.txt"), b"fuera del formato").unwrap();

        let bundle = test.path().join("Copia.tramaz");
        export(&source, "Proyecto", &bundle).unwrap();
        let original_bundle = fs::read(&bundle).unwrap();
        assert!(export(&source, "Otra", &bundle).is_err());
        assert_eq!(fs::read(&bundle).unwrap(), original_bundle);

        let first = import(&bundle, &copies).unwrap();
        let second = import(&bundle, &copies).unwrap();
        assert_eq!(first.path, copies.join("Proyecto"));
        assert_eq!(second.path, copies.join("Proyecto (2)"));
        assert_eq!(second.name, "Proyecto (2)");
        for (name, bytes) in &files {
            assert_eq!(&fs::read(first.path.join(name)).unwrap(), bytes);
            assert_eq!(&fs::read(second.path.join(name)).unwrap(), bytes);
            assert_eq!(&fs::read(source.join(name)).unwrap(), bytes);
        }
        assert!(first.path.join("trabajo/vacía").is_dir());
        assert!(!first.path.join(".env").exists());
        assert!(!first.path.join("datos/.tmp").exists());
        assert!(!first.path.join("pizarras/b_1/notas.txt").exists());
    }

    #[test]
    fn rejects_invalid_packages_before_publishing_a_project() {
        let test = TempDir::new().unwrap();
        let copies = test.path().join("copias");
        fs::create_dir(&copies).unwrap();
        let outside = test.path().join("fuera");
        fs::write(&outside, b"original").unwrap();

        for (index, version, name, contents) in [
            (1, VERSION + 1, "trabajo/informe", "texto"),
            (2, VERSION, "trabajo/../../fuera", "sobrescribir"),
            (3, VERSION, "pizarras/b_1.trama", "no es una pizarra"),
            (4, VERSION, "pizarras/b_1/0123456789abcdef0123456789abcdef.png", "<html>"),
            (5, VERSION, "pizarras/b_1/../../fuera.png", "sobrescribir"),
            (6, VERSION, "pizarras/b_1/sub/0123456789abcdef0123456789abcdef.png", "x"),
            (7, VERSION, "recetas.json/otro.json", "{}"),
        ] {
            let path = test.path().join(format!("{index}.tramaz"));
            let mut zip = ZipWriter::new(File::create(&path).unwrap());
            let options = SimpleFileOptions::default();
            zip.start_file(MANIFEST, options).unwrap();
            serde_json::to_writer(
                &mut zip,
                &Manifest {
                    format: FORMAT.into(),
                    version,
                    name: "Proyecto".into(),
                },
            )
            .unwrap();
            zip.start_file(name, options).unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
            zip.finish().unwrap();
            assert!(import(&path, &copies).is_err(), "{name}");
        }
        assert!(fs::read_dir(&copies).unwrap().next().is_none());
        assert_eq!(fs::read(outside).unwrap(), b"original");
    }
}
