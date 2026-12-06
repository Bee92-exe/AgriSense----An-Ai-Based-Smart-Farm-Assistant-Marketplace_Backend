import {
  corpusPromptCatalog,
  findCropMentionedIn,
  findDiseaseMentionedIn,
  loadCorpus,
  resolveCrop,
  resolveDiseaseId,
} from './rag/corpus';
import { generateContent, requireGeminiKey, stripJsonFence } from './rag/gemini';
import { searchKnowledge } from './rag/retrieval';
import type { DiagnosisStatus, ImageQuality, KnowledgeEntity, KnowledgeMatch } from './rag/types';

export { getEmbedding } from './rag/gemini';
export { searchKnowledge } from './rag/retrieval';
export type { KnowledgeMatch } from './rag/types';

export interface DiagnosisResult {
  /** How the pipeline finished. Anything but HEALTHY/DIAGNOSED is not an answer. */
  status: DiagnosisStatus;
  crop_en: string;
  crop_bn: string;
  disease_id?: string;
  disease_name: string;
  disease_name_en: string;
  is_healthy: boolean;
  confidence: number;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  symptoms_bn?: string;
  treatment_steps: string[];
  treatment_steps_en?: string[];
  organic_treatment?: string[];
  chemical_treatment?: string[];
  precautions?: string[];
  matched_protocol_id?: string;
  sources?: string[];
  active_ingredients?: string[];
  regulatory_warnings?: string[];
  is_grounded_rag: boolean;
  rejection_reason?: string;
  image_quality?: ImageQuality;
}

/** A photo that is not a crop leaf is not a diagnosis; it must say so. */
const NOT_A_CROP_LEAF_BN = 'ফসলের পাতা শনাক্ত হয়নি';
const NOT_A_CROP_LEAF_EN = 'Not a crop leaf';
const HEALTHY_LEAF_BN = 'সুস্থ পাতা';

function clampPercent(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.min(100, numeric));
}

function normalizeSeverity(value: unknown): 'LOW' | 'MEDIUM' | 'HIGH' {
  const cleaned = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return cleaned === 'LOW' || cleaned === 'MEDIUM' || cleaned === 'HIGH'
    ? cleaned
    : 'MEDIUM';
}

function normalizeQuality(value: unknown): ImageQuality {
  const cleaned = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return cleaned === 'BLURRY' || cleaned === 'DARK' || cleaned === 'TOO_FAR'
    ? cleaned
    : 'GOOD';
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

interface VisionVerdict {
  is_crop_leaf: boolean;
  is_healthy: boolean;
  rejection_reason: string;
  crop_id: string;
  disease_id: string;
  confidence: number;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  symptoms_bn: string;
  image_quality: ImageQuality;
}

/**
 * Validates the vision JSON instead of trusting it: a missing boolean is false,
 * an unreadable figure is 0 confidence. A malformed answer must never become a
 * confident diagnosis.
 */
function readVisionVerdict(raw: string): VisionVerdict {
  const parsed: unknown = JSON.parse(stripJsonFence(raw));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Vision response was not a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  const asText = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  return {
    is_crop_leaf: record.is_crop_leaf === true,
    is_healthy: record.is_healthy === true,
    rejection_reason: asText(record.rejection_reason),
    crop_id: asText(record.crop_id),
    disease_id: asText(record.disease_id),
    confidence: clampPercent(record.confidence),
    severity: normalizeSeverity(record.severity),
    symptoms_bn: asText(record.symptoms_bn),
    image_quality: normalizeQuality(record.image_quality),
  };
}

/** Verbatim corpus steps, used when the synthesis model cannot be used. */
function stepsFromCorpus(entity: KnowledgeEntity | undefined): string[] {
  if (!entity) return [];
  return entity.measures.map((measure, index) => {
    const description = (measure.description_bn || measure.description_en).trim();
    const dose = measure.dose ? ` (মাত্রা: ${measure.dose})` : '';
    const timing = measure.timing ? ` — সময়: ${measure.timing}` : '';
    return `ধাপ ${index + 1}: ${description}${dose}${timing}`;
  });
}

function stepsFromCorpusEn(entity: KnowledgeEntity | undefined): string[] {
  if (!entity) return [];
  return entity.measures.map((measure, index) => {
    const description = measure.description_en.trim();
    const dose = measure.dose ? ` (Dose: ${measure.dose})` : '';
    const timing = measure.timing ? ` — Timing: ${measure.timing}` : '';
    return `Step ${index + 1}: ${description}${dose}${timing}`;
  });
}

function extractSources(
  bestMatch: KnowledgeMatch,
  entity: KnowledgeEntity | undefined,
): string[] {
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const cleaned = value.trim();
    if (cleaned) seen.add(cleaned);
  };

  if (Array.isArray(bestMatch.metadata?.sources)) {
    for (const source of bestMatch.metadata.sources) add(source);
  }
  if (entity) {
    for (const measure of entity.measures) {
      add(measure.source_name ?? measure.source_id);
    }
  }
  return seen.size > 0 ? [...seen] : ['DAE/BRRI/BAMIS'];
}

function extractActiveIngredients(entity: KnowledgeEntity | undefined): string[] {
  if (!entity) return [];
  const seen = new Set<string>();
  for (const measure of entity.measures) {
    const flags = (measure.flags ?? '').toUpperCase();
    // Never recommend products for chemicals flagged for regulatory/ban verification.
    if (flags.includes('REGULATORY_CHECK')) continue;
    const raw = (measure.active_ingredient ?? '').trim();
    if (!raw) continue;
    for (const part of raw.split(/[;,]/)) {
      const cleaned = part.trim();
      if (cleaned) seen.add(cleaned);
    }
  }
  return [...seen];
}

function extractRegulatoryWarnings(entity: KnowledgeEntity | undefined): string[] {
  if (!entity) return [];
  const seen = new Set<string>();
  for (const measure of entity.measures) {
    const flags = (measure.flags ?? '').trim();
    if (!flags) continue;
    const isMarker =
      flags.toUpperCase().includes('REGULATORY_CHECK') ||
      flags.toLowerCase().includes('check_current_registration');
    // Some corpus rows spell the same warning out as prose, e.g. "Verify current
    // registration and crop-label instructions." Those were silently dropped.
    const isProse = /registration/i.test(flags) || (/verify/i.test(flags) && /label/i.test(flags));
    if (isMarker || isProse) {
      seen.add(flags);
    }
  }
  return [...seen];
}

export interface VoiceAssistantResult {
  reply: string;
  /**
   * Which retrieval system produced this answer.
   *
   * Two of them can answer an agronomy question — this one, from the protocol
   * corpus, and the conversation service, from a graph over the same corpus
   * plus dialect data. The caller needs to tell them apart before it presents a
   * pesticide dose: only this one is guaranteed to have taken it from a
   * protocol chunk. The endpoint is not enough, because routing between them
   * will move behind a single entry point.
   */
  system: 'disease_kb';
  intent?: 'NAVIGATE_MARKET' | 'NAVIGATE_WEATHER' | 'NAVIGATE_SCAN' | 'AGRI_ADVICE';
  found?: boolean;
  sources?: VoiceAssistantSource[];
  offer_expert?: boolean;
  matched_crop?: string;
  matched_disease?: string;
}

export interface VoiceAssistantSource {
  title: string;
  kb_id?: string;
}

// Embedding and retrieval live in ./rag/gemini.ts and ./rag/retrieval.ts so the
// seed script, the diagnosis pipeline and tests share one implementation.

/**
 * End-to-end Multimodal Leaf Scan with RAG Grounding:
 * 1. Gemini Vision analyzes crop leaf photo.
 * 2. Vector search retrieves exact Bangladesh DAE/BRRI protocol.
 * 3. Gemini synthesizes final verified Bangla treatment steps.
 */
export async function diagnoseLeafWithRAG(
  imageBuffer: Buffer,
  mimeType: string,
  hintCrop?: string
): Promise<DiagnosisResult> {
  requireGeminiKey();

  // Gemini rejects `application/octet-stream` in inline_data, which is exactly
  // what a multipart photo from the app used to carry. A non-image type is
  // therefore treated as JPEG instead of failing the whole scan; the bytes are
  // still the same photo and the vision prompt judges the content.
  const safeMime = mimeType && mimeType.toLowerCase().startsWith('image/') ? mimeType : 'image/jpeg';
  const imagePart = {
    inlineData: {
      data: imageBuffer.toString('base64'),
      mimeType: safeMime
    }
  };

  const hint = hintCrop ? resolveCrop(hintCrop) : null;

  // The catalog is the complete list of diseases this service may speak about.
  // Pinning the model to it is what turns retrieval into an exact-id lookup
  // instead of "whichever chunk is nearest to this sentence".
  const detectPrompt = `You are a plant pathologist reading ONE photo for a Bangladesh crop advisory service.

STEP 1 - Is this a photo of a crop leaf at all? A notebook page, paper, a screenshot, a hand, soil, a tool, a building, an animal, or an unusable/blurry photo is NOT a crop leaf. For those set "is_crop_leaf" to false, give a short "rejection_reason", and leave crop_id and disease_id empty. Never name a disease for a photo that does not show a crop leaf.

STEP 2 - Crop. Use exactly one of: ${loadCorpus().supportedCrops.join(', ')}.

STEP 3 - Disease. "disease_id" MUST be copied exactly from this catalog:
${corpusPromptCatalog()}

If the visible symptoms match none of those ids, return an empty disease_id. Never choose the closest-looking one and never invent an id.
${hint ? `The farmer said the crop is ${hint}; the photo wins if they disagree.` : ''}
STEP 4 - If the leaf shows no lesion, spot, blight, discolouration, or pest damage, set "is_healthy" to true and leave disease_id empty.

"confidence" is 0-100 and reflects only what is visible. A dim, distant or ambiguous photo must score below 60.
"symptoms_bn" describes only what is visible, in Bengali.
"image_quality" is one of GOOD, BLURRY, DARK, TOO_FAR.

Return ONLY raw JSON, no markdown:
{"is_crop_leaf":true,"rejection_reason":"","is_healthy":false,"crop_id":"<crop name>","disease_id":"<exact id from the catalog, or empty>","confidence":<0-100>,"severity":"LOW|MEDIUM|HIGH","symptoms_bn":"<visible symptoms in Bengali>","image_quality":"GOOD|BLURRY|DARK|TOO_FAR"}`;

  let verdict: VisionVerdict;
  try {
    verdict = readVisionVerdict(await generateContent([detectPrompt, imagePart]));
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'unknown error';
    console.error('[RAG] Vision model failed:', message);
    throw new Error('Image analysis failed: ' + message);
  }

  // A photo with no crop leaf in it has no disease. This used to fall through
  // into detection, so a notebook page came back as whatever disease the
  // nearest chunk happened to be.
  if (!verdict.is_crop_leaf) {
    return {
      status: 'NOT_A_PLANT',
      crop_en: '',
      crop_bn: '',
      disease_name: NOT_A_CROP_LEAF_BN,
      disease_name_en: NOT_A_CROP_LEAF_EN,
      is_healthy: false,
      confidence: 0,
      severity: 'MEDIUM',
      symptoms_bn: '',
      treatment_steps: [],
      is_grounded_rag: false,
      rejection_reason: verdict.rejection_reason || 'not_a_crop_leaf',
      image_quality: verdict.image_quality
    };
  }

  const crop = resolveCrop(verdict.crop_id);
  const cropEn = crop ?? '';
  const cropBn = crop ? loadCorpus().entities.find((e) => e.crop_en === crop)?.crop_bn ?? '' : '';

  if (!crop) {
    // An unsupported crop must not borrow another crop's protocol.
    return {
      status: 'UNSUPPORTED_CROP',
      crop_en: verdict.crop_id,
      crop_bn: '',
      disease_name: 'অসমর্থিত ফসল',
      disease_name_en: 'Unsupported crop',
      is_healthy: false,
      confidence: Math.min(69, verdict.confidence),
      severity: verdict.severity,
      symptoms_bn: verdict.symptoms_bn,
      treatment_steps: [],
      is_grounded_rag: false,
      rejection_reason: 'unsupported_crop',
      image_quality: verdict.image_quality
    };
  }

  if (verdict.is_healthy) {
    return {
      status: 'HEALTHY',
      crop_en: cropEn,
      crop_bn: cropBn,
      disease_name: HEALTHY_LEAF_BN,
      disease_name_en: 'Healthy leaf',
      is_healthy: true,
      confidence: verdict.confidence,
      severity: 'LOW',
      symptoms_bn: verdict.symptoms_bn,
      treatment_steps: [],
      is_grounded_rag: false,
      image_quality: verdict.image_quality
    };
  }

  const diseaseId = resolveDiseaseId(verdict.disease_id);
  if (!diseaseId) {
    // Strict on purpose: no id from the catalog means no protocol exists, so
    // this goes to a human instead of being matched to the nearest disease.
    return {
      status: 'UNSUPPORTED_DISEASE',
      crop_en: cropEn,
      crop_bn: cropBn,
      disease_name: verdict.disease_id
        ? `শনাক্তকৃত রোগ (${verdict.disease_id})`
        : 'অজ্ঞাত রোগ',
      disease_name_en: verdict.disease_id || 'Unknown disease',
      is_healthy: false,
      confidence: Math.min(69, verdict.confidence),
      severity: verdict.severity,
      symptoms_bn: verdict.symptoms_bn,
      treatment_steps: [],
      is_grounded_rag: false,
      rejection_reason: 'unsupported_disease',
      image_quality: verdict.image_quality
    };
  }

  const entity = loadCorpus().byDiseaseId.get(diseaseId);
  const diseaseBn = entity?.disease_bn || verdict.disease_id || diseaseId;
  const diseaseEn = entity?.disease_en || verdict.disease_id || diseaseId;

  // Step 2: retrieve the one official protocol for this exact disease id.
  //
  // The disease id is the grounding guarantee: only chunks for that id can come
  // back, so there is nothing for a similarity threshold to decide. Gating on
  // one meant a real protocol could be filtered out because its wording did not
  // embed close to the query, and the farmer was told no protocol existed.
  let matches: KnowledgeMatch[] = [];
  let retrievalFailed = false;
  try {
    matches = await searchKnowledge(
      `${cropEn} ${diseaseEn} ${diseaseBn} ${verdict.symptoms_bn}`,
      // The corpus entity owns the crop, not the vision model: a model that
      // names the right disease under the wrong crop would otherwise filter
      // its own protocol away.
      { crop: entity?.crop_en ?? cropEn, diseaseId, threshold: 0, limit: 2 }
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'unknown error';
    console.warn('[RAG] Vector retrieval failed:', message);
    retrievalFailed = true;
  }

  const bestMatch = matches.length > 0 ? matches[0] : null;
  if (!bestMatch) {
    // A failed lookup is not the same answer as a missing protocol. Reporting
    // NO_PROTOCOL here told the farmer we have nothing for their disease when
    // the truth was that retrieval was down — the one case that should ask them
    // to try again rather than to go and find an expert.
    if (retrievalFailed) {
      return {
        status: 'RETRIEVAL_UNAVAILABLE',
        crop_en: cropEn,
        crop_bn: cropBn,
        disease_id: diseaseId,
        disease_name: diseaseBn,
        disease_name_en: diseaseEn,
        is_healthy: false,
        confidence: Math.min(69, verdict.confidence),
        severity: verdict.severity,
        symptoms_bn: verdict.symptoms_bn,
        treatment_steps: [],
        is_grounded_rag: false,
        rejection_reason: 'retrieval_unavailable',
        image_quality: verdict.image_quality
      };
    }
    return {
      status: 'NO_PROTOCOL',
      crop_en: cropEn,
      crop_bn: cropBn,
      disease_id: diseaseId,
      disease_name: diseaseBn,
      disease_name_en: diseaseEn,
      is_healthy: false,
      confidence: Math.min(69, verdict.confidence),
      severity: verdict.severity,
      symptoms_bn: verdict.symptoms_bn,
      treatment_steps: [],
      is_grounded_rag: false,
      rejection_reason: 'no_protocol',
      image_quality: verdict.image_quality
    };
  }

  // Step 3: grounded synthesis, strictly inside the retrieved protocol.
  const synthesisPrompt = `You are AgriSense AI, an agricultural advisory system in Bangladesh.
A farmer's crop photo was diagnosed as:
Crop: ${cropBn} (${cropEn})
Disease: ${diseaseBn} (${diseaseEn})
Severity: ${verdict.severity}

OFFICIAL BANGLADESH EXTENSION PROTOCOL (DAE/BAMIS/BRRI):
"""
${bestMatch.content}
"""

GROUNDING RULES:
1. Provide practical, step-by-step treatment steps strictly in Bengali for a Bangladeshi farmer.
2. Ground all chemical sprays and dosages strictly on the official protocol above. Do NOT invent chemicals or dosages.
3. If cultural/organic measures are available, list them clearly.
4. Include precautionary measures (e.g. wearing mask, spraying in afternoon, withholding harvest period).
5. If the protocol does not state a dose, say the dose must be confirmed with the agriculture officer instead of supplying one.

Return ONLY raw JSON:
{
  "treatment_steps": ["ধাপ ১: ...", "ধাপ ২: ..."],
  "treatment_steps_en": ["Step 1: ...", "Step 2: ..."],
  "organic_treatment": ["জৈব ব্যবস্থা ১: ..."],
  "chemical_treatment": ["অনুমোদিত স্প্রে ও মাত্রা: ..."],
  "precautions": ["সতর্কতা: ..."]
}`;

  let synthesized: {
    steps: string[];
    stepsEn: string[];
    organic: string[];
    chemical: string[];
    precautions: string[];
  } | null = null;

  try {
    const raw = await generateContent(synthesisPrompt);
    const parsed: unknown = JSON.parse(stripJsonFence(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const steps = stringList(record.treatment_steps);
      if (steps.length > 0) {
        synthesized = {
          steps,
          stepsEn: stringList(record.treatment_steps_en),
          organic: stringList(record.organic_treatment),
          chemical: stringList(record.chemical_treatment),
          precautions: stringList(record.precautions)
        };
      }
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'unknown error';
    console.warn('[RAG] Synthesis failed, using the protocol verbatim:', message);
  }

  // The protocol itself is authoritative, so its own sentences are a safe
  // answer when the synthesis model is unavailable. Nothing is invented.
  const corpusSteps = stepsFromCorpus(entity);
  const corpusStepsEn = stepsFromCorpusEn(entity);
  const synthesizedSteps = synthesized?.steps;
  const synthesizedEn = synthesized?.stepsEn ?? [];

  const steps = synthesizedSteps ?? corpusSteps;
  // English is only paired with the steps it actually translates. Falling back to
  // the corpus list when synthesis returned Bengali only paired unrelated
  // sentences by index, so a spraying step could read as a cultural one.
  const stepsEn =
    synthesizedSteps === undefined
      ? corpusStepsEn
      : synthesizedEn.length === synthesizedSteps.length
        ? synthesizedEn
        : [];
  const sources = extractSources(bestMatch, entity);
  const activeIngredients = extractActiveIngredients(entity);
  const regulatoryWarnings = extractRegulatoryWarnings(entity);

  return {
    status: 'DIAGNOSED',
    crop_en: cropEn,
    crop_bn: cropBn,
    disease_id: diseaseId,
    disease_name: diseaseBn,
    disease_name_en: diseaseEn,
    is_healthy: false,
    confidence: verdict.confidence,
    severity: verdict.severity,
    symptoms_bn: verdict.symptoms_bn,
    treatment_steps: steps,
    treatment_steps_en: stepsEn,
    organic_treatment: synthesized?.organic ?? [],
    chemical_treatment: synthesized?.chemical ?? [],
    precautions: synthesized?.precautions ?? [],
    matched_protocol_id: bestMatch.chunk_id,
    sources,
    active_ingredients: activeIngredients,
    regulatory_warnings: regulatoryWarnings,
    is_grounded_rag: true,
    image_quality: verdict.image_quality
  };
}

/**
 * Voice Assistant & Agricultural Q&A with RAG
 */
export async function answerVoiceQueryWithRAG(query: string): Promise<VoiceAssistantResult> {
  const cleanQuery = query.trim().toLowerCase();

  // 1. Detect Voice Commands (Navigation & Quick Actions)
  if (cleanQuery.includes('বাজার') || cleanQuery.includes('হাট') || cleanQuery.includes('পণ্য') || cleanQuery.includes('মার্কেট')) {
    return {
      reply: 'আপনাকে কৃষি হাটে নিয়ে যাওয়া হচ্ছে। এখানে আপনি বীজ, সার ও কৃষি সরঞ্জাম কিনতে পারবেন।',
      system: 'disease_kb',
      intent: 'NAVIGATE_MARKET'
    };
  }

  if (cleanQuery.includes('আবহাওয়া') || cleanQuery.includes('বৃষ্টি') || cleanQuery.includes('তাপমাত্রা')) {
    return {
      reply: 'আপনার এলাকার আবহাওয়া এবং সেচ পরামর্শ দেখতে আবহাওয়া পেজে নিয়ে যাচ্ছি।',
      system: 'disease_kb',
      intent: 'NAVIGATE_WEATHER'
    };
  }

  if (cleanQuery.includes('স্ক্যান') || cleanQuery.includes('ছবি তুলব') || cleanQuery.includes('ক্যামেরা')) {
    return {
      reply: 'পাতার ছবি তোলার জন্য স্ক্যানার ক্যামেরা খোলা হচ্ছে।',
      system: 'disease_kb',
      intent: 'NAVIGATE_SCAN'
    };
  }

  // 2. Agricultural Knowledge Query
  //
  // If the question names a disease from the corpus — "ধানের ব্লাস্ট রোগে কী
  // ওষুধ দেব" — that name is a stronger signal than any similarity score, and
  // on this corpus it has to be, because every chunk shares one template: the
  // blast protocol scored 0.7966 against a blast question while a neighbour
  // scored 0.8077, a gap of 0.011 that no threshold can separate. So a named
  // disease is filtered exactly, the way the diagnosis path already filters on
  // the id the vision model returned.
  //
  // A symptom-only question ("পাতায় বাদামি দাগ") names nothing, and there the
  // vector search is the only thing that can help — that is what it is for.
  const mention = findDiseaseMentionedIn(query, findCropMentionedIn(query));
  const matches = mention
    ? await searchKnowledge(query, {
        // The matched entity's crop, not the hint that found it: "আমার" reads
        // as mango, and pairing that hint with rice blast excluded the very
        // protocol it had just resolved.
        crop: mention.crop,
        diseaseId: mention.diseaseId,
        threshold: 0,
        limit: 2,
      })
    : await searchKnowledge(query, { threshold: 0.42, limit: 2 });

  const sources: VoiceAssistantSource[] = matches.map((match) => {
    const sourceList = Array.isArray(match.metadata?.sources)
      ? match.metadata.sources.filter((value: unknown): value is string => typeof value === 'string')
      : [];
    return {
      title: sourceList[0] || `${match.crop} · ${match.disease_bn}`,
      kb_id: match.chunk_id,
    };
  });

  // A finite, source-grounded corpus must be allowed to say "I do not know".
  if (matches.length === 0) {
    return {
      reply:
        'এই প্রশ্নের নির্ভরযোগ্য উত্তর আমার কাছে নেই। নিকটস্থ কৃষি কর্মকর্তা বা বিশেষজ্ঞের সাথে পরামর্শ করুন।',
      system: 'disease_kb',
      intent: 'AGRI_ADVICE',
      found: false,
      sources: [],
      offer_expert: true,
    };
  }

  let contextText = '';
  if (matches.length > 0) {
    contextText = `বাংলাদেশ কৃষি সম্প্রসারণ অধিদপ্তর (DAE) ও বিআরআরআই অনুমোদিত তথ্য:\n` +
      matches.map(m => m.content).join('\n---\n');
  }

  const prompt = `You are "AgriBot" (এগ্রিবট), an expert agricultural voice assistant for Bangladeshi farmers.
A farmer asks: "${query}"

${contextText ? `GROUNDING CONTEXT (Use this verified information):\n${contextText}` : ''}

RULES:
1. Reply strictly in simple, respectful Bengali (বাংলা).
2. Answer must be maximum 2 to 3 concise, natural sentences suitable for Text-to-Speech playback.
3. Do NOT use markdown like asterisks (*), hashtags (#), or bullet points. Use plain conversational sentences.
4. Give direct actionable advice (e.g., approved medicine, dose, or care step in Bangladesh).
5. If the supplied context does not answer the question, say that you do not have a verified answer instead of inventing one.`;

  const replyText = (await generateContent(prompt)).trim();

  return {
    reply: replyText,
    system: 'disease_kb',
    intent: 'AGRI_ADVICE',
    found: true,
    sources,
    offer_expert: false,
    matched_crop: matches[0]?.crop,
    matched_disease: matches[0]?.disease_bn
  };
}
