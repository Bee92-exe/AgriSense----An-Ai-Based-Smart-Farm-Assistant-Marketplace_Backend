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
            # A failed replacement must not leave the manifest claiming the
            # document is indexed. The entry is dropped before the destructive
            # delete and only restored after a successful insert, so a run that
            # dies in between retries instead of skipping.
            #
            # Compare against the *manifest* hash, not `_sha256` of the raw
            # advice: run_ingest hashes the formatted document, so the old
            # assertion held even when the wrong value was recorded.
            good_hash = manifest["agri_batch_rice"]
            events.clear()
            cfg = _settings(root, "advice that fails to index")
            fail_insert = True
            failed = await ingest.run_ingest(settings=cfg)
            assert failed["failed"] == 1
            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            # The hash must no longer claim the document is indexed...
            assert manifest.get("agri_batch_rice") != good_hash
            assert manifest.get("agri_batch_rice") == "", manifest
            # ...but the ID must survive: it is the only record that an index
            # entry exists, and a regrouped dataset could not otherwise retire it.
            assert "agri_batch_rice" in manifest, (
                "dropping the ID loses the retirement inventory"
            )

            # And the next run must actually try again rather than skip it.
            fail_insert = False
            events.clear()
            recovered = await ingest.run_ingest(settings=cfg)
            assert recovered["indexed"] == 1
            assert events == [("delete", "agri_batch_rice"), ("insert", "agri_batch_rice")]

        try:
            asyncio.run(scenario())
        finally:
            ingest.RagService = original_service


def test_retired_batch_is_removed_when_grouping_shrinks() -> None:
    """A batch ID that the current dataset no longer produces must be dropped.

    Crops group two at a time and the document ID is built from the crop names,
    so changing the crop list renames the batches. The loop only visits current
    documents; without an explicit reconciliation the old IDs stay indexed and
    keep answering queries with advice nothing in the dataset still says.
    """
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        events: list[tuple[str, str]] = []

        class FakeLightRAG:
            async def adelete_by_doc_id(self, doc_id: str) -> types.SimpleNamespace:
                events.append(("delete", doc_id))
                return types.SimpleNamespace(status="success", message="")

        class FakeRAG:
            lightrag = FakeLightRAG()

            async def insert_content_list(self, **kwargs: object) -> None:
                events.append(("insert", str(kwargs["doc_id"])))

        class FakeService:
            _rag = FakeRAG()

            async def initialize(self, require_llm: bool = True) -> None:
                pass

            def get_status(self) -> dict[str, str]:
                return {}

        original_service = ingest.RagService
        ingest.RagService = lambda settings: FakeService()

        def write_chunks(crops: list[tuple[str, str]]) -> types.SimpleNamespace:
            (root / "chunks.jsonl").write_text(
                "\n".join(
                    json.dumps(
                        {
                            "chunk_id": f"CH-{index}",
                            "crop_en": crop_en,
                            "crop_bn": crop_bn,
                            "text": f"Advice for {crop_en}.",
                            "metadata": {"sources": [f"source-{index}"]},
                        },
                        ensure_ascii=False,
                    )
                    for index, (crop_en, crop_bn) in enumerate(crops)
                ),
                encoding="utf-8",
            )
            (root / "lexicon.json").write_text('{"regions": {}}', encoding="utf-8")
            (root / "dialect.csv").write_text("Language,Sentence\n", encoding="utf-8")
            return types.SimpleNamespace(
                working_dir=root,
                agri_chunks_path=root / "chunks.jsonl",
                dialect_lexicon_path=root / "lexicon.json",
                bangladial_csv_path=root / "dialect.csv",
            )

        async def scenario() -> None:
            cfg = write_chunks(
                [
                    ("Rice", "ধান"),
                    ("Wheat", "গম"),
                    ("Potato", "আলু"),
                    ("Tomato", "টমেটো"),
                    ("Maize", "ভুট্টা"),
                    ("Jute", "পাট"),
                ]
            )
            first = await ingest.run_ingest(settings=cfg)
            assert first["agriculture_docs"] == 3, first
            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            assert set(manifest) == {
                "agri_batch_rice_wheat",
                "agri_batch_potato_tomato",
                "agri_batch_maize_jute",
            }, manifest

            events.clear()
            cfg = write_chunks([("Rice", "ধান"), ("Wheat", "গম"), ("Potato", "আলু")])
            second = await ingest.run_ingest(settings=cfg)
            assert second["agriculture_docs"] == 2, second
            assert second["retired"] == 2, second
            # The two batches the dataset no longer produces are deleted from the
            # index, not merely forgotten in the manifest.
            assert ("delete", "agri_batch_potato_tomato") in events, events
            assert ("delete", "agri_batch_maize_jute") in events, events
            # The surviving batch is untouched because its text did not change.
            assert ("delete", "agri_batch_rice_wheat") not in events, events

            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            assert set(manifest) == {"agri_batch_rice_wheat", "agri_batch_potato"}, manifest

        try:
            asyncio.run(scenario())
        finally:
            ingest.RagService = original_service


def test_failed_retirement_stays_retryable() -> None:
    """A retirement that fails must keep its ID and its marker.

    If the marker were dropped, the entry would still be searchable and the
    manifest would no longer know it exists — so nothing could ever retire it.
    """
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        events: list[tuple[str, str]] = []
        fail_delete = False

        class FakeLightRAG:
            async def adelete_by_doc_id(self, doc_id: str) -> types.SimpleNamespace:
                if fail_delete and doc_id == "agri_batch_rice_wheat":
                    raise RuntimeError("delete failed")
                events.append(("delete", doc_id))
                return types.SimpleNamespace(status="success", message="")

        class FakeRAG:
            lightrag = FakeLightRAG()

            async def insert_content_list(self, **kwargs: object) -> None:
                events.append(("insert", str(kwargs["doc_id"])))

        class FakeService:
            _rag = FakeRAG()

            async def initialize(self, require_llm: bool = True) -> None:
                pass

            def get_status(self) -> dict[str, str]:
                return {}

        original_service = ingest.RagService
        ingest.RagService = lambda settings: FakeService()

        def write_chunks(crops: list[tuple[str, str]]) -> types.SimpleNamespace:
            (root / "chunks.jsonl").write_text(
                "\n".join(
                    json.dumps(
                        {
                            "chunk_id": f"CH-{index}",
                            "crop_en": crop_en,
                            "crop_bn": crop_bn,
                            "text": f"Advice for {crop_en}.",
                            "metadata": {"sources": [f"source-{index}"]},
                        },
                        ensure_ascii=False,
                    )
                    for index, (crop_en, crop_bn) in enumerate(crops)
                ),
                encoding="utf-8",
            )
            (root / "lexicon.json").write_text('{"regions": {}}', encoding="utf-8")
            (root / "dialect.csv").write_text("Language,Sentence\n", encoding="utf-8")
            return types.SimpleNamespace(
                working_dir=root,
                agri_chunks_path=root / "chunks.jsonl",
                dialect_lexicon_path=root / "lexicon.json",
                bangladial_csv_path=root / "dialect.csv",
            )

        async def scenario() -> None:
            nonlocal fail_delete
            cfg = write_chunks([("Rice", "ধান"), ("Wheat", "গম")])
            await ingest.run_ingest(settings=cfg)
            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            assert "agri_batch_rice_wheat" in manifest

            # The dataset drops that batch, and the delete fails.
            events.clear()
            fail_delete = True
            cfg = write_chunks([("Potato", "আলু"), ("Tomato", "টমেটো")])
            attempt = await ingest.run_ingest(settings=cfg)
            assert attempt["retired"] == 0
            assert attempt["failed"] == 1
            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            assert "agri_batch_rice_wheat" in manifest, (
                "a failed retirement must keep the ID so it can be retried"
            )
            assert manifest["agri_batch_rice_wheat"] == "", manifest

            # Next run retries and clears it.
            events.clear()
            fail_delete = False
            retried = await ingest.run_ingest(settings=cfg)
            assert retried["retired"] == 1, retried
            assert ("delete", "agri_batch_rice_wheat") in events, events
            manifest = json.loads((root / "ingest_manifest.json").read_text(encoding="utf-8"))
            assert "agri_batch_rice_wheat" not in manifest, manifest

        try:
            asyncio.run(scenario())
        finally:
            ingest.RagService = original_service


if __name__ == "__main__":
    test_fingerprint_keeps_attribution()
    test_same_text_for_two_crops_keeps_both()
    test_changed_document_is_deleted_before_reinsertion()
    test_retired_batch_is_removed_when_grouping_shrinks()
    test_failed_retirement_stays_retryable()
    print("rag ingest logic: 5 checks passed")
