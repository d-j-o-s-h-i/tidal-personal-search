#!/usr/bin/env python3
"""Install or remove the TIDAL Personal Search hook in the TIDAL desktop app.

Usage:
  python apply_patch.py                # install / update hook in latest TIDAL app
  python apply_patch.py --uninstall    # remove this tool's loader
  python apply_patch.py --app-dir DIR  # target a specific app-x.y.z directory
  python apply_patch.py --allow-running  # skip the "close TIDAL" check (test copies)
"""
import argparse
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL_ID = "tidal-personal-search"
MARKER = "/* TIDAL_PERSONAL_SEARCH_HOOK */"
RUNTIME_SUBDIR = "tidal-personal-search"
LOADER = (
    MARKER + ";(function(){try{var p=require('path'),b=process.env.APPDATA||p.join(require('os').homedir(),'AppData','Roaming'),"
    "h=require(p.join(b,'TIDAL','" + RUNTIME_SUBDIR + "','hook.js'));if(h&&typeof h.install==='function')h.install();}catch(e){}})();"
)


def runtime_dir() -> Path:
    base = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    return base / "TIDAL" / RUNTIME_SUBDIR


def find_latest_app_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA", "")) / "TIDAL"
    dirs = [p for p in base.glob("app-*") if (p / "resources" / "app.asar").exists()]
    if not dirs:
        raise SystemExit(f"No TIDAL app-* directory with resources/app.asar found under {base}")

    def ver(p: Path):
        m = re.match(r"app-(\d+)\.(\d+)\.(\d+)", p.name)
        return tuple(int(x) for x in m.groups()) if m else (0, 0, 0)

    return sorted(dirs, key=ver)[-1]


def tidal_running() -> bool:
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq TIDAL.exe", "/NH"],
            capture_output=True, text=True, timeout=15,
        ).stdout.lower()
        return "tidal.exe" in out
    except Exception:
        return False


def run(cmd, cwd=None):
    print("+", " ".join(str(c) for c in cmd))
    r = subprocess.run(cmd, cwd=str(cwd) if cwd else None)
    if r.returncode != 0:
        raise SystemExit(f"command failed ({r.returncode}): {' '.join(str(c) for c in cmd)}")


def ensure_deps():
    if (HERE / "node_modules" / "@electron" / "asar").exists():
        return
    npm = shutil.which("npm.cmd") or shutil.which("npm")
    if not npm:
        raise SystemExit("npm was not found. Install Node.js 20+ and run 'npm install' in this folder.")
    run([npm, "install", "--no-audit", "--no-fund"], cwd=HERE)


def make_tmp() -> Path:
    base = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "opencode"
    try:
        base.mkdir(parents=True, exist_ok=True)
    except Exception:
        base = Path(tempfile.gettempdir())
    return Path(tempfile.mkdtemp(prefix=TOOL_ID + "-", dir=str(base)))


def stage_extract(resources: Path, tmp: Path) -> Path:
    # @electron/asar expects "<archive>.unpacked" next to the archive.
    stage = tmp / "stage"
    stage.mkdir()
    shutil.copy2(resources / "app.asar", stage / "app.asar")
    unpacked = resources / "app.asar.unpacked"
    if unpacked.exists():
        shutil.copytree(unpacked, stage / "app.asar.unpacked")
    out = tmp / "app"
    run(["node", str(HERE / "extract_asar.mjs"), str(stage / "app.asar"), str(out)], cwd=HERE)
    return out


def swap_asar(resources: Path, out_asar: Path):
    asar = resources / "app.asar"
    unpacked = resources / "app.asar.unpacked"
    new_unpacked = Path(str(out_asar) + ".unpacked")
    old_unpacked = resources / "app.asar.unpacked.old"
    if unpacked.exists():
        if old_unpacked.exists():
            shutil.rmtree(old_unpacked, ignore_errors=True)
        unpacked.rename(old_unpacked)
    if new_unpacked.exists():
        new_unpacked.rename(unpacked)
    os.replace(out_asar, asar)
    if old_unpacked.exists():
        shutil.rmtree(old_unpacked, ignore_errors=True)


def apply(app_dir: Path):
    resources = app_dir / "resources"
    asar = resources / "app.asar"
    orig = resources / "app.asar.orig"
    if not asar.exists():
        raise SystemExit(f"Missing {asar}")

    runtime = runtime_dir()
    runtime.mkdir(parents=True, exist_ok=True)
    shutil.copy2(HERE / "hook.js", runtime / "hook.js")
    print(f"Copied hook.js -> {runtime / 'hook.js'}")

    if not orig.exists():
        shutil.copy2(asar, orig)
        print(f"Backed up original app.asar -> {orig}")

    tmp = make_tmp()
    try:
        app_src = stage_extract(resources, tmp)
        main_js = app_src / "app" / "main.js"
        if not main_js.exists():
            raise SystemExit(f"Unexpected app.asar layout: {main_js} not found")
        text = main_js.read_text(encoding="utf-8")
        if MARKER in text:
            print(f"{TOOL_ID} is already installed in app/main.js (hook.js updated).")
            return
        patched = text.rstrip("\n") + "\n" + LOADER + "\n"
        new_main = tmp / "main_patched.js"
        new_main.write_text(patched, encoding="utf-8")
        out_asar = resources / "app.asar.new"
        run(["node", str(HERE / "pack_asar.mjs"), str(app_src), str(out_asar), str(new_main)], cwd=HERE)
        swap_asar(resources, out_asar)
        print(f"Installed {TOOL_ID}. Start TIDAL; log: {runtime / 'personal-search.log'}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def uninstall(app_dir: Path):
    resources = app_dir / "resources"
    asar = resources / "app.asar"
    orig = resources / "app.asar.orig"
    if not asar.exists():
        raise SystemExit(f"Missing {asar}")
    tmp = make_tmp()
    try:
        app_src = stage_extract(resources, tmp)
        main_js = app_src / "app" / "main.js"
        if not main_js.exists():
            raise SystemExit(f"Unexpected app.asar layout: {main_js} not found")
        text = main_js.read_text(encoding="utf-8")
        lines = text.splitlines()
        kept = [line for line in lines if MARKER not in line]
        if len(kept) == len(lines):
            print(f"{TOOL_ID} loader is not present; nothing to remove.")
            return
        remaining = "\n".join(kept) + ("\n" if text.endswith("\n") else "")
        other = re.search(r"/\* TIDAL_[A-Z_]+_HOOK \*/", remaining)
        if not other and orig.exists():
            shutil.copy2(orig, asar)
            print("Removed loader and restored the original app.asar from backup.")
        else:
            new_main = tmp / "main_patched.js"
            new_main.write_text(remaining, encoding="utf-8")
            out_asar = resources / "app.asar.new"
            run(["node", str(HERE / "pack_asar.mjs"), str(app_src), str(out_asar), str(new_main)], cwd=HERE)
            swap_asar(resources, out_asar)
            print(f"Removed {TOOL_ID} loader" + (" (other TIDAL tools kept)." if other else "."))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app-dir", type=Path, default=None)
    ap.add_argument("--uninstall", action="store_true")
    ap.add_argument("--allow-running", action="store_true")
    args = ap.parse_args()

    app_dir = args.app_dir.resolve() if args.app_dir else find_latest_app_dir()
    print("TIDAL app dir:", app_dir)
    if tidal_running() and not args.allow_running and args.app_dir is None:
        raise SystemExit("TIDAL is running. Close TIDAL first (or pass --allow-running for a test copy).")
    ensure_deps()
    if args.uninstall:
        uninstall(app_dir)
    else:
        apply(app_dir)


if __name__ == "__main__":
    main()
