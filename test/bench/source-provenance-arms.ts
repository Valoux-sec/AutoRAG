import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createConnectorProvenanceResolver } from "../../src/datasource/connector-source-provenance.ts";
import { loadMemoryContext } from "../../src/memory/context.ts";
import type { JudgedEvidenceRecord } from "../../src/memory/judged-evidence.ts";
import { RetrievalMemory } from "../../src/memory/memory.ts";
import {
	captureLocalSourceVersion,
	captureSourceVersion,
	SourceVerifier,
	type SourceVersion,
} from "../../src/retrieval/source-provenance.ts";

/**
 * Read-count and timing benchmark for reused-citation provenance checks (#2443).
 *
 * Question: when the same original is cited repeatedly in one verification pass, how many times is
 * it read and how long does the pass take? What does checking cost when there is nothing to reuse?
 * Arms are measured on the same temp local file, local connector archive and memory records:
 *
 *   repeated-file      N citations of one file, one SourceVerifier (cached verification)
 *   repeated-archive   N citations of one GitHub chunk, one SourceVerifier (cached verification)
 *   repeated-memory    N judged-memory records citing one file through loadMemoryContext
 *   uncached-file      N citations of one file, a fresh SourceVerifier per citation (no reuse)
 *   nothing-to-reuse   empty memory context with verifySource wired (no evidence to reuse)
 *
 *   bun test/bench/source-provenance-arms.ts [--citations N] [--size-kib N] [--trials N] [--out FILE]
 *
 * Everything runs in a fresh temp directory removed at the end; ~/.autorag is never read or written.
 * Warmup runs before timing and each arm reports the median over --trials runs. Read counts are
 * asserted every run; timings include one uncached read for the repeated arms and are measured with
 * the OS page cache warm, so compare the uncached arm on the same machine rather than across hosts.
 */

const { values } = parseArgs({
	options: {
		citations: { type: "string", default: "50" },
		"size-kib": { type: "string", default: "1024" },
		trials: { type: "string", default: "9" },
		out: { type: "string" },
	},
});

const citations = Number(values.citations);
const sizeKiB = Number(values["size-kib"]);
const trials = Number(values.trials);
if (!Number.isInteger(citations) || citations < 1) throw new Error("--citations must be a positive integer");
if (!Number.isInteger(sizeKiB) || sizeKiB < 1) throw new Error("--size-kib must be a positive integer");
if (!Number.isInteger(trials) || trials < 1) throw new Error("--trials must be a positive integer");

interface Measurement {
	readonly reads: number;
	readonly medianMs: number;
	readonly meanMs: number;
	readonly minMs: number;
	readonly maxMs: number;
}

interface Arm {
	readonly name: string;
	readonly expectedReads: number;
	readonly run: () => Promise<number> | number;
}

const median = (samples: readonly number[]): number => {
	const sorted = [...samples].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? (sorted[middle] as number)
		: ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

async function measure(arm: Arm): Promise<Measurement> {
	const checkReads = (reads: number): number => {
		if (reads !== arm.expectedReads) {
			throw new Error(`${arm.name}: expected ${arm.expectedReads} read(s), got ${reads}`);
		}
		return reads;
	};
	// Warm up once before timing so module and filesystem caches do not pollute the first sample.
	checkReads(await arm.run());
	const samples: number[] = [];
	let reads = 0;
	for (let trial = 0; trial < trials; trial++) {
		const started = performance.now();
		reads = checkReads(await arm.run());
		samples.push(performance.now() - started);
	}
	const sum = samples.reduce((total, sample) => total + sample, 0);
	return {
		reads,
		medianMs: median(samples),
		meanMs: sum / samples.length,
		minMs: Math.min(...samples),
		maxMs: Math.max(...samples),
	};
}

const root = mkdtempSync(join(tmpdir(), "autorag-provenance-arms-"));
try {
	const workspace = join(root, "workspace");
	const docs = join(root, "docs");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(docs, { recursive: true });

	const line = "provenance measurement line for the original source\n";
	const targetBytes = sizeKiB * 1024;
	const content = line.repeat(Math.ceil(targetBytes / Buffer.byteLength(line))).slice(0, targetBytes);
	const file = join(docs, "original.txt");
	writeFileSync(file, content);
	const fileVersion: SourceVersion | undefined = captureLocalSourceVersion(file);
	if (fileVersion === undefined) throw new Error("could not capture the local file version");

	const archiveSource = "/github/default/chunks/issue-1";
	const store = join(workspace, ".autorag", "datasources", "github", "default");
	mkdirSync(store, { recursive: true });
	writeFileSync(
		join(store, "chunks.json"),
		JSON.stringify({
			version: 1,
			skill: "github",
			instance: "default",
			updatedAt: 1,
			chunks: [{ chunkId: "issue-1", docId: "doc-1", hierarchy: [], content, metadata: {} }],
		}),
	);
	const connectors = createConnectorProvenanceResolver({
		workspaceRoot: workspace,
		datasources: { github: true },
	});
	const archiveVersion: SourceVersion | undefined = captureSourceVersion(archiveSource, { connectors });
	if (archiveVersion === undefined) throw new Error("could not capture the archive version");

	const scope = { searchPaths: [docs] };
	const memoryPath = join(root, "memory.json");
	const memoryRecord = (index: number): JudgedEvidenceRecord => ({
		id: `session:posix:e${index}`,
		sessionId: "session",
		conversationId: "current",
		question: "same original question",
		searchQuery: "same original question",
		method: "minsync",
		source: file,
		stableEvidenceId: `minsync:e${index}`,
		resultNumber: 1,
		title: `Original ${index}`,
		excerpt: "provenance measurement excerpt",
		probability: 0.9,
		createdAt: index + 1,
		sourceVersion: fileVersion,
	});
	const emptyMemory = new RetrievalMemory({ storagePath: memoryPath });
	emptyMemory.load();
	const repeatedMemory = new RetrievalMemory({ storagePath: memoryPath });
	repeatedMemory.load();
	repeatedMemory.recordJudgedEvidence(Array.from({ length: citations }, (_, index) => memoryRecord(index)));

	const expectStatus = (actual: string | undefined, expected: string): void => {
		if (actual !== expected) throw new Error(`expected verification status ${expected}, got ${String(actual)}`);
	};

	const arms: readonly Arm[] = [
		{
			name: "repeated-file",
			expectedReads: 1,
			run: () => {
				const verifier = new SourceVerifier({ scope });
				for (let index = 0; index < citations; index++) {
					expectStatus(verifier.verify(file, fileVersion)?.status, "unchanged");
				}
				return verifier.reads;
			},
		},
		{
			name: "repeated-archive",
			expectedReads: 1,
			run: () => {
				const verifier = new SourceVerifier({ connectors });
				for (let index = 0; index < citations; index++) {
					expectStatus(verifier.verify(archiveSource, archiveVersion)?.status, "local-copy-match");
				}
				return verifier.reads;
			},
		},
		{
			name: "repeated-memory",
			expectedReads: 1,
			run: async () => {
				const verifier = new SourceVerifier({ scope });
				const context = await loadMemoryContext(repeatedMemory, "same original question", {
					conversationId: "current",
					verifySource: (record) => verifier.verify(record.source, record.sourceVersion),
				});
				if (context.current.length !== citations || context.sourceIssues.length !== 0) {
					throw new Error("expected every repeated memory record to stay verified");
				}
				return verifier.reads;
			},
		},
		{
			name: "uncached-file",
			expectedReads: citations,
			run: () => {
				let reads = 0;
				for (let index = 0; index < citations; index++) {
					const verifier = new SourceVerifier({ scope });
					expectStatus(verifier.verify(file, fileVersion)?.status, "unchanged");
					reads += verifier.reads;
				}
				return reads;
			},
		},
		{
			name: "nothing-to-reuse",
			expectedReads: 0,
			run: async () => {
				const verifier = new SourceVerifier({ scope });
				const context = await loadMemoryContext(emptyMemory, "nothing to reuse", {
					conversationId: "current",
					verifySource: (record) => verifier.verify(record.source, record.sourceVersion),
				});
				if (!context.empty || context.sourceIssues.length !== 0) {
					throw new Error("expected an empty memory context with no verification issues");
				}
				return verifier.reads;
			},
		},
	];

	const results: Record<string, Measurement> = {};
	for (const arm of arms) results[arm.name] = await measure(arm);

	const fmt = (value: number): string => value.toFixed(3);
	const header = `citations=${citations} sizeKiB=${sizeKiB} trials=${trials}`;
	console.log(`source provenance arms (${header})`);
	console.log("arm               reads  median ms  mean ms  min ms  max ms");
	for (const [name, result] of Object.entries(results)) {
		console.log(
			`${name.padEnd(17)} ${String(result.reads).padStart(5)}  ${fmt(result.medianMs).padStart(9)}  ${fmt(result.meanMs).padStart(7)}  ${fmt(result.minMs).padStart(6)}  ${fmt(result.maxMs).padStart(6)}`,
		);
	}

	if (values.out !== undefined) {
		writeFileSync(
			values.out,
			JSON.stringify({ citations, sizeKiB, trials, platform: process.platform, results }, null, 2),
		);
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}
