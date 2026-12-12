import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetGateway } from 'gbrain/ai/gateway';
import type { HybridSearchMeta } from 'gbrain/types';
import { logSynopsisFailure } from '../../node_modules/gbrain/src/core/audit-synopsis.ts';
import {
  installBenchRouterSynopsisRouting,
  resolveSynopsisModel,
  loadEvalPack,
  loadFixture,
  checkSearch,
  compareRecall,
  parseArgs,
  runMode,
  scoreQuery,
  validateChunkBudget,
  validateStaticInputs,
  captureSynopsisAuditCursor,
  readSynopsisAuditDetail,
  synopsisAuditReportsTruncation,
} from '../../eval/runner/benchrouter-contextual-synopsis.ts';

describe('BenchRouter contextual synopsis fixture validation', () => {
  test('the signed workflow and local evaluator declare the same pack and runtime', async () => {
    const config = Bun.YAML.parse(await Bun.file('.benchrouter/benchrouter.yml').text()) as {
      routes: { eval_pack: { capture_command: string; workflow: string; runtime_version: string; input_refs: string[] } }[];
    };
    const { capture_command, ...declared } = config.routes[0].eval_pack;
    expect(capture_command).toBe('npm run benchrouter:eval');
    expect(declared).toEqual(loadEvalPack());
    const workflow = await Bun.file(declared.workflow).text();
    expect(workflow).toContain(`bun-version: ${declared.runtime_version}`);
    const pkg = await Bun.file('package.json').json();
    expect(pkg.engines.bun).toBe(`>=${declared.runtime_version}`);
    for (const patch of Object.values<string>(pkg.patchedDependencies)) expect(declared.input_refs).toContain(patch);
  });

  test('only a fresh gbrain truncation audit can declare rejected output', () => {
    const auditDir = mkdtempSync(join(tmpdir(), 'synopsis-audit-proof-'));
    const previous = process.env.GBRAIN_AUDIT_DIR;
    process.env.GBRAIN_AUDIT_DIR = auditDir;
    const emit = (detail: string) => logSynopsisFailure({ pageSlug: 'proof/page', sourceId: 'default', chunkIndex: 0,
      kind: 'malformed', detail, pageLevelFallback: true });
    try {
      emit('stop_reason=length (maxTokens=200 exhausted; raise models.synopsis_max_tokens)');
      const cursor = captureSynopsisAuditCursor();
      if (!cursor) throw new Error('Expected readable audit cursor');
      expect(synopsisAuditReportsTruncation(readSynopsisAuditDetail('proof/page', cursor))).toBe(false);
      emit('The upstream model rejected this request.');
      expect(synopsisAuditReportsTruncation(readSynopsisAuditDetail('proof/page', cursor))).toBe(false);
      const current = captureSynopsisAuditCursor();
      if (!current) throw new Error('Expected readable audit cursor');
      emit('stop_reason=length (maxTokens=200 exhausted; raise models.synopsis_max_tokens)');
      expect(synopsisAuditReportsTruncation(readSynopsisAuditDetail('proof/page', current))).toBe(true);
      expect(synopsisAuditReportsTruncation(readSynopsisAuditDetail('other/page', current))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.GBRAIN_AUDIT_DIR;
      else process.env.GBRAIN_AUDIT_DIR = previous;
      rmSync(auditDir, { recursive: true, force: true });
    }
  });
  test('amara-life-v1 eval pack, input refs, and label completeness validate offline', () => {
    const pack = loadEvalPack();
    const fixture = loadFixture('amara-life-v1');
    expect(pack.primary_metric).toBe('recall_at_5');
    expect(fixture.pages.length).toBe(424);
    expect(fixture.queries.length).toBe(93);
    expect(new Set(fixture.queries.flatMap(q => q.relevant_slugs)).size).toBe(110);
    expect(() => validateStaticInputs(pack, fixture, false)).not.toThrow();
    expect(() => validateStaticInputs(pack, fixture, true)).not.toThrow();
  });

  test('a missing label fails the evidence check', () => {
    const pack = loadEvalPack();
    const fixture = loadFixture('amara-life-v1');
    const conflict = fixture.queries.find(q => q.id === 'conflict-meridian-solar-series-a')!;
    conflict.relevant_slugs = conflict.relevant_slugs.slice(0, 1);
    expect(() => validateStaticInputs(pack, fixture, false)).toThrow('labels disagree with its evidence');
  });

  test('amara-life-v1 imports as 424 single-chunk pages within the call budget', async () => {
    const pack = loadEvalPack();
    const stats = await validateChunkBudget(pack, loadFixture('amara-life-v1'));
    expect(stats.totalChunks).toBe(424);
    expect(Object.values(stats.perPageChunks).every(n => n === 1)).toBe(true);
    expect(pack.max_model_calls).toBeGreaterThanOrEqual(stats.totalChunks);
  }, 30_000);

  test('the historical cat26 fixture stays valid for local reproduction', async () => {
    const pack = loadEvalPack();
    const fixture = loadFixture('cat26');
    validateStaticInputs(pack, fixture, false);
    const stats = await validateChunkBudget(pack, fixture);
    expect(fixture.queries.length).toBe(35);
    expect(stats.totalChunks).toBe(30);
  }, 30_000);
});

describe('Contextual synopsis scoring', () => {
  test('offline cannot silently run a paid comparison', () => {
    expect(parseArgs(['--offline']).modes).toEqual(['keyword']);
    expect(() => parseArgs(['--offline', '--modes', 'title'])).toThrow('--offline');
    expect(() => parseArgs(['--offline', '--benchrouter'])).toThrow('--offline');
    expect(() => parseArgs(['--result-path', '--offline'])).toThrow('requires a value');
    expect(() => parseArgs(['--benchrouter', '--modes', 'keyword'])).toThrow('fixes the modes');
    expect(() => parseArgs(['--ofline'])).toThrow('unknown argument');
  });

  test('distinct pages count once and all sources must fit above the cutoff', () => {
    const conflict = loadFixture('amara-life-v1').queries.find(q => q.id === 'conflict-meridian-solar-series-a')!;
    const [a, b] = conflict.relevant_slugs;
    const partial = scoreQuery(conflict, [a, a, '1', '2', '3', '4', b]);
    expect(partial.recall_at_5).toBe(0.5);
    expect(partial.recall_all_at_5).toBe(0);
    expect(partial.recall_at_10).toBe(1);
    const complete = scoreQuery(conflict, ['1', a, a, '2', '3', b]);
    expect(complete.recall_all_at_5).toBe(1);
    expect(complete.mrr).toBe(0.5);
    expect(scoreQuery(conflict, []).recall_at_5).toBe(0);
  });

  test('a tied mean can hide a regression on a different question', () => {
    const [a, b, c] = loadFixture('amara-life-v1').queries;
    const base = [scoreQuery(a, []), scoreQuery(b, b.relevant_slugs), scoreQuery(c, [])];
    const candidate = [scoreQuery(a, a.relevant_slugs), scoreQuery(b, []), scoreQuery(c, [])];
    const paired = compareRecall(base, candidate);
    expect(paired).toMatchObject({ mean_delta: 0, improved: 1, regressed: 1, tied: 1, n_clusters: 3 });
    expect(paired.ci95![0]).toBeLessThan(0);
    expect(paired.ci95![1]).toBeGreaterThan(0);
    expect(compareRecall(base, candidate.toReversed())).toEqual(paired);
    expect(() => compareRecall(base, candidate.slice(1))).toThrow('missing in B');
    expect(() => compareRecall(base, [...candidate, candidate[0]])).toThrow('duplicate id');
  });

  test('questions sharing evidence directly or indirectly count as one bootstrap group', () => {
    const rows = [['a'], ['a', 'b'], ['b']].map((relevant_slugs, i) =>
      scoreQuery({ id: String(i), query: 'overlap', relevant_slugs }, ['a']));
    expect(compareRecall(rows, rows)).toMatchObject({ n_clusters: 1, ci95: null, tied: 3 });
  });

  test('hybrid scores require the vector arm, even when keywords find evidence', () => {
    const meta: HybridSearchMeta = {
      vector_enabled: true, mode: 'balanced', expansion_applied: false, detail_resolved: null,
    };
    expect(() => checkSearch('q', 'title', meta)).not.toThrow();
    expect(() => checkSearch('q', 'title', undefined)).toThrow('missing search metadata');
    expect(() => checkSearch('q', 'title', { ...meta, vector_enabled: false })).toThrow('vector_enabled=false');
    expect(() => checkSearch('q', 'per_chunk_synopsis', { ...meta, degraded: [{ stage: 'embed_timeout' }] }))
      .toThrow('embed_timeout');
    expect(() => checkSearch('q', 'none', { ...meta, expansion_applied: true })).toThrow('unexpected');
  });

  test('offline control scores the full inbox, including misses and conflicts', async () => {
    const fixture = loadFixture('amara-life-v1');
    try {
      const result = await runMode('keyword', fixture, false);
      expect(result.per_query.map(row => row.id)).toEqual(fixture.queries.map(q => q.id));
      expect(result.per_query.some(row => row.recall_at_5 > 0)).toBe(true);
      expect(result.per_query.some(row => row.recall_at_5 === 0)).toBe(true);
      const conflicts = result.per_query.filter(row => row.kind === 'conflicting_sources');
      expect(conflicts).toHaveLength(15);
      expect(result.recall_all_at_5_by_kind.conflicting_sources)
        .toBe(conflicts.filter(row => row.recall_all_at_5 === 1).length / conflicts.length);
    } finally {
      resetGateway();
    }
  }, 60_000);
});

describe('RUN-001 / AUTH-010 native executable transport', () => {
  test('missing or blank runtime call token is refused', () => {
    const oldBase = process.env.BENCHROUTER_EVAL_BASE_URL;
    const oldToken = process.env.BENCHROUTER_API_KEY;
    const oldAnthropicBase = process.env.ANTHROPIC_BASE_URL;
    try {
      process.env.BENCHROUTER_EVAL_BASE_URL = 'http://127.0.0.1:1';
      delete process.env.BENCHROUTER_API_KEY;
      expect(() => installBenchRouterSynopsisRouting()).toThrow('BENCHROUTER_API_KEY');
      process.env.BENCHROUTER_API_KEY = '  ';
      expect(() => installBenchRouterSynopsisRouting()).toThrow('BENCHROUTER_API_KEY');
    } finally {
      if (oldBase === undefined) delete process.env.BENCHROUTER_EVAL_BASE_URL;
      else process.env.BENCHROUTER_EVAL_BASE_URL = oldBase;
      if (oldToken === undefined) delete process.env.BENCHROUTER_API_KEY;
      else process.env.BENCHROUTER_API_KEY = oldToken;
      if (oldAnthropicBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = oldAnthropicBase;
    }
  });

  test('opaque runtime token reaches the real pinned native SDK at the route endpoint', async () => {
    const { chat, configureGateway } = await import('gbrain/ai/gateway');
    // Recorded Anthropic wire fixture from BenchRouter test/fixtures/anthropic/message.json.
    // Use real loopback HTTP and the installed SDK, with no provider call or fetch override.
    const fixture = await Bun.file('test/fixtures/anthropic/message.json').text();
    const observed: { path: string; apiKey: string | null; model: unknown }[] = [];
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const body = await request.json() as { model?: unknown };
      observed.push({ path: new URL(request.url).pathname, apiKey: request.headers.get('x-api-key'), model: body.model });
      return new Response(fixture, { headers: { 'content-type': 'application/json' } });
    } });
    const names = ['BENCHROUTER_EVAL_BASE_URL', 'BENCHROUTER_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY'] as const;
    const before = names.map(name => process.env[name]);
    try {
      process.env.BENCHROUTER_EVAL_BASE_URL = `http://127.0.0.1:${server.port}/`;
      process.env.BENCHROUTER_API_KEY = ' opaque-native-call-token ';
      configureGateway({ env: process.env as Record<string, string | undefined> });
      installBenchRouterSynopsisRouting();
      const response = await chat({ model: resolveSynopsisModel(true), messages: [{ role: 'user', content: 'Local transport proof' }], maxTokens: 40, abortSignal: AbortSignal.timeout(2_000) });
      expect(response.text).toBe('XXXXXXXXXXXXXXXXXXXX');
      expect(observed).toEqual([{ path: '/v1/messages', apiKey: 'opaque-native-call-token', model: 'gbrain-evals/contextual-synopsis' }]);
      expect(process.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${server.port}/v1`);
      expect(resolveSynopsisModel(false)).toBe(process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_MODEL ?? 'anthropic:claude-haiku-4-5-20251001');
    } finally {
      server.stop(true);
      resetGateway();
      names.forEach((name, i) => {
        if (before[i] === undefined) delete process.env[name];
        else process.env[name] = before[i];
      });
    }
  });
});
