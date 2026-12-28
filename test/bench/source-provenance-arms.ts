import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { type JevBackend, MockBackend } from "jev-use";
import { AutoRAGAgent } from "../../src/agent/agent.ts";
import { EVIDENCE_QUESTION_ID_PREFIX } from "../../src/agent/evidence-judgment.ts";
import { DECOMPOSE_QUESTION_ID, QUERY_ROUTE_QUESTION_ID } from "../../src/agent/query-routing.ts";
import { createConnectorProvenanceResolver } from "../../src/datasource/connector-source-provenance.ts";
import type { DatasourceSkill } from "../../src/datasource/types.ts";
import { loadMemoryContext } from "../../src/memory/context.ts";
import type { JudgedEvidenceRecord } from "../../src/memory/judged-evidence.ts";
import { RetrievalMemory } from "../../src/memory/memory.ts";
import {
	type ConnectorSourceResolver,
	captureLocalSourceVersion,
	captureSourceVersion,
	SourceVerifier,
	type SourceVersion,
} from "../../src/retrieval/source-provenance.ts";
import type { RetrievalMethod, RetrievalResult } from "../../src/retrieval/types.ts";
import { citationsRelevant } from "../helpers/citations-relevant.ts";
import { writeInertMinSyncExecutable } from "../helpers/fake-minsync.ts";
import { inertUi } from "../helpers/inert-ui.ts";

/**
 * Read-count and timing benchmark for reused-citation provenance checks (#2443).
 *
 * Question: when the same original is cited repeatedly in one verification pass, how many times is
 * it read and how long does the pass take? What does checking cost when there is nothing to reuse?
 * The direct arms are measured on the same temp local file, local connector archive and memory records:
 *
 *   repeated-file      N citations of one file, one SourceVerifier (cached verification)
 *   repeated-archive   N citations of one GitHub chunk, one SourceVerifier (cached verification)
 *   repeated-memory    N judged-memory records citing one file through loadMemoryContext
 *   uncached-file      N citations of one file, a fresh SourceVerifier per citation (no reuse)
 *   nothing-to-reuse   empty memory context with verifySource wired (no evidence to reuse)
 *   agent-reused       AutoRAGAgent follow-up citing the GitHub chunk collected in turn 1, N times
 *   agent-nothing      AutoRAGAgent follow-up with no evidence or memory to reuse
 *
 *   bun test/bench/source-provenance-arms.ts [--citations N] [--size-kib N] [--trials N] [--out FILE]
 *
 * Everything runs in a fresh temp directory removed at the end; ~/.autorag is never read or written.
 * Warmup runs before timing and each arm reports the median over --trials runs. Read counts are
 * asserted every run; timings include one uncached read for the repeated arms and are measured with
 * the OS page cache warm, so compare the uncached arm on the same machine rather than across hosts.
 * The agent arms run the real AutoRAGAgent in a bound pi conversation on the faux model and the mock
 * Jev backend, with a fresh temp workspace and small GitHub archive record per trial. Fixture setup
 * and the first turn are outside the timed span; each trial times one follow-up searchDocuments()
 * call, with N repeated citations in its answer, and counts readLocalRecord calls on the configured
 * connector resolver during it. Reads before the follow-up model request are memory-record checks;
 * reads after it are reused-citation checks. The reused arm keeps the turn-1 citation in judged
 * memory (evidence support p = 0.9), so it expects 1 memory read and 1 reused-citation read; the
 * nothing arm answers without collecting evidence and expects 0 + 0. --size-kib shapes the direct
 * file and archive arms only. The agent arms use the suite's inert minsync binary through
 * minSync.binaryPath, so no real minsync is needed.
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

interface ArmSample {
	readonly reads: number;
	readonly ms: number;
}

interface Arm {
	readonly name: string;
	readonly expectedReads: number;
	readonly prepare?: () => Promise<void> | void;
	readonly run: () => Promise<number> | number;
	readonly dispose?: () => Promise<void> | void;
}

const median = (samples: readonly number[]): number => {
	const sorted = [...samples].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? (sorted[middle] as number)
		: ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

async function runArmOnce(arm: Arm): Promise<ArmSample> {
	try {
		await arm.prepare?.();
		const started = performance.now();
		const reads = await arm.run();
		return { reads, ms: performance.now() - started };
	} finally {
		await arm.dispose?.();
	}
}

async function measure(arm: Arm): Promise<Measurement> {
	const checkReads = (sample: ArmSample): ArmSample => {
		if (sample.reads !== arm.expectedReads) {
			throw new Error(`${arm.name}: expected ${arm.expectedReads} read(s), got ${sample.reads}`);
		}
		return sample;
	};
	// Warm up once before timing so module and filesystem caches do not pollute the first sample.
	checkReads(await runArmOnce(arm));
	const samples: number[] = [];
	let reads = 0;
	for (let trial = 0; trial < trials; trial++) {
		const sample = checkReads(await runArmOnce(arm));
		reads = sample.reads;
		samples.push(sample.ms);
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

type AgentSearchResponse = Awaited<ReturnType<AutoRAGAgent["searchDocuments"]>>;

function textOf(content: string | readonly { type: string; text?: string }[]): string {
	return typeof content === "string"
		? content
		: content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

function citingStep(answer: (ids: readonly string[]) => string): FauxResponseStep {
	return (context) => {
		const ids = context.messages.flatMap((message) =>
			message.role === "toolResult"
				? [...textOf(message.content).matchAll(/\[(e\d+)\]/gu)].map((match) => match[1] as string)
				: [],
		);
		return fauxAssistantMessage(answer(ids), { stopReason: "stop" });
	};
}

function lastUserText(messages: readonly { role: string; content: unknown }[]): string {
	const last = [...messages].reverse().find((message) => message.role === "user");
	return last === undefined ? "" : textOf(last.content as string | readonly { type: string; text?: string }[]);
}

function followUpStep(
	answer: (ids: readonly string[]) => string,
	expectedPrompt: string,
	onModel: () => void,
): FauxResponseStep {
	return (context) => {
		onModel();
		const prompt = lastUserText(context.messages);
		if (prompt !== expectedPrompt) {
			throw new Error(
				`expected the follow-up prompt ${JSON.stringify(expectedPrompt)}, got ${JSON.stringify(prompt)}`,
			);
		}
		const ids = context.messages.flatMap((message) =>
			message.role === "toolResult"
				? [...textOf(message.content).matchAll(/\[(e\d+)\]/gu)].map((match) => match[1] as string)
				: [],
		);
		return fauxAssistantMessage(answer(ids), { stopReason: "stop" });
	};
}

function agentGithubDatasource(content: string): DatasourceSkill {
	const method: RetrievalMethod = {
		describe: () => ({
			name: "github.keyword",
			type: "bm25",
			description: "Synthetic GitHub archive for the benchmark",
			status: "active",
			capabilities: ["keyword"],
			datasourceId: "github",
		}),
		retrieve: async (): Promise<RetrievalResult[]> => [
			{
				id: "github:1:0",
				source: "/github/default/chunks/issue-1",
				content,
				score: 1,
				metadata: {},
			},
		],
	};
	return {
		describe: () => ({
			name: "github",
			type: "chat",
			description: "Synthetic GitHub archive for the benchmark",
			capabilities: ["keyword"],
			status: "active",
			datasourceId: "github",
			tags: ["github"],
		}),
		polling: () => ({ mode: "none" }),
		skillManifest: () => ({
			name: "datasource-github",
			description: "Search the synthetic GitHub archive.",
			content: "# GitHub",
		}),
		index: async () => ({
			ok: true,
			instanceId: "default",
			skill: "github",
			chunkCount: 1,
			indexedAt: 1,
			diagnostics: [],
		}),
		retrievalMethods: () => [method],
		describeSources: () => [
			{
				source: "/github/default",
				datasourceId: "github",
				skill: "github",
				instanceId: "default",
				contentType: "chat",
				metadata: {},
			},
		],
	};
}

function countingConnectorResolver(workspaceRoot: string): {
	readonly resolver: ConnectorSourceResolver;
	readonly reads: () => number;
	readonly reset: () => void;
} {
	const inner = createConnectorProvenanceResolver({ workspaceRoot, datasources: { github: true } });
	let reads = 0;
	return {
		resolver: {
			...inner,
			readLocalRecord: (ref) => {
				reads += 1;
				return inner.readLocalRecord(ref);
			},
		},
		reads: () => reads,
		reset: () => {
			reads = 0;
		},
	};
}

function agentJev(evidenceSupport: number): JevBackend {
	const route = citationsRelevant(
		new MockBackend({
			[QUERY_ROUTE_QUESTION_ID]: {
				answer: "extra",
				distribution: { local: 0.1, organize: 0.1, extra: 0.8 },
				confidence: 0.8,
			},
			[DECOMPOSE_QUESTION_ID]: { answer: 0.1 },
		}),
	);
	const isEvidence = (id: string | undefined): boolean => id?.startsWith(EVIDENCE_QUESTION_ID_PREFIX) === true;
	return {
		name: route.name,
		async judge(request) {
			if (!request.questions.some((question) => isEvidence(question.id))) return route.judge(request);
			const rest = await route.judge({
				...request,
				questions: request.questions.filter((question) => !isEvidence(question.id)),
			});
			let next = 0;
			return {
				...rest,
				answers: request.questions.map((question) =>
					isEvidence(question.id) ? { answer: evidenceSupport } : (rest.answers[next++] ?? { answer: 0 }),
				),
			};
		},
	};
}

interface AgentFixture {
	readonly prepare: () => Promise<AgentSearchResponse>;
	readonly followUp: () => Promise<AgentSearchResponse>;
	readonly reads: () => number;
	readonly memoryReads: () => number | undefined;
	readonly resetReads: () => void;
	readonly dispose: () => Promise<void>;
}

async function createAgentFixture(
	root: string,
	minsyncBinary: string,
	reused: boolean,
	citations: number,
): Promise<AgentFixture> {
	const fixtureRoot = mkdtempSync(join(root, "agent-"));
	let registration: ReturnType<typeof registerFauxProvider> | undefined;
	let hosted: Awaited<ReturnType<AutoRAGAgent["createPiInteractiveRuntime"]>> | undefined;
	try {
		const workspace = join(fixtureRoot, "workspace");
		const agentDir = join(fixtureRoot, "agent");
		const store = join(workspace, ".autorag", "datasources", "github", "default");
		mkdirSync(store, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const archiveContent = "The launch window opens on Monday.";
		writeFileSync(
			join(store, "chunks.json"),
			JSON.stringify({
				version: 1,
				skill: "github",
				instance: "default",
				updatedAt: 1,
				chunks: [{ chunkId: "issue-1", docId: "doc-1", hierarchy: [], content: archiveContent, metadata: {} }],
			}),
		);
		const counting = countingConnectorResolver(workspace);
		let modelReads: number | undefined;
		const registered = registerFauxProvider({ api: `faux-bench-${randomUUID()}`, models: [{ id: "bench-model" }] });
		registration = registered;
		const model = registered.getModel();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: model.provider, defaultModel: model.id }),
		);
		const followUpQuery = reused ? "When does the launch window open again?" : "What is the capital of France again?";
		const responses: FauxResponseStep[] = reused
			? [
					fauxAssistantMessage([fauxToolCall("search_datasource_github", { query: "launch window" })], {
						stopReason: "toolUse",
					}),
					citingStep((ids) => {
						const id = ids[0];
						if (id === undefined) throw new Error("agent-reused: expected a GitHub evidence id");
						return `The launch window opens on Monday [${id}].`;
					}),
					followUpStep(
						(ids) => {
							const id = ids[0];
							if (id === undefined) throw new Error("agent-reused: expected a reused GitHub evidence id");
							return Array.from({ length: citations }, (_, index) => `Archive fact ${index + 1} [${id}].`).join(
								" ",
							);
						},
						followUpQuery,
						() => {
							modelReads = counting.reads();
						},
					),
				]
			: [
					fauxAssistantMessage("The capital of France is Paris.", { stopReason: "stop" }),
					followUpStep(
						() => "The capital of France is still Paris.",
						followUpQuery,
						() => {
							modelReads = counting.reads();
						},
					),
				];
		registered.setResponses(responses);
		const agent = new AutoRAGAgent({
			model,
			apiKey: "bench-key",
			searchPaths: [workspace],
			workspacePath: workspace,
			memoryPath: join(fixtureRoot, "memory.json"),
			minSync: { binaryPath: minsyncBinary, autoInstall: false },
			lightfind: false,
			webSearch: false,
			pastChatsMemory: false,
			rankingLog: false,
			piAgentDir: agentDir,
			piSessionDir: join(fixtureRoot, "sessions"),
			jev: { backend: agentJev(0.9) },
			datasourceSkills: [agentGithubDatasource(archiveContent)],
			connectorProvenance: counting.resolver,
		});
		hosted = await agent.createPiInteractiveRuntime();
		await hosted.runtime.session.bindExtensions({ uiContext: inertUi() });
		const runtime = hosted;
		return {
			prepare: () =>
				agent.searchDocuments(reused ? "When does the launch window open?" : "What is the capital of France?"),
			followUp: () => agent.searchDocuments(followUpQuery),
			reads: counting.reads,
			memoryReads: () => modelReads,
			resetReads: () => {
				counting.reset();
				modelReads = undefined;
			},
			dispose: async () => {
				try {
					await runtime.dispose();
				} finally {
					try {
						registered.unregister();
					} finally {
						rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
					}
				}
			},
		};
	} catch (error) {
		if (hosted !== undefined) await hosted.dispose().catch(() => undefined);
		try {
			registration?.unregister();
		} finally {
			rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
		}
		throw error;
	}
}

function expectAgentStatus(response: AgentSearchResponse, reused: boolean, label: string): void {
	const unverified = (response.diagnostics ?? []).some((diagnostic) => diagnostic.code === "reused-source-unverified");
	if (reused) {
		if (response.results.length !== 1) throw new Error(`${label}: expected 1 result, got ${response.results.length}`);
		if (!response.answer.includes("[1]")) throw new Error(`${label}: expected the answer to cite [1]`);
		if (unverified) throw new Error(`${label}: expected the reused citation to verify`);
		return;
	}
	if (response.results.length !== 0)
		throw new Error(`${label}: expected no reused results, got ${response.results.length}`);
	if (unverified) throw new Error(`${label}: expected no unverified reused citation`);
}

interface AgentArmSpec {
	readonly name: string;
	readonly reused: boolean;
	readonly memoryReads: number;
	readonly citationReads: number;
}

function agentArm(root: string, minsyncBinary: string, citations: number, spec: AgentArmSpec): Arm {
	let fixture: AgentFixture | undefined;
	return {
		name: spec.name,
		expectedReads: spec.memoryReads + spec.citationReads,
		prepare: async () => {
			fixture = await createAgentFixture(root, minsyncBinary, spec.reused, citations);
			expectAgentStatus(await fixture.prepare(), spec.reused, `${spec.name} prepare`);
			fixture.resetReads();
		},
		run: async () => {
			const active = fixture;
			if (active === undefined) throw new Error(`${spec.name}: fixture was not prepared`);
			const response = await active.followUp();
			expectAgentStatus(response, spec.reused, `${spec.name} follow-up`);
			const memoryReads = active.memoryReads();
			if (memoryReads === undefined) throw new Error(`${spec.name}: expected the follow-up model request to run`);
			const citationReads = active.reads() - memoryReads;
			if (memoryReads !== spec.memoryReads) {
				throw new Error(`${spec.name}: expected ${spec.memoryReads} memory read(s), got ${memoryReads}`);
			}
			if (citationReads !== spec.citationReads) {
				throw new Error(
					`${spec.name}: expected ${spec.citationReads} reused-citation read(s), got ${citationReads}`,
				);
			}
			return active.reads();
		},
		dispose: async () => {
			const active = fixture;
			fixture = undefined;
			if (active !== undefined) await active.dispose();
		},
	};
}

const root = mkdtempSync(join(tmpdir(), "autorag-provenance-arms-"));
try {
	const minsyncDir = join(root, "minsync-bin");
	mkdirSync(minsyncDir, { recursive: true });
	const minsyncBinary = writeInertMinSyncExecutable(minsyncDir);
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
		agentArm(root, minsyncBinary, citations, {
			name: "agent-reused",
			reused: true,
			memoryReads: 1,
			citationReads: 1,
		}),
		agentArm(root, minsyncBinary, citations, {
			name: "agent-nothing",
			reused: false,
			memoryReads: 0,
			citationReads: 0,
		}),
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
	rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
