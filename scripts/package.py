"""Build an unpacked Chrome extension archive from the distribution files."""
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
src = root / "extension"
manifest = json.loads((src / "manifest.json").read_text(encoding="utf-8"))
package = json.loads((root / "package.json").read_text(encoding="utf-8"))
if package["version"] != manifest["version"]:
    raise SystemExit("Version mismatch between manifest.json and package.json")

archive = root / "ChatGPT-Reset.zip"
files = [
    "manifest.json", "analysis.js", "feed.js", "state.js", "time.js",
    manifest["background"]["service_worker"], manifest["action"]["default_popup"],
    "popup.css", "popup.js", "scope.svg", "icons/radar.svg",
    "share.js", "x-api.js", "autopost.js", "publish.html", "publish.css", "publish.js",
    "x-web.js", "snapshot.js", "web-share.js",
    "model.html", "model.css", "model.js", "model-api.js", "semantic.js",
    *manifest["icons"].values(),
]
with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=9) as bundle:
    for name in sorted(files):
        bundle.write(src / name, name)
    bundle.write(root / "LICENSE", "LICENSE")
print(f"{archive.name} v{manifest['version']} ({archive.stat().st_size} bytes)")
