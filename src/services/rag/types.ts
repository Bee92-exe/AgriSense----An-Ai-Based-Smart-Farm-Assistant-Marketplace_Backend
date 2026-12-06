/**
 * Shared types for the RAG (Retrieval-Augmented Generation) knowledge base,
 * vision contract, and treatment plan.
 */

// Defines the supported categories of agricultural treatment measures.
export type MeasureType =
  | 'cultural'
  | 'biological'
  | 'chemical'
  | 'seed_treatment';

// Represents an individual treatment recommendation for a crop disease.
export interface TreatmentMeasure {
  measure_type: MeasureType; // Category of the treatment.
  description_en: string; // Treatment description in English.
  description_bn?: string; // Optional treatment description in Bangla.
  active_ingredient?: string; // Active chemical or biological ingredient.
  product_name?: string; // Name of the recommended agricultural product.
  dose?: string; // Recommended application dose.
  timing?: string; // Recommended time or frequency of application.
  source_id?: string; // Unique identifier of the information source.
  source_name?: string; // Name of the reference source.
  source_url?: string; // URL of the reference document or website.
  flags?: string; // Additional warnings or important notes.
}

// Stores complete knowledge about a particular crop disease.
export interface KnowledgeEntity {
  disease_id: string; // Unique identifier of the disease.
  crop_en: string; // Crop name in English.
  crop_bn: string; // Crop name in Bangla.
  disease_en: string; // Disease name in English.
  disease_bn: string; // Disease name in Bangla.
  pathogen?: string; // Optional name of the disease-causing organism.
  primary_source_id?: string; // Main reference source for this disease.
  measures: TreatmentMeasure[]; // List of available treatment recommendations.
}

// Represents the complete agricultural knowledge corpus.
export interface Corpus {
  entities: KnowledgeEntity[]; // Collection of all crop disease records.
  byDiseaseId: Map<string, KnowledgeEntity>; // Maps disease IDs to their knowledge records.
  byCrop: Map<string, KnowledgeEntity[]>; // Disease records by canonical crop name, e.g. "Tomato".
  supportedCrops: string[]; // List of crops supported by the system.
}

// Stores metadata associated with retrieved knowledge chunks.
export interface KnowledgeMetadata {
  crop?: string; // General crop name.
  crop_en?: string; // Crop name in English.
  crop_bn?: string; // Crop name in Bangla.
  disease?: string; // General disease name.
  disease_id?: string; // Unique disease identifier.
  disease_bn?: string; // Disease name in Bangla.
  measures?: Array<TreatmentMeasure & { measure_index: number }>; // Treatment measures with their index.
  sources?: string[]; // List of information sources.
  [key: string]: unknown; // Allows additional metadata fields.
}

// Represents a knowledge result retrieved from the RAG system.
export interface KnowledgeMatch {
  id: string; // Unique identifier of the knowledge record.
  chunk_id: string; // Identifier of the retrieved text chunk.
  crop: string; // Crop associated with the retrieved result.
  disease: string; // Disease name.
  disease_bn: string; // Disease name in Bangla.
  disease_id: string | null; // Disease ID, or null if unavailable.
  content: string; // Retrieved knowledge content.
  metadata: KnowledgeMetadata; // Additional information about the retrieved content.
  similarity: number | null; // Similarity score indicating retrieval relevance.
}

// Defines all possible outcomes of the plant disease diagnosis process.
export type DiagnosisStatus =
  | 'DIAGNOSED' // A disease has been successfully identified.
  | 'HEALTHY' // The plant appears healthy.
  | 'NOT_A_PLANT' // The uploaded image does not contain a plant.
  | 'UNSUPPORTED_CROP' // The detected crop is not supported.
  | 'UNSUPPORTED_DISEASE' // The detected disease is not supported.
  | 'NO_PROTOCOL' // No treatment protocol is available.
  | 'LOW_CONFIDENCE' // Diagnosis confidence is below the required threshold.
  | 'NEEDS_RETAKE' // The image needs to be captured again.
  | 'RETRIEVAL_UNAVAILABLE' // Knowledge retrieval service is unavailable.
  | 'VISION_FAILED'; // Image analysis or vision detection failed.

// Defines the confidence classification levels.
export type ConfidenceLevel = 'LOW' | 'MEDIUM' | 'HIGH';

// Describes the quality condition of an uploaded image.
export type ImageQuality = 'GOOD' | 'BLURRY' | 'DARK' | 'TOO_FAR';

// Stores alternative disease predictions from the vision model.
export interface VisionAlternative {
  disease_id: string; // Identifier of the alternative disease.
  confidence: number; // Confidence score of the alternative prediction.
}

/**
 * Defines the exact object Gemini is allowed to return.
 * The confidence value must be between 0 and 100.
 * The parser validates every value; nothing is defaulted to a high score.
 */
export interface VisionDetection {
  is_crop_leaf: boolean; // Indicates whether the image contains a crop leaf.
  is_healthy: boolean; // Indicates whether the crop leaf appears healthy.
  rejection_reason: string; // Explains why an image or detection was rejected.
  crop_id: string; // Identifier of the detected crop.
  disease_id: string; // Identifier of the detected disease.
  confidence: number; // Detection confidence score (0–100).
  severity: ConfidenceLevel; // Confidence classification level.
  symptoms_bn: string; // Detected symptoms described in Bangla.
  image_quality: ImageQuality; // Quality assessment of the uploaded image.
  alternatives: VisionAlternative[]; // Other possible disease predictions.
}

// Represents an individual step in the recommended treatment plan.
export interface TreatmentStep {
  order: number; // Sequence number of the treatment step.
  text_bn: string; // Treatment instructions in Bangla.
  text_en: string; // Treatment instructions in English.
  source: string; // Reference source supporting this treatment step.
  measure_type: MeasureType; // Category of the treatment measure.
  dose?: string; // Recommended treatment dosage.
  dose_status?: 'stated' | 'not_in_source' | 'verify'; // Indicates the reliability of the dosage information.
  flags?: string[]; // Warnings or additional precautions.
  translation_status?: 'verified' | 'unverified' | 'source_only'; // Indicates the translation verification status.
}

// Represents a treatment recommendation that has been blocked.
export interface BlockedMeasure {
  measure_type: MeasureType; // Category of the blocked treatment.
  description_en: string; // Description of the treatment.
  product_name?: string; // Name of the blocked product, if available.
  active_ingredient?: string; // Active ingredient of the treatment, if available.
  reason: string; // Explains why the treatment was blocked.
}

// Stores an alternative disease prediction with its details.
export interface TreatmentAlternative {
  disease_id: string; // Identifier of the alternative disease.
  name_bn: string; // Alternative disease name in Bangla.
  name_en: string; // Alternative disease name in English.
  confidence: number; // Confidence score of the alternative diagnosis.
}

// Represents the final diagnosis response returned by the system.
export interface DiagnosisResult {
  status: DiagnosisStatus; // Final status of the diagnosis process.
  crop_en: string; // Detected crop name in English.
  crop_bn: string; // Detected crop name in Bangla.
  disease_id?: string; // Identifier of the diagnosed disease.
  disease_name: string; // Disease name in Bangla or the primary display language.
  disease_name_en: string; // Disease name in English.
  confidence: number; // Overall diagnosis confidence score.
  severity: ConfidenceLevel; // Confidence classification level.
  symptoms_bn?: string; // Symptoms identified during image analysis.
  treatment_steps: TreatmentStep[]; // Step-by-step treatment recommendations.
  organic_treatment?: string[]; // List of organic treatment recommendations.
  chemical_treatment?: string[]; // List of chemical treatment recommendations.
  precautions?: string[]; // Important safety precautions.
  blocked_measures?: BlockedMeasure[]; // Treatments that were blocked by the system.
  alternatives?: TreatmentAlternative[]; // Alternative possible disease diagnoses.
  matched_protocol_id?: string; // Identifier of the matched treatment protocol.
  matched_chunk_id?: string; // Identifier of the matched knowledge chunk.
  is_grounded_rag: boolean; // Indicates whether the diagnosis is supported by retrieved knowledge.
  review_reason?: string; // Explanation of why manual review may be required.
  image_quality?: ImageQuality; // Quality assessment of the uploaded image.
}
