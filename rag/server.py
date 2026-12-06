"""FastAPI HTTP server exposing the RAG-Anything service for the Node backend."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import Any, Literal

import uvicorn
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from .config import load_settings
from .service import get_rag_service

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("agrisense.rag.server")


class HistoryMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(..., min_length=1, max_length=2000)


class QueryRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=1000)
    language: Literal["bn", "en", "banglish"] | None = None
    conversation_history: list[HistoryMessage] = Field(default_factory=list, max_length=10)
    mode: Literal["local", "global", "hybrid", "naive", "mix"] | None = None


class SourceItem(BaseModel):
    source: str
    file: str
    snippet: str = ""


class QueryResponse(BaseModel):
    answer: str
    detected_language: str
    normalized_query: str
    sources: list[SourceItem]
    grounded: bool


@asynccontextmanager
async def lifespan(_app: FastAPI):
    service = get_rag_service()
    try:
        await service.initialize(require_llm=bool(service.settings.gemini_api_key))
    except Exception as exc:
        logger.error("Failed to initialize RAG service on startup: %s", exc)
    yield


app = FastAPI(title="AgriSense RAG-Anything Service", version="1.0.0", lifespan=lifespan)


@app.get("/health")
async def health() -> dict[str, Any]:
    service = get_rag_service()
    return service.get_status()


@app.post("/query", response_model=QueryResponse)
async def query(req: QueryRequest) -> dict[str, Any]:
    service = get_rag_service()
    if not service.settings.gemini_api_key:
        raise HTTPException(status_code=503, detail="GEMINI_API_KEY is not configured")

    try:
        history = [{"role": m.role, "content": m.content} for m in req.conversation_history]
        result = await service.query(
            question=req.question,
            language=req.language,
            conversation_history=history,
            mode=req.mode,
        )
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except TimeoutError as exc:
        logger.warning("RAG query timed out: %s", exc)
        raise HTTPException(status_code=504, detail="RAG query timed out") from exc
    except Exception as exc:
        # The traceback is in the server log. The proxy forwards `detail` to
        # API clients, so provider and storage diagnostics must not go in it.
        logger.exception("RAG query failed")
        raise HTTPException(status_code=500, detail="RAG query failed") from exc


if __name__ == "__main__":
    cfg = load_settings()
    uvicorn.run(
        "rag.server:app",
        host=cfg.host,
        port=cfg.port,
        log_level="info",
    )
