"""Idempotent ingestion CLI for Agriculture KB and BanglaDial language datasets."""

from __future__ import annotations

import argparse
import asyncio
import csv
import hashlib
import json
import logging
from pathlib import Path
from typing import Any

from .config import RagSettings, load_settings
from .service import RagService
from .text_utils import normalize_bangla_nfc, record_fingerprint

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("agrisense.rag.ingest")


#: Marks a document whose index entry is being, or has been, destroyed.
#:
#: It replaces the completion hash rather than removing the key. The hash must
#: never match a document again (so the document is retried), but the ID must
#: stay in the manifest, because it is the only inventory of what is indexed:
#: a regrouped dataset cannot otherwise discover an orphaned batch to retire.
_PENDING = ""


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def load_agriculture_documents(path: Path) -> list[dict[str, str]]:
    """Load, NFC-normalize, deduplicate, and group agriculture chunks by crop."""
    if not path.exists():
        raise FileNotFoundError(f"Agriculture knowledge file not found: {path}")

    grouped: dict[str, list[str]] = {}
    seen_hashes: set[str] = set()
    raw_count = 0

    with path.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            line = raw_line.strip()
            if not line:
                continue
            record = json.loads(line)
            chunk_id = normalize_bangla_nfc(str(record.get("chunk_id") or f"AGRI_{line_no}"))
            crop_en = normalize_bangla_nfc(str(record.get("crop_en") or "General"))
            crop_bn = normalize_bangla_nfc(str(record.get("crop_bn") or ""))
            disease_en = normalize_bangla_nfc(str(record.get("disease_en") or ""))
            disease_bn = normalize_bangla_nfc(str(record.get("disease_bn") or ""))
            text = normalize_bangla_nfc(str(record.get("text") or ""))
            if not text:
                continue

            meta = record.get("metadata") or {}
            sources = meta.get("sources") or []
            ref_str = "; ".join(normalize_bangla_nfc(str(s)) for s in sources if s)

            content_hash = record_fingerprint(
                chunk_id=chunk_id,
                crop_en=crop_en,
                crop_bn=crop_bn,
                disease_en=disease_en,
                disease_bn=disease_bn,
                reference=ref_str,
                text=text,
            )
            if content_hash in seen_hashes:
                continue
            seen_hashes.add(content_hash)
            raw_count += 1

            entry = (
                f"[Source: agriculture_kb | File: {path.name} | ID: {chunk_id} | "
                f"Crop: {crop_bn} ({crop_en}) | Disease: {disease_bn} ({disease_en})"
                + (f" | Reference: {ref_str}" if ref_str else "")
                + f"]\n{text}"
            )
            crop_key = crop_en.lower().replace(" ", "_") or "general"
            grouped.setdefault(crop_key, []).append(entry)

    # Batch crops into ~6 balanced documents so LightRAG extracts rich graphs without
    # exhausting free-tier daily LLM quotas on tiny per-row calls.
    docs: list[dict[str, str]] = []
    items = list(grouped.items())
    batch_size = 2
    for idx in range(0, len(items), batch_size):
        batch = items[idx : idx + batch_size]
        crop_names = "_".join(name for name, _ in batch)
        combined_text = "\n\n---\n\n".join(entry for _, entries in batch for entry in entries)
        docs.append(
            {
                "doc_id": f"agri_batch_{crop_names}",
                "file_path": f"agriculture_kb/{path.name}#{crop_names}",
                "text": combined_text,
                "source": "agriculture_kb",
                "chunk_records": str(sum(len(entries) for _, entries in batch)),
            }
        )
    logger.info("Prepared %d agriculture chunks into %d grouped documents", raw_count, len(docs))
    return docs


def load_language_documents(
    lexicon_path: Path,
    csv_path: Path,
    max_samples_per_region: int = 25,
) -> list[dict[str, str]]:
    """Build structured regional dialect documents from dialect_lexicon.json and BanglaDial.csv."""
    if not lexicon_path.exists():
        raise FileNotFoundError(f"Dialect lexicon file not found: {lexicon_path}")
    if not csv_path.exists():
        raise FileNotFoundError(f"Language CSV file not found: {csv_path}")

    lexicon_data = json.loads(lexicon_path.read_text(encoding="utf-8"))
    regions_lexicon: dict[str, list[dict[str, Any]]] = lexicon_data.get("regions") or {}

    # Collect cleaned, deduplicated representative sentences per region from BanglaDial.csv.
    samples_by_region: dict[str, list[str]] = {}
    seen_sentences: dict[str, set[str]] = {}
    total_rows_by_region: dict[str, int] = {}

    with csv_path.open("r", encoding="utf-8", newline="") as fh:
        reader = csv.DictReader(fh)
        for row in reader:
            region = normalize_bangla_nfc(str(row.get("Language") or ""))
            sentence = normalize_bangla_nfc(str(row.get("Sentence") or ""))
            if not region or not sentence or len(sentence) < 4:
                continue
            total_rows_by_region[region] = total_rows_by_region.get(region, 0) + 1
            seen = seen_sentences.setdefault(region, set())
            if sentence in seen:
                continue
            seen.add(sentence)
            bucket = samples_by_region.setdefault(region, [])
            if len(bucket) < max_samples_per_region:
                bucket.append(sentence)

    all_regions = sorted(set(regions_lexicon.keys()) | set(samples_by_region.keys()))
    region_blocks: list[str] = []

    for region in all_regions:
        lex_entries = regions_lexicon.get(region, [])[:25]
        top_words = ", ".join(
            f"{normalize_bangla_nfc(str(item.get('word', '')))} (count={item.get('count', 0)})"
            for item in lex_entries
            if item.get("word")
        )
        sample_sentences = samples_by_region.get(region, [])
        samples_block = "\n".join(f"- {s}" for s in sample_sentences)
        row_count = total_rows_by_region.get(region, 0)

        region_blocks.append(
            f"[Source: language_dataset | File: {csv_path.name} | Region: {region}]\n"
            f"Bengali Regional Dialect Profile: {region}\n"
            f"Dataset: BanglaDial ({row_count} sentences for {region}; regional Bangla dialect corpus).\n"
            f"Distinctive regional vocabulary from {lexicon_path.name}: {top_words}\n"
            f"Representative cleaned sentences in {region} dialect:\n{samples_block}"
        )

    docs: list[dict[str, str]] = []
    batch_size = 4
    for idx in range(0, len(region_blocks), batch_size):
        batch = region_blocks[idx : idx + batch_size]
        batch_regions = "_".join(all_regions[idx : idx + batch_size])
        docs.append(
            {
                "doc_id": f"lang_batch_{idx // batch_size + 1}",
                "file_path": f"language_dataset/{csv_path.name}#{batch_regions}",
                "text": "\n\n---\n\n".join(batch),
                "source": "language_dataset",
            }
        )
    logger.info("Prepared %d dialect regions into %d grouped documents", len(all_regions), len(docs))
    return docs


async def _replace_indexed_document(service: RagService, doc_id: str) -> None:
    """Drop an old index entry before re-inserting the same ID with new text.

    RAG-Anything's content-list insert treats a known document as a duplicate,
    so a changed crop batch would otherwise keep its old chunks in retrieval
    while the manifest claimed the new text was indexed. A fresh ID is not an
    option either: the old chunks would still be searchable.
    """
    assert service._rag is not None
    lightrag = getattr(service._rag, "lightrag", None)
    if lightrag is None:
        raise RuntimeError("RAG-Anything has no LightRAG instance to replace a document")
    result = await lightrag.adelete_by_doc_id(doc_id)
    status = getattr(result, "status", "")
    if status not in ("success", "not_found"):
        message = getattr(result, "message", "")
        raise RuntimeError(f"deleting {doc_id} failed ({status}): {message}")
    logger.debug("Cleared previous index entry for %s (%s)", doc_id, status)


async def run_ingest(
    settings: RagSettings | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Ingest agriculture and language datasets into RAGAnything idempotently."""
    cfg = settings or load_settings()
    service = RagService(cfg)
    await service.initialize(require_llm=True)
    assert service._rag is not None

    manifest_path = cfg.working_dir / "ingest_manifest.json"

    # Loaded even under --force. The skip decision ignores it in that mode, but
    # the IDs it remembers are the only record of what an earlier run indexed,
    # and a retired batch can only be deleted if we still know its name.
    manifest: dict[str, str] = {}
    if manifest_path.exists():
        try:
            loaded = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                manifest = {str(k): str(v) for k, v in loaded.items()}
        except Exception:
            manifest = {}

    agri_docs = load_agriculture_documents(cfg.agri_chunks_path)
    lang_docs = load_language_documents(cfg.dialect_lexicon_path, cfg.bangladial_csv_path)
    all_docs = agri_docs + lang_docs
    current_ids = {doc["doc_id"] for doc in all_docs}

    indexed = 0
    skipped = 0
    failed = 0
    retired = 0

    def _write_manifest() -> None:
        manifest_path.write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    # Documents are batched (four regions or crops per document), so adding a
    # crop can *shrink* the batch count. The surplus ID is not in `all_docs`
    # any more, which means the loop below never reaches it: it would stay in
    # the index, answering queries with advice no dataset still contains.
    for doc_id in sorted(set(manifest) - current_ids):
        # Persisted before the delete, per document. If the process stops part
        # way through the list, everything already retired stays marked on disk
        # — a hash left behind would match a restored dataset and skip a
        # document whose index entry is gone.
        manifest[doc_id] = _PENDING
        _write_manifest()
        try:
            await _replace_indexed_document(service, doc_id)
            manifest.pop(doc_id, None)
            retired += 1
            logger.info("Removed retired document %s", doc_id)
        except Exception as exc:
            # The marker stays, so the next run retries the retirement instead
            # of losing track of an entry that is still searchable.
            failed += 1
            logger.error("Failed to remove retired document %s: %s", doc_id, exc)

    # Which documents need (re)indexing, decided before anything is destroyed.
    skip_ids = set() if force else {
        doc["doc_id"]
        for doc in all_docs
        if manifest.get(doc["doc_id"]) == _sha256(doc["text"])
    }
    pending_ids = [doc["doc_id"] for doc in all_docs if doc["doc_id"] not in skip_ids]
    skipped = len(all_docs) - len(pending_ids)

    # Invalidate before deleting, and persist it now. The delete is destructive
    # and the insert after it can fail; a manifest still claiming the old text
    # was indexed would let a restored dataset match that hash and skip the
    # document — indexed nowhere, searchable never.
    #
    # The ID stays, marked `_PENDING`, rather than being removed: it is the only
    # record of what the index holds, and dropping it would leave an orphan that
    # a regrouped dataset can never name again.
    if pending_ids:
        for doc_id in pending_ids:
            manifest[doc_id] = _PENDING
        _write_manifest()

    for idx, doc in enumerate(all_docs, start=1):
        doc_id = doc["doc_id"]
        if doc_id in skip_ids:
            continue

        try:
            await _replace_indexed_document(service, doc_id)
            await service._rag.insert_content_list(
                content_list=[{"type": "text", "text": doc["text"], "page_idx": 0}],
                file_path=doc["file_path"],
                doc_id=doc_id,
                display_stats=False,
            )
            # Recorded only now, because only now is it true.
            manifest[doc_id] = _sha256(doc["text"])
            indexed += 1
            if indexed % 10 == 0 or idx == len(all_docs):
                logger.info(
                    "Progress %d/%d (indexed=%d, skipped=%d, failed=%d)",
                    idx,
                    len(all_docs),
                    indexed,
                    skipped,
                    failed,
                )
        except Exception as exc:
            failed += 1
            logger.error("Failed to ingest %s: %s", doc_id, exc)

    _write_manifest()

    status = service.get_status()
    return {
        "agriculture_docs": len(agri_docs),
        "language_docs": len(lang_docs),
        "total_docs": len(all_docs),
        "indexed": indexed,
        "skipped": skipped,
        "failed": failed,
        "retired": retired,
        "storage_status": status,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Ingest AgriSense datasets into RAG-Anything")
    parser.add_argument(
        "--force",
        action="store_true",
        help="Re-index all documents even if already present in ingest_manifest.json",
    )
    args = parser.parse_args()
    summary = asyncio.run(run_ingest(force=args.force))
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
