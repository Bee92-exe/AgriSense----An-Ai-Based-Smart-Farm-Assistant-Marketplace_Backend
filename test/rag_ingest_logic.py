"""Regression checks for the RAG ingest fixes.

Run with the standard library only:

    python test/rag_ingest_logic.py

The heavy RAG/LLM dependencies are stubbed: these checks cover the part that
decides which records reach retrieval, and when the manifest may be updated.
"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

# Importing rag.ingest pulls in raganything, sentence-transformers and the
# Gemini client. None of them is needed for the loader and manifest logic.
config_stub = types.ModuleType("rag.config")
config_stub.RagSettings = type("RagSettings", (), {})
config_stub.load_settings = lambda: config_stub.RagSettings()
service_stub = types.ModuleType("rag.service")


class _RagServiceStub:
    _rag = None

    def __init__(self, settings: object | None = None) -> None:
        pass

    async def initialize(self, require_llm: bool = True) -> None:
        pass


service_stub.RagService = _RagServiceStub
sys.modules.setdefault("rag.config", config_stub)
sys.modules.setdefault("rag.service", service_stub)

from rag import ingest  # noqa: E402
from rag.text_utils import record_fingerprint  # noqa: E402


def test_fingerprint_keeps_attribution() -> None:
    common = dict(
        chunk_id="A",
        crop_en="Rice",
        crop_bn="ধান",
        disease_en="",
        disease_bn="",
        reference="source-1",
        text="Irrigate once after sowing.",
    )
    assert record_fingerprint(**common) == record_fingerprint(**common)
    for field, value in (
        ("chunk_id", "B"),
        ("crop_en", "Wheat"),
        ("crop_bn", "গম"),
        ("disease_en", "blight"),
        ("reference", "source-2"),
    ):
        changed = dict(common, **{field: value})
        assert record_fingerprint(**changed) != record_fingerprint(**common), field


def test_same_text_for_two_crops_keeps_both() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "chunks.jsonl"
        record = {
            "chunk_id": "A",
            "crop_en": "Rice",
            "crop_bn": "ধান",
            "disease_en": "",
            "disease_bn": "",
            "text": "Irrigate once after sowing.",
            "metadata": {"sources": ["source-1"]},
        }
        wheat = dict(record, chunk_id="B", crop_en="Wheat", crop_bn="গম")
        path.write_text(
            "\n".join(json.dumps(r, ensure_ascii=False) for r in (record, wheat, record)),
            encoding="utf-8",
        )
        docs = ingest.load_agriculture_documents(path)

    assert len(docs) == 1
    text = docs[0]["text"]
    assert "Crop: ধান (Rice)" in text
    assert "Crop: গম (Wheat)" in text
    assert text.count("ID: A") == 1, "an exact duplicate must still be dropped"


def _settings(tmp: Path, text: str) -> types.SimpleNamespace:
    (tmp / "chunks.jsonl").write_text(
        json.dumps(
            {
                "chunk_id": "A",
                "crop_en": "Rice",
                "crop_bn": "ধান",
                "text": text,
                "metadata": {"sources": ["source-1"]},
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (tmp / "lexicon.json").write_text('{"regions": {}}', encoding="utf-8")
    (tmp / "dialect.csv").write_text("Language,Sentence\n", encoding="utf-8")
    return types.SimpleNamespace(
        working_dir=tmp,
        agri_chunks_path=tmp / "chunks.jsonl",
        dialect_lexicon_path=tmp / "lexicon.json",
        bangladial_csv_path=tmp / "dialect.csv",
    )


def test_changed_document_is_deleted_before_reinsertion() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        events: list[tuple[str, str]] = []
        fail_insert = False

        class FakeLightRAG:
            async def adelete_by_doc_id(self, doc_id: str) -> types.SimpleNamespace:
                events.append(("delete", doc_id))
                return types.SimpleNamespace(status="success", message="")

        class FakeRAG:
            lightrag = FakeLightRAG()

            async def insert_content_list(self, **kwargs: object) -> None:
                if fail_insert:
                    raise RuntimeError("index write failed")
                events.append(("insert", str(kwargs["doc_id"])))

        class FakeService:
            _rag = FakeRAG()

            async def initialize(self, require_llm: bool = True) -> None:
                pass

            def get_status(self) -> dict[str, str]:
                return {}

        original_service = ingest.RagService
        ingest.RagService = lambda settings: FakeService()

        async def scenario() -> None:
            nonlocal fail_insert
            cfg = _settings(root, "old advice")
            first = await ingest.run_ingest(settings=cfg)
            assert first["indexed"] == 1
            assert events == [("delete", "agri_batch_rice"), ("insert", "agri_batch_rice")]

            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            old_hash = manifest["agri_batch_rice"]

            events.clear()
            cfg = _settings(root, "new advice")
            second = await ingest.run_ingest(settings=cfg)
            assert second["indexed"] == 1
            assert events == [("delete", "agri_batch_rice"), ("insert", "agri_batch_rice")]
            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            assert manifest["agri_batch_rice"] != old_hash

            # A failed replacement must not advance the manifest: the next run
            # has to try again instead of skipping the stale document.
            events.clear()
            cfg = _settings(root, "advice that fails to index")
            fail_insert = True
            failed = await ingest.run_ingest(settings=cfg)
            assert failed["failed"] == 1
            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            assert manifest["agri_batch_rice"] != ingest._sha256("advice that fails to index")

        try:
            asyncio.run(scenario())
        finally:
            ingest.RagService = original_service


if __name__ == "__main__":
    test_fingerprint_keeps_attribution()
    test_same_text_for_two_crops_keeps_both()
    test_changed_document_is_deleted_before_reinsertion()
    print("rag ingest logic: 3 checks passed")
