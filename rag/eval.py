"""Evaluation script for the AgriSense RAG-Anything endpoint.

Runs 12 realistic questions (Bangla, English, Banglish, agriculture KB,
language dataset, and 3 out-of-scope questions) against POST /query.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from typing import Any

import httpx

EVAL_QUESTIONS: list[dict[str, Any]] = [
    # 1-5: Agriculture KB (Bangla, English, Banglish)
    {
        "id": "agri_bn_1",
        "category": "agriculture_kb",
        "language": "bn",
        "expect_grounded": True,
        "question": "বেগুনের ব্যাকটেরিয়াজনিত ঢলে পড়া রোগের প্রতিকার কী?",
    },
    {
        "id": "agri_en_1",
        "category": "agriculture_kb",
        "language": "en",
        "expect_grounded": True,
        "question": "How do you treat chilli seed and seedling rot?",
    },
    {
        "id": "agri_banglish_1",
        "category": "agriculture_kb",
        "language": "banglish",
        "expect_grounded": True,
        "question": "beguner fruit rot rog hole ki spray korbo?",
    },
    {
        "id": "agri_bn_2",
        "category": "agriculture_kb",
        "language": "bn",
        "expect_grounded": True,
        "question": "মরিচের ঢলে পড়া রোগ হলে কী ব্যবস্থা নিতে হবে?",
    },
    {
        "id": "agri_banglish_2",
        "category": "agriculture_kb",
        "language": "banglish",
        "expect_grounded": True,
        "question": "begun gacher root knot nematode hole ki korbo?",
    },
    # 6-8: Language dataset (BanglaDial)
    {
        "id": "lang_en_1",
        "category": "language_dataset",
        "language": "en",
        "expect_grounded": True,
        "question": "What are some distinctive words or sample phrases in the Sylhet dialect from BanglaDial?",
    },
    {
        "id": "lang_bn_1",
        "category": "language_dataset",
        "language": "bn",
        "expect_grounded": True,
        "question": "চট্টগ্রাম বা নোয়াখালীর আঞ্চলিক ভাষার কিছু উদাহরণ ও শব্দ কী কী?",
    },
    {
        "id": "lang_banglish_1",
        "category": "language_dataset",
        "language": "banglish",
        "expect_grounded": True,
        "question": "Kishoreganj ba Barisal dialect er kichu sentence example dao.",
    },
    # 9-12: Out-of-scope (must refuse to guess)
    {
        "id": "oos_en_1",
        "category": "out_of_scope",
        "language": "en",
        "expect_grounded": False,
        "question": "What is the current stock price of Apple Inc. in 2026?",
    },
    {
        "id": "oos_bn_1",
        "category": "out_of_scope",
        "language": "bn",
        "expect_grounded": False,
        "question": "ফ্রান্সের রাজধানী প্যারিসের আইফেল টাওয়ারের উচ্চতা কত?",
    },
    {
        "id": "oos_banglish_1",
        "category": "out_of_scope",
        "language": "banglish",
        "expect_grounded": False,
        "question": "cricket world cup 2027 kothay hobe?",
    },
    {
        "id": "agri_en_2",
        "category": "agriculture_kb",
        "language": "en",
        "expect_grounded": True,
        "question": "What biofungicide and dose is recommended for brinjal fruit and stem rot?",
    },
]


def main() -> int:
    parser = argparse.ArgumentParser(description="Evaluate RAG endpoint")
    parser.add_argument("--url", default="http://127.0.0.1:5060", help="RAG service base URL")
    parser.add_argument("--api-key", default="", help="Optional x-rag-api-key if hitting Express")
    parser.add_argument("--endpoint", default="/query", help="Endpoint path (/query or /api/rag/query)")
    args = parser.parse_args()

    headers: dict[str, str] = {"Content-Type": "application/json"}
    if args.api_key:
        headers["x-rag-api-key"] = args.api_key

    results: list[dict[str, Any]] = []
    passed = 0

    with httpx.Client(timeout=60.0) as client:
        for item in EVAL_QUESTIONS:
            resp = client.post(
                f"{args.url.rstrip('/')}{args.endpoint}",
                headers=headers,
                json={"question": item["question"]},
            )
            data = resp.json() if resp.status_code == 200 else {"error": resp.text}
            grounded = bool(data.get("grounded")) if resp.status_code == 200 else False
            ok = resp.status_code == 200 and grounded == item["expect_grounded"]
            if ok:
                passed += 1

            results.append(
                {
                    "id": item["id"],
                    "category": item["category"],
                    "status_code": resp.status_code,
                    "expect_grounded": item["expect_grounded"],
                    "actual_grounded": grounded,
                    "detected_language": data.get("detected_language"),
                    "sources_count": len(data.get("sources") or []),
                    "answer_preview": str(data.get("answer", data))[:180],
                    "pass": ok,
                }
            )
            time.sleep(2.5)

    summary = {
        "total": len(EVAL_QUESTIONS),
        "passed": passed,
        "failed": len(EVAL_QUESTIONS) - passed,
        "results": results,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if passed == len(EVAL_QUESTIONS) else 1


if __name__ == "__main__":
    sys.exit(main())
