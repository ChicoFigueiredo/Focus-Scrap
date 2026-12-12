"""Configuração central do focus-scrap (lado Python: download e transcrição).

Espelha `src/config.ts` — os dois leem o mesmo `.env` da raiz. Variável nova
entra nos dois arquivos e no `.env.example`.
"""
from __future__ import annotations

import os
from pathlib import Path

# --- Caminhos ------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent.parent.parent   # raiz do projeto
ENV_FILE = BASE_DIR / ".env"
STATE_DIR = BASE_DIR / "state"


def _load_env(path: Path = ENV_FILE) -> dict[str, str]:
    """Lê um .env simples (KEY=VALUE) sem dependências externas."""
    data: dict[str, str] = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            data[k.strip()] = v.strip().strip('"').strip("'")
    data.update({k: v for k, v in os.environ.items() if k.startswith("FOCUS_")})
    if os.environ.get("OPENROUTER_API_KEY"):
        data["OPENROUTER_API_KEY"] = os.environ["OPENROUTER_API_KEY"]
    return data


ENV = _load_env()

# --- Curso ativo -----------------------------------------------------------
# Mesma regra de src/cursos.ts: FOCUS_CURSO > state/curso_ativo > padrão do
# cursos.json. Marketing digital mantém focus.db e o symlink `repository`.
import json as _json

_CURSOS = _json.loads((BASE_DIR / "cursos.json").read_text(encoding="utf-8"))


def _curso_ativo() -> dict:
    por_id = {c["id"]: c for c in _CURSOS["cursos"]}
    salvo = STATE_DIR / "curso_ativo"
    for cid in (
        os.environ.get("FOCUS_CURSO"),
        salvo.read_text(encoding="utf-8").strip() if salvo.exists() else None,
        _CURSOS["padrao"],
    ):
        if cid in por_id:
            return por_id[cid]
    return _CURSOS["cursos"][0]


CURSO = _curso_ativo()
DB_PATH = BASE_DIR / CURSO["banco"]
REPOSITORY = (BASE_DIR / "repository") if CURSO["id"] == "marketing" else Path(CURSO["repositorio"])

# --- Download ------------------------------------------------------------
# mp4 até 720p: bom para transcrição e arquivo enxuto.
YTDLP_FORMAT = "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/b[height<=720]/b"
DOWNLOAD_RATE_LIMIT = ENV.get("FOCUS_RATE_LIMIT", "3M")
DELAY_BETWEEN_DOWNLOADS = float(ENV.get("FOCUS_DELAY", "20"))
MAX_DOWNLOAD_ATTEMPTS = 4

# --- Transcrição ---------------------------------------------------------
WHISPER_MODEL = ENV.get("FOCUS_WHISPER_MODEL", "large-v3")
WHISPER_COMPUTE = ENV.get("FOCUS_WHISPER_COMPUTE", "float16")   # RTX 4080 aguenta float16
WHISPER_BATCH = int(ENV.get("FOCUS_WHISPER_BATCH", "16"))
WHISPER_BEAM = 5
WHISPER_LANGUAGE = ENV.get("FOCUS_WHISPER_LANGUAGE", "pt")
# IA Hub (cerebro): com FOCUS_WHISPER_URL, a transcrição vai ao Hub em vez da GPU
# local. Vazio = faster-whisper local, como antes.
WHISPER_URL = ENV.get("FOCUS_WHISPER_URL", "").rstrip("/")
WHISPER_HUB_MODEL = ENV.get("FOCUS_WHISPER_HUB_MODEL", "transcricao")
HUB_KEY = ENV.get("FOCUS_HUB_KEY", "")


def ensure_dirs() -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
