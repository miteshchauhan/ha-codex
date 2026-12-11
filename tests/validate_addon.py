"""Check repository metadata and assert security-sensitive manifest settings."""
from pathlib import Path
import struct
import yaml

ROOT = Path(__file__).resolve().parents[1]
ADDON = ROOT / "codex_manager"


def load(path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


repo = load(ROOT / "repository.yaml")
config = load(ADDON / "config.yaml")
assert all(repo[key] for key in ("name", "url"))
assert config["slug"] == ADDON.name
assert set(config["arch"]) == {"amd64", "aarch64"}
assert not (ADDON / "build.yaml").exists()
assert [line.split()[1] for line in (ADDON / "Dockerfile").read_text().splitlines()
        if line.startswith("FROM ")] == ["docker.io/library/node:22-bookworm-slim"] * 2
assert config["ingress"] and config["panel_admin"]
assert config["ingress_port"] == 8099 and config["watchdog"].endswith("/health")
assert config["backup"] == "cold" and config["boot"] == "auto"
assert not any(config.get(key) for key in (
    "ports", "host_network", "privileged", "docker_api", "hassio_api", "homeassistant_api"
))
assert config["options"].keys() == config["schema"].keys()
assert config["options"]["auto_cli_updates"]
assert not config["options"]["shared_storage"]
assert not config["options"]["expose_projects"]
assert not config["options"]["shell_access"]
assert config["map"] == [
    {"type": "app_config", "read_only": False},
    {"type": "share", "read_only": True, "path": "/run/codex-shared/share"}
]
for filename, expected in (("icon.png", (128, 128)), ("logo.png", (256, 256))):
    data = (ADDON / filename).read_bytes()
    assert data.startswith(b"\x89PNG\r\n\x1a\n")
    assert struct.unpack(">II", data[16:24]) == expected
