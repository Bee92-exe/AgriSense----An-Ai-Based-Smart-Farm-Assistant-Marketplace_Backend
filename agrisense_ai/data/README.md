# AgriSense Unified Knowledge Base

Compiled on: 2026-11-05
Directory: `Backend/agrisense_ai/data`

## Overview
This directory contains the authoritative agricultural knowledge base for AgriSense, merged from:
1. `raw/rag_chunks.jsonl`, `raw/diseases.csv`, `raw/treatments.csv`, `raw/sources.csv` (BRRI / BARI / NATP-II Ministry of Agriculture)
2. `raw/agrisense-bangladesh-disease-protocols.json` (DAE / BAMIS / AIS official portal advisories)

## Files
- `agrisense_knowledge_base.json`: Hierarchical catalog of all 48 crop disease entities with verified cultural, biological, and chemical measures.
- `agrisense_knowledge_chunks.jsonl`: 48 pre-formatted, grounded chunks ready for vector embedding via Gemini (`text-embedding-004`) or pgvector.
- `crop_advice_dataset.json`: 25 crops for the farmer recommendation pipeline (see below).
- `raw/`: Untouched, original dataset files for provenance and auditability.

## Crop-advice corpus (`crop_advice_dataset.json`)

Compiled 2026-12-06 for `POST /api/crops/recommend`. One entry per crop with its
Bangla and English names, a Commons photo, a farmer-facing description, sowing
and harvest windows, water needs, expected yield, the main risks, the districts
it is grown in, and the soils and seasons it fits.

`npm run seed:crop-advice` expands each entry into one chunk per
**(crop, soil, season)** — 81 rows — embeds them with `gemini-embedding-2` (768
dimensions), and upserts them into `crop_advice_chunks`. Re-running is cheap: a
chunk whose text has not changed keeps its embedding, so editing one crop costs
one API call. `--force` re-embeds everything, for when the embedding model
changes.

The pipeline filters on the exact soil and season pair — that is the recall
step and it is complete, not a top-N guess — then ranks the survivors by cosine
similarity and asks Gemini to pick three and write a Bangla reason for each.
The model never supplies a name, a photo or a yield: those come from the row.

Coverage is enforced, not hoped for: `loadCropAdviceDataset()` throws unless
every one of the 15 soil × season pairs offers at least three crops, so the
screen can always fill its three cards.

Photos are Wikimedia Commons files, linked by `Special:FilePath` at 640px, and
every URL was verified to return `200` with an image content type. Each entry
keeps the Commons file page in `image_source_url` and the credit in
`image_credit`; the app shows that credit under the results.

## Crops Covered
Rice (ধান), Wheat (গম), Potato (আলু), Tomato (টমেটো), Maize (ভুট্টা), Jute (পাট), Lentil (মসুর), Mustard (সরিষা), Chilli (মরিচ), Brinjal (বেগুন), Cucurbits (কুমড়া জাতীয় সবজি), Mango (আম).
