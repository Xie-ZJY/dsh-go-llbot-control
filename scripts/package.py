"""Build a deterministic installable ZIP without tests, local state or Git metadata."""
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
FILES = ["package.json", "cordis.patch.yml", "README.md", "CHANGELOG.md", "LICENSE"]


def main():
    sources = [ROOT / name for name in FILES]
    sources.extend(sorted((ROOT / "lib").glob("*.js")))
    with ZipFile(ROOT / "plugin-only.zip", "w") as archive:
        for path in sources:
            if path.is_symlink() or not path.is_file():
                raise ValueError(f"Not a regular file: {path}")
            entry = ZipInfo(path.relative_to(ROOT).as_posix())
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, path.read_bytes(), compress_type=ZIP_DEFLATED)


if __name__ == "__main__":
    main()
