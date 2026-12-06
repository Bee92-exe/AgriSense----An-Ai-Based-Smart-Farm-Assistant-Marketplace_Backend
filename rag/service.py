"""Core RAG-Anything service: initialization, embeddings, LLM, and grounded querying."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

import numpy as np
from google import genai
from google.genai import types
from lightrag import QueryParam
from lightrag.utils import EmbeddingFunc
from raganything import RAGAnything, RAGAnythingConfig
from sentence_transformers import SentenceTransformer

from .config import RagSettings, load_settings
from .text_utils import (
    augment_bangla_region_terms,
    detect_language,
    expand_banglish_terms,
    normalize_bangla_nfc,
)

logger = logging.getLogger("agrisense.rag")

_NOT_FOUND_MESSAGES: dict[str, str] = {
    "bn": "দুঃখিত, আমার কৃষি ও ভাষা জ্ঞানভাণ্ডারে এই প্রশ্নের উত্তর খুঁজে পাওয়া যায়নি। অনুগ্রহ করে ফসল, রোগ, সার বা আঞ্চলিক ভাষা সম্পর্কিত প্রশ্ন করুন।",
    "en": "I'm sorry, I don't have enough information in my agriculture and language knowledge base to answer that question.",
    "banglish": "Dukkhito, amar krishi o bhasha knowledge base-e ei proshner uttor khuje pawa jayni. Doya kore foshol, rog, ba ancholik bhasha niye proshno korun.",
}

_SOURCE_TAG_RE = re.compile(r"\[Source:\s*([^|\]]+)\s*\|\s*File:\s*([^|\]]+)", re.IGNORECASE)

# google-genai 1.75.0 measures HttpOptions.timeout in MILLISECONDS, not seconds.
# asyncio.wait_for releases the query but not the worker thread running a
# stalled generate_content; this deadline eventually frees that thread too.
_GEMINI_REQUEST_TIMEOUT_MS = 30_000


def _new_gemini_client(api_key: str) -> genai.Client:
    return genai.Client(
        api_key=api_key,
        http_options=types.HttpOptions(timeout=_GEMINI_REQUEST_TIMEOUT_MS),
    )


class RagService:
    """Manages a single initialized RAGAnything instance and embedding model."""

    def __init__(self, settings: RagSettings | None = None) -> None:
        self.settings = settings or load_settings()
        self._embed_model: SentenceTransformer | None = None
        self._embedding_dim: int | None = self.settings.embedding_dim
        self._genai_client: genai.Client | None = None
        self._rag: RAGAnything | None = None
        self._init_lock = asyncio.Lock()
        self._initialized = False

    @property
    def is_initialized(self) -> bool:
        return self._initialized and self._rag is not None

    async def initialize(self, require_llm: bool = True) -> None:
        """Initialize embedding model, Gemini client, and RAGAnything once."""
        if self._initialized and self._rag is not None:
            return

        async with self._init_lock:
            if self._initialized and self._rag is not None:
                return

            if require_llm and not self.settings.gemini_api_key:
                raise RuntimeError("GEMINI_API_KEY is not configured")

            self.settings.working_dir.mkdir(parents=True, exist_ok=True)

            if self._embed_model is None:
                logger.info("Loading embedding model: %s", self.settings.embedding_model)
                self._embed_model = await asyncio.to_thread(
                    SentenceTransformer,
                    self.settings.embedding_model,
                )
                if self._embedding_dim is None:
                    dim_fn = getattr(self._embed_model, "get_embedding_dimension", None) or getattr(
                        self._embed_model, "get_sentence_embedding_dimension"
                    )
                    self._embedding_dim = int(dim_fn())
                logger.info(
                    "Loaded embedding model %s (dim=%d)",
                    self.settings.embedding_model,
                    self._embedding_dim,
                )

            if self.settings.gemini_api_key and self._genai_client is None:
                self._genai_client = _new_gemini_client(self.settings.gemini_api_key)

            embed_model = self._embed_model
            assert embed_model is not None
            assert self._embedding_dim is not None

            async def _embed(texts: list[str]) -> np.ndarray:
                cleaned = [normalize_bangla_nfc(t) for t in texts]
                vectors = await asyncio.to_thread(
                    embed_model.encode,
                    cleaned,
                    normalize_embeddings=True,
                    show_progress_bar=False,
                )
                return np.asarray(vectors, dtype=np.float32)

            embedding_func = EmbeddingFunc(
                embedding_dim=self._embedding_dim,
                max_token_size=8192,
                func=_embed,
                model_name=self.settings.embedding_model,
            )

            async def _llm_complete(
                prompt: str,
                system_prompt: str | None = None,
                history_messages: list[dict[str, Any]] | None = None,
                **kwargs: Any,
            ) -> str:
                return await self._call_gemini(
                    prompt=prompt,
                    system_prompt=system_prompt,
                    history_messages=history_messages,
                )

            rag_config = RAGAnythingConfig(
                working_dir=str(self.settings.working_dir),
                enable_image_processing=False,
                enable_table_processing=False,
                enable_equation_processing=False,
                enable_audio_processing=False,
                enable_video_processing=False,
            )

            self._rag = RAGAnything(
                config=rag_config,
                llm_model_func=_llm_complete,
                embedding_func=embedding_func,
                lightrag_kwargs={"llm_model_max_async": 1},
            )
            # We ingest structured JSONL/CSV content directly via insert_content_list,
            # so skip the external MinerU CLI check during LightRAG initialization.
            self._rag._parser_installation_checked = True
            init_res = await self._rag._ensure_lightrag_initialized()
            if isinstance(init_res, dict) and init_res.get("success") is False:
                raise RuntimeError(init_res.get("error", "LightRAG initialization failed"))
            self._initialized = True
            logger.info("RAGAnything initialized at %s", self.settings.working_dir)

    async def _call_gemini(
        self,
        prompt: str,
        system_prompt: str | None = None,
        history_messages: list[dict[str, Any]] | None = None,
        temperature: float = 0.1,
    ) -> str:
        if self._genai_client is None:
            if not self.settings.gemini_api_key:
                raise RuntimeError("GEMINI_API_KEY is not configured")
            self._genai_client = _new_gemini_client(self.settings.gemini_api_key)

        parts: list[str] = []
        if history_messages:
            for msg in history_messages[-6:]:
                role = str(msg.get("role", "user")).upper()
                content = str(msg.get("content", "")).strip()
                if content:
                    parts.append(f"{role}: {content}")
        parts.append(prompt)
        full_prompt = "\n\n".join(parts)

        config = types.GenerateContentConfig(
            system_instruction=system_prompt if system_prompt else None,
            temperature=temperature,
        )

        client = self._genai_client
        model_name = self.settings.llm_model

        def _invoke() -> str:
            response = client.models.generate_content(
                model=model_name,
                contents=full_prompt,
                config=config,
            )
            return (response.text or "").strip()

        for attempt in range(4):
            try:
                return await asyncio.to_thread(_invoke)
            except Exception as exc:
                msg = str(exc)
                if ("429" in msg or "RESOURCE_EXHAUSTED" in msg) and attempt < 3:
                    wait_s = 15 * (attempt + 1)
                    logger.warning("Gemini rate limit (429), retrying in %ds...", wait_s)
                    await asyncio.sleep(wait_s)
                    continue
                if ("503" in msg or "UNAVAILABLE" in msg) and attempt < 3:
                    wait_s = 3 * (attempt + 1)
                    logger.warning("Gemini transient 503, retrying in %ds...", wait_s)
                    await asyncio.sleep(wait_s)
                    continue
                raise
        return ""

    async def _rewrite_banglish_query(self, question: str) -> str:
        """Rewrite Banglish query into Bangla + English search keywords for retrieval."""
        augmented = expand_banglish_terms(question)
        if augmented != question or not self.settings.gemini_api_key:
            return augmented

        prompt = (
            "Rewrite this romanized Bangla (Banglish) query into a concise search query "
            "containing standard Bangla script and English agricultural/dialect terms. "
            "Do NOT answer the question. Return only the rewritten search query.\n\n"
            f"Query: {question}"
        )
        try:
            rewritten = await asyncio.wait_for(
                self._call_gemini(prompt=prompt, temperature=0.0),
                timeout=10.0,
            )
            if rewritten:
                return f"{augmented} | {normalize_bangla_nfc(rewritten)}"
        except Exception as exc:
            logger.warning("Banglish query rewrite failed, using glossary expansion: %s", exc)
        return augmented

    def _extract_sources(self, data_payload: dict[str, Any]) -> list[dict[str, Any]]:
        """Extract deduplicated source citations from LightRAG query_data output."""
        data = data_payload.get("data", data_payload)
        chunks = data.get("chunks") or []
        references = data.get("references") or []

        sources: list[dict[str, Any]] = []
        seen: set[str] = set()

        for chunk in chunks:
            if not isinstance(chunk, dict):
                continue
            content = str(chunk.get("content") or "")
            file_path = str(chunk.get("file_path") or "")
            source_type = "unknown"

            tag_match = _SOURCE_TAG_RE.search(content)
            if tag_match:
                source_type = tag_match.group(1).strip()
                if not file_path:
                    file_path = tag_match.group(2).strip()
            elif file_path.startswith("agriculture_kb"):
                source_type = "agriculture_kb"
            elif file_path.startswith("language_dataset"):
                source_type = "language_dataset"

            key = f"{source_type}:{file_path}"
            if key in seen:
                continue
            seen.add(key)

            snippet = content.replace("\n", " ").strip()[:180]
            sources.append(
                {
                    "source": source_type,
                    "file": file_path or "unknown",
                    "snippet": snippet,
                }
            )

        if not sources and references:
            for ref in references:
                if not isinstance(ref, dict):
                    continue
                fp = str(ref.get("file_path") or ref.get("reference_id") or "unknown")
                if fp in seen:
                    continue
                seen.add(fp)
                source_type = (
                    "agriculture_kb"
                    if "agriculture" in fp or "knowledge" in fp
                    else "language_dataset"
                    if "language" in fp or "BanglaDial" in fp
                    else "unknown"
                )
                sources.append({"source": source_type, "file": fp, "snippet": ""})

        return sources

    def _build_context_text(self, data_payload: dict[str, Any]) -> tuple[str, bool]:
        """Format retrieved chunks/entities into grounded context text."""
        data = data_payload.get("data", data_payload)
        chunks = data.get("chunks") or []
        entities = data.get("entities") or []
        relationships = data.get("relationships") or []

        sections: list[str] = []
        if chunks:
            chunk_lines = []
            for idx, chunk in enumerate(chunks[: self.settings.chunk_top_k], start=1):
                if isinstance(chunk, dict):
                    fp = chunk.get("file_path", "unknown")
                    content = str(chunk.get("content", "")).strip()
                    if content:
                        chunk_lines.append(f"[{idx}] ({fp}) {content}")
            if chunk_lines:
                sections.append("Document Chunks:\n" + "\n\n".join(chunk_lines))

        if entities:
            ent_lines = []
            for ent in entities[:10]:
                if isinstance(ent, dict):
                    name = ent.get("entity_name", "")
                    desc = ent.get("description", "")
                    if name and desc:
                        ent_lines.append(f"- {name}: {desc}")
            if ent_lines:
                sections.append("Knowledge Graph Entities:\n" + "\n".join(ent_lines))

        if relationships:
            rel_lines = []
            for rel in relationships[:10]:
                if isinstance(rel, dict):
                    src = rel.get("src_id", "")
                    tgt = rel.get("tgt_id", "")
                    desc = rel.get("description", "")
                    if src and tgt and desc:
                        rel_lines.append(f"- {src} -> {tgt}: {desc}")
            if rel_lines:
                sections.append("Knowledge Graph Relations:\n" + "\n".join(rel_lines))

        has_context = bool(chunks)
        return "\n\n".join(sections), has_context

    async def query(
        self,
        question: str,
        language: str | None = None,
        conversation_history: list[dict[str, str]] | None = None,
        mode: str | None = None,
    ) -> dict[str, Any]:
        """Run grounded RAG retrieval + generation for a user question."""
        await self.initialize(require_llm=True)
        assert self._rag is not None and self._rag.lightrag is not None

        cleaned_question = normalize_bangla_nfc(question)
        if not cleaned_question:
            raise ValueError("Question cannot be empty")

        detected_lang = language.strip().lower() if language else detect_language(cleaned_question)
        if detected_lang not in {"bn", "en", "banglish"}:
            detected_lang = detect_language(cleaned_question)

        search_query = cleaned_question
        if detected_lang == "banglish":
            search_query = await self._rewrite_banglish_query(cleaned_question)
        elif detected_lang == "bn":
            search_query = augment_bangla_region_terms(cleaned_question)

        query_mode = mode or self.settings.query_mode
        if query_mode not in {"local", "global", "hybrid", "naive", "mix"}:
            query_mode = self.settings.query_mode

        history = conversation_history or []
        param = QueryParam(
            mode=query_mode,  # type: ignore[arg-type]
            top_k=self.settings.top_k,
            chunk_top_k=self.settings.chunk_top_k,
            conversation_history=history,
            history_turns=len(history),
            include_references=True,
        )

        data_payload = await asyncio.wait_for(
            self._rag.lightrag.aquery_data(search_query, param=param),
            timeout=float(self.settings.request_timeout_seconds),
        )

        context_text, has_context = self._build_context_text(data_payload)
        sources = self._extract_sources(data_payload)

        if not has_context or not context_text.strip():
            return {
                "answer": _NOT_FOUND_MESSAGES[detected_lang],
                "detected_language": detected_lang,
                "normalized_query": search_query,
                "sources": [],
                "grounded": False,
            }

        lang_instruction = {
            "bn": "Reply in natural, clear Bangla script (বাংলা).",
            "en": "Reply in clear English.",
            "banglish": "Reply in romanized Bangla (Banglish) matching the user's script.",
        }[detected_lang]

        system_prompt = (
            "You are AgriSense, a strictly grounded agricultural and Bangla dialect assistant.\n"
            "Rules:\n"
            "1. Answer ONLY using facts explicitly present in the Retrieved Context below.\n"
            "2. If the Retrieved Context does NOT contain the answer to the user's question, "
            "do NOT guess or use outside knowledge. Instead, reply with exactly:\n"
            f'   "{_NOT_FOUND_MESSAGES[detected_lang]}"\n'
            "3. Do NOT fabricate crop names, chemicals, dosages, or dialect facts.\n"
            f"4. {lang_instruction}\n"
            "5. Mention the relevant source(s) briefly when answering."
        )

        user_prompt = (
            f"Retrieved Context:\n{context_text}\n\n"
            f"User Question: {cleaned_question}\n\n"
            "Grounded Answer:"
        )

        answer = await asyncio.wait_for(
            self._call_gemini(
                prompt=user_prompt,
                system_prompt=system_prompt,
                history_messages=history,
                temperature=0.1,
            ),
            timeout=float(self.settings.request_timeout_seconds),
        )

        if not answer:
            answer = _NOT_FOUND_MESSAGES[detected_lang]
            grounded = False
        else:
            not_found_marker = _NOT_FOUND_MESSAGES[detected_lang][:24]
            lower_ans = answer.lower()
            grounded = (
                not answer.startswith(not_found_marker)
                and not lower_ans.startswith("dukkhito")
                and not lower_ans.startswith("dukkito")
                and "don't have enough information" not in lower_ans
                and "do not have enough information" not in lower_ans
            )

        return {
            "answer": answer,
            "detected_language": detected_lang,
            "normalized_query": search_query,
            "sources": sources if grounded else [],
            "grounded": grounded,
        }

    def get_status(self) -> dict[str, Any]:
        """Return index health and document/chunk/entity counts from storage."""
        wd = self.settings.working_dir
        doc_count = 0
        chunk_count = 0
        entity_count = 0
        relation_count = 0

        doc_status_path = wd / "kv_store_doc_status.json"
        if doc_status_path.exists():
            try:
                data = json.loads(doc_status_path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    doc_count = len(data)
            except Exception:
                pass

        chunks_path = wd / "kv_store_text_chunks.json"
        if chunks_path.exists():
            try:
                data = json.loads(chunks_path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    chunk_count = len(data)
            except Exception:
                pass

        graph_path = wd / "graph_chunk_entity_relation.graphml"
        if graph_path.exists():
            try:
                tree = ET.parse(graph_path)
                root = tree.getroot()
                ns = {"g": "http://graphml.graphdrawing.org/xmlns"}
                entity_count = len(root.findall(".//g:node", ns))
                relation_count = len(root.findall(".//g:edge", ns))
            except Exception:
                pass

        return {
            "status": "ok" if self.is_initialized else "not_initialized",
            "index_loaded": self.is_initialized and doc_count > 0,
            "working_dir": str(wd),
            "embedding_model": self.settings.embedding_model,
            "embedding_dim": self._embedding_dim,
            "llm_model": self.settings.llm_model,
            "document_count": doc_count,
            "chunk_count": chunk_count,
            "entity_count": entity_count,
            "relation_count": relation_count,
        }


_service_singleton: RagService | None = None


def get_rag_service() -> RagService:
    global _service_singleton
    if _service_singleton is None:
        _service_singleton = RagService()
    return _service_singleton
