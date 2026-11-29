import { searchKnowledge } from '../services/rag/retrieval';

interface EvalCase {
  label: string;
  query: string;
  diseaseId: string;
  crop?: string;
  /** If set, the first match's disease_id must equal this value. */
  expectFirstId?: string;
  /** If true, the result set must be empty. */
  expectEmpty?: boolean;
}

async function runCase(item: EvalCase): Promise<boolean> {
  const matches = await searchKnowledge(item.query, {
    crop: item.crop ?? 'Rice',
    diseaseId: item.diseaseId,
    threshold: 0,
    limit: 3,
  });

  const summary =
    matches.map((m) => `${m.disease_id ?? '?'}:${m.chunk_id}`).join(', ') ||
    '(none)';

  let pass = true;
  let reason = '';

  if (item.expectEmpty) {
    pass = matches.length === 0;
    reason = pass ? '' : `expected empty, got: ${summary}`;
  } else if (item.expectFirstId !== undefined) {
    pass = matches.length > 0 && matches[0]!.disease_id === item.expectFirstId;
    reason = pass
      ? ''
      : matches.length === 0
        ? 'no matches returned'
        : `expected first=${item.expectFirstId}, got first=${matches[0]!.disease_id}`;
  }

  const icon = pass ? '✓' : '✗';
  const details = pass ? summary : `${summary} — ${reason}`;
  console.log(`  ${icon}  ${item.label}: ${details}`);
  return pass;
}

async function main(): Promise<void> {
  const cases: EvalCase[] = [
    {
      label: 'isolation-first: blast query + RICE_BLAST filter → RICE_BLAST chunk',
      query: 'blast spindle lesions',
      diseaseId: 'RICE_BLAST',
      crop: 'Rice',
      expectFirstId: 'RICE_BLAST',
    },
    {
      label: 'cross-id isolation: blast query + RICE_BS filter → RICE_BS chunk only',
      query: 'blast spindle lesions',
      diseaseId: 'RICE_BS',
      crop: 'Rice',
      expectFirstId: 'RICE_BS',
    },
    {
      label: 'unknown disease id returns no matches',
      query: 'anything',
      diseaseId: 'NOT_A_REAL_DISEASE',
      expectEmpty: true,
    },
    {
      label: 'active ingredient keyword surfaces RICE_BLAST chunks',
      query: 'nativo trifloxystrobin tebuconazole fungicide',
      diseaseId: 'RICE_BLAST',
      crop: 'Rice',
      expectFirstId: 'RICE_BLAST',
    },
    {
      label: 'wheat leaf rust query → WHE_LEAFRUST chunk',
      query: 'hexaconazole rust wheat leaf yellowing',
      diseaseId: 'WHE_LEAFRUST',
      crop: 'Wheat',
      expectFirstId: 'WHE_LEAFRUST',
    },
  ];

  console.log('\nAgriSense RAG Evaluation');
  console.log('='.repeat(50));

  let passed = 0;
  let failed = 0;

  for (const item of cases) {
    try {
      const ok = await runCase(item);
      if (ok) passed++;
      else failed++;
    } catch (err) {
      console.log(`  ✗  ${item.label}: ERROR — ${String(err)}`);
      failed++;
    }
  }

  console.log('='.repeat(50));
  console.log(`Result: ${passed} passed, ${failed} failed\n`);

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error('Fatal:', error);
  process.exitCode = 1;
});
