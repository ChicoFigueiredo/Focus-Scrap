"""Transcrição por GPU — **fallback**, não caminho padrão.

O manifesto HLS da Focus já traz legenda oficial em português, e o downloader a
salva junto do vídeo. Quando ela existe, o item já sai `transcribe=done` e o
Whisper nem é chamado: a legenda do produtor é melhor que a nossa transcrição e
custa zero de GPU.

Este módulo cobre só o resto — vídeo que veio sem legenda. Gera os três formatos
que o acervo usa: `.srt`, `-Fala.Cronometrada.txt` e `.txt`.

`faster-whisper` e `torch` estão no extra `gpu` do pyproject; se não estiverem
instalados, o worker registra e segue sem transcrever, em vez de quebrar.

Com `FOCUS_WHISPER_URL` (o miolo do IA Hub, `http://cerebro...:8010`) a transcrição
vai ao Hub: o áudio é extraído com ffmpeg em partes de 15 min (bem abaixo dos 25 MB
que o Hub aceita) e os trechos voltam com o tempo somado. Sem a variável, volta à
GPU local.
"""
from __future__ import annotations

import json
import sqlite3
import subprocess
import tempfile
from pathlib import Path
from types import SimpleNamespace

import requests

from . import config, db


def _precarregar_cuda() -> None:
    """Carrega as bibliotecas CUDA que vêm em pacotes pip (nvidia-*) antes do
    ctranslate2 procurá-las. Ele faz `dlopen("libcublas.so.12")` pelo nome, e
    o diretório do pacote não está no LD_LIBRARY_PATH — mas uma biblioteca já
    carregada no processo é encontrada pelo nome. Sem isto: "libcublas.so.12 is
    not found"."""
    import ctypes
    import glob
    import site

    for base in site.getsitepackages():
        for padrao in ("nvidia/cublas/lib/libcublasLt.so.12", "nvidia/cublas/lib/libcublas.so.12",
                       "nvidia/cudnn/lib/libcudnn*.so.9"):
            for arq in sorted(glob.glob(f"{base}/{padrao}")):
                try:
                    ctypes.CDLL(arq, mode=ctypes.RTLD_GLOBAL)
                except OSError:
                    pass


def _carregar_modelo():
    """Importa em tempo de uso: sem o extra `gpu` instalado isto falha, e falhar
    aqui é melhor do que impedir o downloader de rodar."""
    _precarregar_cuda()
    from faster_whisper import BatchedInferencePipeline, WhisperModel

    modelo = WhisperModel(config.WHISPER_MODEL, device="cuda", compute_type=config.WHISPER_COMPUTE)
    return BatchedInferencePipeline(model=modelo)


PARTE_S = 900  # 15 min de mp3 mono a 48 kbps: ~5,4 MB por parte


class _PipelineHub:
    """Mesmo `transcribe()` do faster-whisper, feito pelo IA Hub."""

    def transcribe(self, caminho: str, language: str | None = None, **_):
        with tempfile.TemporaryDirectory(prefix="focus-hub-") as tmp:
            subprocess.run(
                ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", caminho, "-vn", "-ac", "1",
                 "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", "-f", "segment",
                 "-segment_time", str(PARTE_S), f"{tmp}/parte%04d.mp3"],
                check=True,
            )
            trechos, inicio = [], 0.0
            for parte in sorted(Path(tmp).glob("parte*.mp3")):
                with parte.open("rb") as f:
                    r = requests.post(
                        f"{config.WHISPER_URL}/v1/audio/transcriptions",
                        headers={"Authorization": f"Bearer {config.HUB_KEY}"},
                        data={"model": config.WHISPER_HUB_MODEL,
                              "response_format": "verbose_json",
                              **({"language": language} if language else {})},
                        files={"file": (parte.name, f, "audio/mpeg")},
                        timeout=3600,
                    )
                r.raise_for_status()
                corpo = r.json()
                for s in corpo.get("segments") or []:
                    trechos.append(SimpleNamespace(
                        text=s["text"], start=inicio + s["start"], end=inicio + s["end"]))
                inicio += _duracao(parte)
            return trechos, None


def _duracao(arquivo: Path) -> float:
    saida = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json",
         str(arquivo)],
        check=True, capture_output=True, text=True,
    ).stdout
    return float(json.loads(saida)["format"]["duration"])


def _hms(segundos: float, virgula: bool = True) -> str:
    h, resto = divmod(max(0.0, segundos), 3600)
    m, s = divmod(resto, 60)
    milis = int((s - int(s)) * 1000)
    sep = "," if virgula else "."
    return f"{int(h):02}:{int(m):02}:{int(s):02}{sep}{milis:03}"


def escrever_saidas(trechos: list, destino_base: Path) -> None:
    """Grava os três formatos do acervo a partir dos trechos do Whisper."""
    srt, cron, plano = [], [], []
    for i, t in enumerate(trechos, 1):
        texto = t.text.strip()
        srt.append(f"{i}\n{_hms(t.start)} --> {_hms(t.end)}\n{texto}\n")
        cron.append(f"[{_hms(t.start, False)}] {texto}")
        plano.append(texto)

    destino_base.with_suffix(".srt").write_text("\n".join(srt), encoding="utf-8")
    destino_base.with_name(destino_base.stem + "-Fala.Cronometrada.txt").write_text(
        "\n".join(cron), encoding="utf-8")
    destino_base.with_suffix(".txt").write_text(" ".join(plano), encoding="utf-8")


def processar(conn: sqlite3.Connection, item: sqlite3.Row, pipeline) -> None:
    video = config.REPOSITORY / item["rel_path"]
    if not video.exists():
        db.marcar(conn, item["id"], "transcribe", "error", "vídeo não está no disco")
        return

    db.marcar(conn, item["id"], "transcribe", "running")
    try:
        trechos, _info = pipeline.transcribe(
            str(video),
            language=config.WHISPER_LANGUAGE,
            beam_size=config.WHISPER_BEAM,
            batch_size=config.WHISPER_BATCH,
        )
        escrever_saidas(list(trechos), video)
        db.marcar(conn, item["id"], "transcribe", "done")
        db.log(conn, "info", "transcriber", f"transcreveu {video.name}")
    except Exception as e:
        db.marcar(conn, item["id"], "transcribe", "error", str(e))
        db.log(conn, "error", "transcriber", f"{video.name}: {e}")


def rodar(conn: sqlite3.Connection, limite: int | None = None) -> int:
    pendentes = db.proximas_transcricoes(conn, limite or 500)
    if not pendentes:
        return 0

    try:
        pipeline = _PipelineHub() if config.WHISPER_URL else _carregar_modelo()
    except Exception as e:
        db.log(conn, "error", "transcriber",
               f"GPU indisponível ({e}) — instale o extra: uv sync --extra gpu")
        return 0

    for item in pendentes:
        processar(conn, item, pipeline)
    return len(pendentes)
