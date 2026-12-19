#!/usr/bin/env python3
"""train-ctrl updater: installs new GitHub releases on the Pi, with automatic rollback.

  train_update.py check     look for a newer release, record it in update.json
  train_update.py apply     install the newest release now
  train_update.py auto      check, and apply if auto-update is on (run daily by train-update.timer)
  train_update.py request   do whatever the web UI asked for in /var/lib/train-ctrl/update-request

Releases live in /opt/train-ctrl/releases/<version>; /opt/train-ctrl/current points at the
running one. A release is only kept if the services come back healthy on the new version.
Standard library only; runs as root (it restarts services).
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = Path("/opt/train-ctrl")
STATE = Path("/var/lib/train-ctrl")
CONFIG = Path("/etc/train-ctrl/config.yaml")
SERVICES = ["train-relay", "train-web", "train-hubs"]
HEALTH = ["train-relay", "train-web"]      # must come back for an update to be kept
ASSET = "train-ctrl.tar.gz"
KEEP = 3


def load_config():
    cfg = {"repo": "russm1981/train-ctrl", "auto_update": True, "github_token": "", "web_port": 80}
    if CONFIG.exists():
        try:
            import yaml
            cfg.update(yaml.safe_load(CONFIG.read_text()) or {})
        except Exception as e:  # noqa: BLE001
            print(f"config: {e}", file=sys.stderr)
    return cfg


def status(**kw):
    path = STATE / "update.json"
    try:
        st = json.loads(path.read_text())
    except (OSError, ValueError):
        st = {}
    st.update(kw)
    STATE.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(st, indent=1))
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    return st


def current_version():
    try:
        return (BASE / "current" / "VERSION").read_text().strip()
    except OSError:
        return "none"


def vtuple(v):
    out = []
    for part in v.lstrip("v").replace("-", ".").split("."):
        out.append(int(part) if part.isdigit() else -1)
    return tuple(out)


def api(cfg, url, accept="application/vnd.github+json"):
    req = urllib.request.Request(url, headers={"Accept": accept, "User-Agent": "train-ctrl-updater"})
    if cfg.get("github_token"):
        req.add_header("Authorization", f"Bearer {cfg['github_token']}")
    return urllib.request.urlopen(req, timeout=60)


def latest_release(cfg):
    with api(cfg, f"https://api.github.com/repos/{cfg['repo']}/releases/latest") as r:
        rel = json.load(r)
    assets = {a["name"]: a for a in rel.get("assets", [])}
    if ASSET not in assets:
        raise RuntimeError(f"release {rel.get('tag_name')} has no {ASSET}")
    return rel["tag_name"].lstrip("v"), assets


def download(cfg, asset, dest):
    # the API asset URL works for private repositories too (with a token)
    with api(cfg, asset["url"], accept="application/octet-stream") as r, open(dest, "wb") as f:
        shutil.copyfileobj(r, f)


def safe_extract(tar_path, dest):
    with tarfile.open(tar_path) as t:
        for m in t.getmembers():
            p = Path(m.name)
            if p.is_absolute() or ".." in p.parts or m.issym() or m.islnk() or m.isdev():
                raise RuntimeError(f"refusing unsafe archive entry {m.name}")
        t.extractall(dest)


def switch_to(release_dir):
    tmp = BASE / ".current.new"
    if tmp.is_symlink() or tmp.exists():
        tmp.unlink()
    tmp.symlink_to(release_dir)
    os.replace(tmp, BASE / "current")


def healthy(version, port):
    for _ in range(20):
        time.sleep(1.5)
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/info", timeout=3) as r:
                if json.load(r).get("version") == version:
                    ok = all(subprocess.run(["systemctl", "is-active", "--quiet", s]).returncode == 0 for s in HEALTH)
                    if ok:
                        return True
        except (OSError, ValueError):
            pass
    return False


def restart():
    subprocess.run(["systemctl", "restart", *SERVICES], check=False)


def check(cfg):
    now = time.strftime("%Y-%m-%d %H:%M")
    try:
        latest, _ = latest_release(cfg)
    except (urllib.error.URLError, RuntimeError, KeyError, ValueError) as e:
        return status(last_check=now, state=f"check failed: {e}", auto=cfg["auto_update"])
    cur = current_version()
    newer = vtuple(latest) > vtuple(cur)
    return status(last_check=now, latest=latest, current=cur, auto=cfg["auto_update"],
                  state=f"{latest} available" if newer else "up to date")


def apply(cfg):
    st = check(cfg)
    latest, cur = st.get("latest"), current_version()
    if not latest or vtuple(latest) <= vtuple(cur):
        return st
    status(state=f"downloading {latest}")
    _, assets = latest_release(cfg)
    work = Path(tempfile.mkdtemp(prefix="train-update-"))
    try:
        tar = work / ASSET
        download(cfg, assets[ASSET], tar)
        if f"{ASSET}.sha256" in assets:
            download(cfg, assets[f"{ASSET}.sha256"], work / "sum")
            want = (work / "sum").read_text().split()[0]
            got = hashlib.sha256(tar.read_bytes()).hexdigest()
            if want != got:
                return status(state=f"update {latest} rejected: checksum mismatch")
        rel = BASE / "releases" / latest
        stage = BASE / "releases" / f".{latest}.new"
        shutil.rmtree(stage, ignore_errors=True)
        stage.mkdir(parents=True)
        safe_extract(tar, stage)
        if not (stage / "VERSION").exists():
            (stage / "VERSION").write_text(latest + "\n")
        shutil.rmtree(rel, ignore_errors=True)
        stage.rename(rel)
    finally:
        shutil.rmtree(work, ignore_errors=True)

    previous = (BASE / "current").resolve() if (BASE / "current").exists() else None
    status(state=f"installing {latest}")
    switch_to(rel)
    hook = rel / "pi" / "post_update.sh"
    if hook.exists():   # new services or packages that this release needs
        subprocess.run(["sh", str(hook)], timeout=900, check=False)
    restart()
    if healthy(latest, cfg.get("web_port", 80)):
        prune()
        return status(state=f"updated to {latest}", current=latest, updated=time.strftime("%Y-%m-%d %H:%M"))
    if previous:
        switch_to(previous)
        restart()
    return status(state=f"{latest} failed its health check: rolled back to {cur}", current=cur)


def prune():
    rels = sorted((p for p in (BASE / "releases").iterdir() if p.is_dir() and not p.name.startswith(".")),
                  key=lambda p: vtuple(p.name))
    keep = {(BASE / "current").resolve()}
    for p in rels[:-KEEP]:
        if p.resolve() not in keep:
            shutil.rmtree(p, ignore_errors=True)


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "check"
    cfg = load_config()
    if cmd == "request":
        req = STATE / "update-request"
        try:
            cmd = req.read_text().strip()
            req.unlink()
        except OSError:
            return
    if cmd == "check":
        print(check(cfg))
    elif cmd == "apply":
        print(apply(cfg))
    elif cmd == "auto":
        print(apply(cfg) if cfg.get("auto_update") else check(cfg))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
