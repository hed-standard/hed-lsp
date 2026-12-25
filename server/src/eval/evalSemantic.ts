/**
 * Semantic-search eval harness.
 *
 * Runs each query format over one split of the eval set and reports hit@10,
 * recall@10, MRR and precision@5 for the semantic stage alone and for the end-to-end
 * suggestion path, with paired bootstrap intervals against the raw baseline (E0).
 * Uses the cached runtime model; nothing is downloaded when it is present.
 *
 * Usage (after `bun run compile`):
 *   node server/out/eval/evalSemantic.js --split dev [--configs E0,E1,E2] [--cut absolute|relative] [--out results.json]
 *
 * `--cut relative` also scores the raw format (E0) with the relative similarity cut on the same pairs, and
 * compares it with the absolute cut. The other rows always use the absolute cut.
 */

import * as fs from 'node:fs';
import type { QueryFormat } from '../engine/embeddingConfig.js';
import { embeddingsManager, type SemanticMatch, type SimilarityCut } from '../engine/embeddings.js';
import { schemaManager } from '../engine/schemaManager.js';
import { findSuggestions, semanticSuggestion } from '../engine/suggestionEngine.js';
import { EVAL_SCHEMA_VERSION, type EvalPair, type EvalSplit, loadEvalSet } from './evalSet.js';
import { bootstrapMeanDifference, type Interval, mean, type RankScore, scoreRanking } from './metrics.js';

const K = 10;
const RESAMPLES = 2000;
const SEED = 20260615;
/** Dev recall@10 must rise by at least this much over E0 (2.0 points). */
const DEV_RECALL_MARGIN = 0.02;

/** The gate of the relative cut on the dev split: the least rise of semantic precision@5. */
const CUT_PRECISION_MARGIN = 0.05;
/** How far below zero the interval of a metric that must not drop may reach. */
const CUT_NON_INFERIORITY = -0.01;

const FORMATS: Readonly<Record<string, QueryFormat>> = { E0: 'raw', E1: 'qwen', E2: 'hed' };
const BASELINE = 'E0';

interface Summary {
	hit: number;
	recall: number;
	mrr: number;
	precisionAt5: number;
}

export interface ConfigRun {
	config: string;
	format: QueryFormat;
	semantic: RankScore[];
	endToEnd: RankScore[];
}

function summarize(scores: readonly RankScore[]): Summary {
	return {
		hit: mean(scores.map((s) => s.hit)),
		recall: mean(scores.map((s) => s.recall)),
		mrr: mean(scores.map((s) => s.reciprocalRank)),
		precisionAt5: mean(scores.map((s) => s.precisionAt5)),
	};
}

function parseArgs(argv: string[]): { split: EvalSplit; configs: string[]; cut: SimilarityCut; out?: string } {
	const value = (flag: string): string | undefined => {
		const index = argv.indexOf(flag);
		return index === -1 ? undefined : argv[index + 1];
	};
	const split = value('--split');
	if (split !== 'dev' && split !== 'test') {
		throw new Error(
			'usage: evalSemantic.js --split dev|test [--configs E0,E1,E2] [--cut absolute|relative] [--out file.json]',
		);
	}
	const cut = argv.includes('--cut') ? value('--cut') : 'absolute';
	if (cut !== 'absolute' && cut !== 'relative') {
		throw new Error(`unknown cut ${cut}; choose absolute or relative`);
	}
	const configs = (value('--configs') ?? Object.keys(FORMATS).join(',')).split(',').map((c) => c.trim());
	for (const config of configs) {
		if (!(config in FORMATS)) {
			throw new Error(`unknown config ${config}; choose from ${Object.keys(FORMATS).join(', ')}`);
		}
	}
	if (!configs.includes(BASELINE)) {
		configs.unshift(BASELINE);
	}
	return { split, configs, cut, out: value('--out') };
}

/** Fails when an embed failed since `failuresBefore`: findSimilar turns that into "no matches". */
function assertNoEmbedFailures(name: string, failuresBefore: number): void {
	const failed = embeddingsManager.embedFailureCount() - failuresBefore;
	if (failed > 0) {
		throw new Error(`${name}: ${failed} query embedding(s) failed; refusing to score this run`);
	}
}

/**
 * Scores the raw format with the relative cut. findSuggestions has no option for the cut, because no
 * caller but this one needs it, so the semantic step is repeated here after its keyword and schema steps.
 * The same steps with the absolute cut must reproduce findSuggestions on every pair, or the run fails.
 */
async function runRelativeCut(pairs: readonly EvalPair[]): Promise<ConfigRun> {
	const format = FORMATS[BASELINE];
	const options = { schema: EVAL_SCHEMA_VERSION, top: K, queryFormat: format };
	const schemas = await schemaManager.getSchema(EVAL_SCHEMA_VERSION);
	const semantic: RankScore[] = [];
	const endToEnd: RankScore[] = [];
	const failuresBefore = embeddingsManager.embedFailureCount();
	for (const pair of pairs) {
		const before = (await findSuggestions(pair.query, { ...options, semantic: false })).suggestions;
		const withMatches = (matches: readonly SemanticMatch[]): string[] => {
			const tags = matches.map((match) => semanticSuggestion(schemas, match)).filter((tag) => tag !== undefined);
			return [...new Set([...before, ...tags])].slice(0, K);
		};
		const absolute = withMatches(await embeddingsManager.findSimilar(pair.query, K, format, 'absolute'));
		const production = (await findSuggestions(pair.query, { ...options, semantic: true })).suggestions;
		if (absolute.join() !== production.join()) {
			throw new Error(`${pair.id}: the harness's end-to-end steps differ from findSuggestions`);
		}
		const matches = await embeddingsManager.findSimilar(pair.query, K, format, 'relative');
		semantic.push(
			scoreRanking(
				pair.expected,
				matches.map((m) => m.tag),
				K,
			),
		);
		endToEnd.push(scoreRanking(pair.expected, withMatches(matches), K));
	}
	assertNoEmbedFailures('relative cut', failuresBefore);
	return { config: BASELINE, format, semantic, endToEnd };
}

async function runConfig(config: string, pairs: readonly EvalPair[]): Promise<ConfigRun> {
	const format = FORMATS[config];
	const semantic: RankScore[] = [];
	const endToEnd: RankScore[] = [];
	const failuresBefore = embeddingsManager.embedFailureCount();
	for (const pair of pairs) {
		const matches = await embeddingsManager.findSimilar(pair.query, K, format, 'absolute');
		semantic.push(
			scoreRanking(
				pair.expected,
				matches.map((m) => m.tag),
				K,
			),
		);
		const result = await findSuggestions(pair.query, {
			schema: EVAL_SCHEMA_VERSION,
			top: K,
			semantic: true,
			queryFormat: format,
		});
		endToEnd.push(scoreRanking(pair.expected, result.suggestions, K));
	}
	assertNoEmbedFailures(config, failuresBefore);
	return { config, format, semantic, endToEnd };
}

export interface ReportRow {
	config: string;
	format: QueryFormat;
	semantic: Summary;
	endToEnd: Summary;
	/** Paired difference against E0; null for the baseline itself. */
	recallVsBaseline: Interval | null;
	hitVsBaseline: Interval | null;
	/** Pre-registered gate verdict; null for the baseline itself. */
	gate: { devRecallMarginMet: boolean } | { testRecallNotLower: boolean; testHitNotLower: boolean } | null;
}

/** The relative cut against the absolute one, on the raw format; every interval is relative minus absolute. */
export interface CutComparison {
	absolute: { semantic: Summary; endToEnd: Summary };
	relative: { semantic: Summary; endToEnd: Summary };
	semanticPrecisionAt5: Interval;
	semanticRecall: Interval;
	endToEndRecall: Interval;
	endToEndMrr: Interval;
	/** The pre-registered dev gate; null on the test split, which does not gate. */
	devGate: { precisionRaised: boolean; nonInferior: boolean; passed: boolean } | null;
}

export function compareCuts(split: EvalSplit, absolute: ConfigRun, relative: ConfigRun): CutComparison {
	const diff = (pick: (r: ConfigRun) => number[]): Interval =>
		bootstrapMeanDifference(pick(absolute), pick(relative), RESAMPLES, SEED);
	const semanticPrecisionAt5 = diff((r) => r.semantic.map((s) => s.precisionAt5));
	const semanticRecall = diff((r) => r.semantic.map((s) => s.recall));
	const endToEndRecall = diff((r) => r.endToEnd.map((s) => s.recall));
	const endToEndMrr = diff((r) => r.endToEnd.map((s) => s.reciprocalRank));
	const precisionRaised = semanticPrecisionAt5.mean >= CUT_PRECISION_MARGIN && semanticPrecisionAt5.low > 0;
	const nonInferior = [semanticRecall, endToEndRecall, endToEndMrr].every((i) => i.low >= CUT_NON_INFERIORITY);
	return {
		absolute: { semantic: summarize(absolute.semantic), endToEnd: summarize(absolute.endToEnd) },
		relative: { semantic: summarize(relative.semantic), endToEnd: summarize(relative.endToEnd) },
		semanticPrecisionAt5,
		semanticRecall,
		endToEndRecall,
		endToEndMrr,
		devGate: split === 'dev' ? { precisionRaised, nonInferior, passed: precisionRaised && nonInferior } : null,
	};
}

export interface Report {
	split: EvalSplit;
	k: number;
	pairs: number;
	resamples: number;
	seed: number;
	rows: ReportRow[];
	/** Present when the run also scored the relative cut. */
	cutComparison?: CutComparison;
}

/** Summarizes each run and compares it with the baseline using paired bootstrap intervals and the gate. */
export function report(split: EvalSplit, runs: readonly ConfigRun[]): Report {
	const baseline = runs.find((r) => r.config === BASELINE);
	if (!baseline) {
		throw new Error('baseline run missing');
	}
	const rows = runs.map((run): ReportRow => {
		if (run.config === BASELINE) {
			return {
				config: run.config,
				format: run.format,
				semantic: summarize(run.semantic),
				endToEnd: summarize(run.endToEnd),
				recallVsBaseline: null,
				hitVsBaseline: null,
				gate: null,
			};
		}
		const diff = (pick: (r: ConfigRun) => number[]): Interval =>
			bootstrapMeanDifference(pick(baseline), pick(run), RESAMPLES, SEED);
		const recallVsBaseline = diff((r) => r.semantic.map((s) => s.recall));
		const hitVsBaseline = diff((r) => r.semantic.map((s) => s.hit));
		return {
			config: run.config,
			format: run.format,
			semantic: summarize(run.semantic),
			endToEnd: summarize(run.endToEnd),
			recallVsBaseline,
			hitVsBaseline,
			gate:
				split === 'dev'
					? { devRecallMarginMet: recallVsBaseline.mean >= DEV_RECALL_MARGIN }
					: { testRecallNotLower: recallVsBaseline.mean >= 0, testHitNotLower: hitVsBaseline.mean >= 0 },
		};
	});
	return { split, k: K, pairs: baseline.semantic.length, resamples: RESAMPLES, seed: SEED, rows };
}

function printTable(result: Report): void {
	const pct = (x: number) => (x * 100).toFixed(1);
	const ci = (i: Interval | null) =>
		i === null ? '-' : `${(i.mean * 100).toFixed(1)} [${(i.low * 100).toFixed(1)}, ${(i.high * 100).toFixed(1)}]`;
	console.log(`split=${result.split} k=${result.k} pairs=${result.pairs}`);
	console.log(
		'config  format  sem.hit  sem.recall  sem.mrr  sem.p5  e2e.hit  e2e.recall  e2e.p5  dRecall(pts, 95% CI)  dHit(pts, 95% CI)',
	);
	for (const row of result.rows) {
		console.log(
			[
				row.config.padEnd(7),
				row.format.padEnd(7),
				pct(row.semantic.hit).padStart(7),
				pct(row.semantic.recall).padStart(11),
				row.semantic.mrr.toFixed(3).padStart(8),
				pct(row.semantic.precisionAt5).padStart(7),
				pct(row.endToEnd.hit).padStart(8),
				pct(row.endToEnd.recall).padStart(11),
				pct(row.endToEnd.precisionAt5).padStart(7),
				`  ${ci(row.recallVsBaseline)}`,
				`  ${ci(row.hitVsBaseline)}`,
			].join(' '),
		);
	}
	const cuts = result.cutComparison;
	if (cuts) {
		const line = (name: string, before: number, after: number, i: Interval) =>
			console.log(`${name.padEnd(12)} ${before.toFixed(4)} -> ${after.toFixed(4)}  ${ci(i)}`);
		const { absolute, relative } = cuts;
		console.log('relative cut against absolute, E0: before -> after, difference (pts, 95% CI)');
		line('sem.p5', absolute.semantic.precisionAt5, relative.semantic.precisionAt5, cuts.semanticPrecisionAt5);
		line('sem.recall', absolute.semantic.recall, relative.semantic.recall, cuts.semanticRecall);
		line('e2e.recall', absolute.endToEnd.recall, relative.endToEnd.recall, cuts.endToEndRecall);
		line('e2e.mrr', absolute.endToEnd.mrr, relative.endToEnd.mrr, cuts.endToEndMrr);
		if (cuts.devGate) {
			console.log(`dev gate: ${cuts.devGate.passed ? 'passed' : 'failed'} ${JSON.stringify(cuts.devGate)}`);
		}
	}
}

async function main(): Promise<void> {
	const { split, configs, cut, out } = parseArgs(process.argv.slice(2));
	const pairs = loadEvalSet().pairs.filter((pair) => pair.split === split);

	embeddingsManager.setEnabled(true);
	if (!(await embeddingsManager.initializeModel())) {
		throw new Error('embedding model failed to load');
	}
	if (!(await embeddingsManager.loadEmbeddings())) {
		throw new Error('shipped embeddings failed to load');
	}

	const runs: ConfigRun[] = [];
	for (const config of configs) {
		console.error(`running ${config} (${FORMATS[config]}) over ${pairs.length} ${split} pairs`);
		runs.push(await runConfig(config, pairs));
	}

	const result = report(split, runs);
	const baseline = runs.find((r) => r.config === BASELINE);
	if (cut === 'relative' && baseline) {
		console.error(`running ${BASELINE} with the relative cut over ${pairs.length} ${split} pairs`);
		result.cutComparison = compareCuts(split, baseline, await runRelativeCut(pairs));
	}
	printTable(result);
	if (out) {
		fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
		console.error(`wrote ${out}`);
	}
}

if (require.main === module) {
	main().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
