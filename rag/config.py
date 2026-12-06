"""Configuration for the AgriSense RAG-Anything service."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

BACKEND_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(BACKEND_ROOT / ".env")


def _env_str(key: str, default: str) -> str:
    value = os.environ.get(key)
    if value is None:
        return default
    cleaned = value.strip()
    return cleaned if cleaned else default


def _env_int(key: str, default: int) -> int:
    value = os.environ.get(key)
    if value is None or not value.strip():
        return default
    return int(value.strip())


@dataclass(frozen=True)
class RagSettings:
    host: str
    port: int
    working_dir: Path
    embedding_model: str
    embedding_dim: int | None
    llm_model: str
    gemini_api_key: str
    top_k: int
    chunk_top_k: int
    query_mode: str
    request_timeout_seconds: int
    agri_chunks_path: Path
    dialect_lexicon_path: Path
    bangladial_csv_path: Path


def load_settings() -> RagSettings:
    raw_dim = os.environ.get("RAG_EMBEDDING_DIM", "").strip()
    embedding_dim = int(raw_dim) if raw_dim else None

    working_dir_raw = _env_str("RAG_WORKING_DIR", "rag/storage")
    working_dir = Path(working_dir_raw)
    if not working_dir.is_absolute():
        working_dir = BACKEND_ROOT / working_dir

    agri_raw = _env_str(
        "RAG_AGRI_CHUNKS_PATH",
        "agrisense_ai/data/agrisense_knowledge_chunks.jsonl",
    )
    lexicon_raw = _env_str(
        "RAG_DIALECT_LEXICON_PATH",
        "agrisense_ai/data/dialect_lexicon.json",
    )
    bangladial_raw = _env_str(
        "RAG_BANGLADIAL_CSV_PATH",
        "agrisense_ai/data/local language dataset/BanglaDial.csv",
    )

    def _resolve(p: str) -> Path:
        path = Path(p)
        return path if path.is_absolute() else BACKEND_ROOT / path

    return RagSettings(
        host=_env_str("RAG_HOST", "127.0.0.1"),
        port=_env_int("RAG_PORT", 5070),
        working_dir=working_dir,
        embedding_model=_env_str("RAG_EMBEDDING_MODEL", "intfloat/multilingual-e5-small"),
        embedding_dim=embedding_dim,
        llm_model=_env_str("RAG_LLM_MODEL", "gemini-3.5-flash-lite"),
        gemini_api_key=_env_str("GEMINI_API_KEY", "").strip("\"'"),
        top_k=_env_int("RAG_TOP_K", 12),
        chunk_top_k=_env_int("RAG_CHUNK_TOP_K", 12),
        query_mode=_env_str("RAG_QUERY_MODE", "hybrid"),
        request_timeout_seconds=_env_int("RAG_REQUEST_TIMEOUT_SECONDS", 45),
        agri_chunks_path=_resolve(agri_raw),
        dialect_lexicon_path=_resolve(lexicon_raw),
        bangladial_csv_path=_resolve(bangladial_raw),
    )
