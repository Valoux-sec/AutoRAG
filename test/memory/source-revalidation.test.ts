import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordStructuredResultsSession } from "../../src/agent/search-documents.ts";
import { evidenceFor } from "../../src/cli/commands/evidence.ts";
import { createAutoRAGLite } from "../../src/core.ts";
import { createConnectorProvenanceResolver } from "../../src/datasource/connector-source-provenance.ts";
import { loadMemoryContext } from "../../src/memory/context.ts";
import type { JudgedEvidenceRecord } from "../../src/memory/judged-evidence.ts";
import { RetrievalMemory } from "../../src/memory/memory.ts";
import {
	captureLocalSourceVersion,
	captureSourceVersion,
	SourceVerifier,
} from "../../src/retrieval/source-provenance.ts";

let root: string;
let docs: string;
let memoryPath: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "autorag-source-revalidation-"));
	docs = join(root, "docs");
	mkdirSync(docs, { recursive: true });
	memoryPath = join(root, "memory.json");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

let counter = 0;

function record(overrides: Partial<JudgedEvidenceRecord> = {}): JudgedEvidenceRecord {
	counter += 1;
	const sessionId = overrides.sessionId ?? `session-${counter}`;
	return {
		id: `${sessionId}:posix:e${counter}`,
		sessionId,
		conversationId: "past",
		question: "budget memo owner",
		searchQuery: "budget memo owner",
		method: "minsync",
		source: join(docs, "fact.md"),
		stableEvidenceId: `minsync:e${counter}`,
		resultNumber: 1,
		title: `Title ${counter}`,
		excerpt: `Excerpt ${counter}`,
		probability: 0.9,
		createdAt: counter,
		...overrides,
	};
}

function memoryWith(records: readonly JudgedEvidenceRecord[]): RetrievalMemory {
	const memory = new RetrievalMemory({ storagePath: memoryPath });
	memory.load();
	memory.recordJudgedEvidence(records);
	return memory;
}

describe("reused local source revalidation in memory context", () => {
	it("omits modified, deleted, excluded and legacy records and reports each source once", async () => {
		const unchanged = join(docs, "unchanged.md");
		const modified = join(docs, "modified.md");
		const deleted = join(docs, "deleted.md");
		const excluded = join(docs, "excluded.md");
		const legacy = join(docs, "legacy.md");
		for (const [path, content] of [
			[unchanged, "unchanged content"],
			[modified, "original content"],
			[deleted, "deleted content"],
			[excluded, "excluded content"],
			[legacy, "legacy content"],
		] as const) {
			writeFileSync(path, content);
		}
		const unchangedVersion = captureLocalSourceVersion(unchanged);
		const modifiedVersion = captureLocalSourceVersion(modified);
		const deletedVersion = captureLocalSourceVersion(deleted);
		const excludedVersion = captureLocalSourceVersion(excluded);
		writeFileSync(modified, "modified content");
		unlinkSync(deleted);

		const memory = memoryWith([
			record({
				conversationId: "current",
				source: unchanged,
				title: "Visible unchanged",
				sourceVersion: unchangedVersion,
			}),
			record({
				conversationId: "current",
				source: modified,
				title: "Omitted modified A",
				sourceVersion: modifiedVersion,
			}),
			record({
				conversationId: "current",
				source: modified,
				title: "Omitted modified B",
				sourceVersion: modifiedVersion,
			}),
			record({ conversationId: "past", source: deleted, title: "Omitted deleted", sourceVersion: deletedVersion }),
			record({
				conversationId: "past",
				source: excluded,
				title: "Omitted excluded",
				sourceVersion: excludedVersion,
			}),
			record({ conversationId: "past", source: legacy, title: "Omitted legacy" }),
			record({ conversationId: "past", source: unchanged, title: "Visible past", sourceVersion: unchangedVersion }),
		]);
		const verifier = new SourceVerifier({
			scope: { searchPaths: [docs], excludePaths: [excluded] },
		});

		const context = await loadMemoryContext(memory, "budget memo owner", {
			conversationId: "current",
			verifySource: (candidate) => verifier.verify(candidate.source, candidate.sourceVersion),
		});

		expect(context.current.map((entry) => entry.title)).toEqual(["Visible unchanged"]);
		expect(context.similar.flatMap((question) => question.records.map((entry) => entry.title))).toEqual([
			"Visible past",
		]);
		expect(context.sourceIssues).toEqual(
			expect.arrayContaining([
				{ source: modified, status: "modified" },
				{ source: deleted, status: "deleted" },
				{ source: excluded, status: "access-denied" },
				{ source: legacy, status: "unverifiable" },
			]),
		);
		expect(context.sourceIssues).toHaveLength(4);
		expect(context.text).toContain("Visible unchanged");
		expect(context.text).toContain("Visible past");
		expect(context.text).not.toContain("Omitted modified");
		expect(context.text).not.toContain("Omitted deleted");
		expect(context.text).not.toContain("Omitted excluded");
		expect(context.text).not.toContain("Omitted legacy");
		expect(context.text).toContain("Omitted Reused Evidence");
		expect(context.text).toContain("unverifiable (no recorded version)");
		// Each source is read at most once: unchanged + modified are hashed; deleted, excluded and legacy are not read.
		expect(verifier.reads).toBe(2);
		expect(context.empty).toBe(false);
	});

	it("keeps the stored sourceVersion in judged evidence and evidence chunks", () => {
		const file = join(docs, "stored.md");
		writeFileSync(file, "stored content");
		const sourceVersion = captureLocalSourceVersion(file);
		const memory = memoryWith([record({ source: file, sourceVersion })]);
		recordStructuredResultsSession(
			"s1",
			"stored query",
			{
				answer: "Stored answer [1].",
				results: [
					{
						number: 1,
						title: "Stored result",
						summary: "Stored summary",
						evidence: [{ excerpt: "stored content" }],
					},
				],
				mapping: [
					{
						number: 1,
						source: file,
						method: "minsync",
						content: "stored content",
						evidenceRefs: [{ method: "minsync", source: file, excerpt: "stored content", sourceVersion }],
					},
				],
				warnings: [],
			},
			memory,
		);

		const reloaded = new RetrievalMemory({ storagePath: memoryPath });
		reloaded.load();
		expect(reloaded.getJudgedEvidence()[0]?.sourceVersion).toEqual(sourceVersion);
		expect(reloaded.getSchema().evidenceChunks[0]?.sourceVersion).toEqual(sourceVersion);

		writeFileSync(file, "changed stored content");
		const view = evidenceFor(reloaded.getSchema(), "s1", undefined, { scope: { searchPaths: [docs] } });
		expect(view.results[0]?.chunks[0]).toMatchObject({
			source: file,
			sourceVersion,
			verification: { status: "modified" },
		});
	});

	it("captures provenance when a fresh lite report is recorded and verifies it through evidenceFor", () => {
		const file = join(docs, "report.md");
		writeFileSync(file, "report body");
		const configPath = join(root, "config.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				searchPaths: [docs],
				workspacePath: root,
				memoryPath,
				minSync: { autoInstall: false },
				lightfind: false,
			}),
		);
		const lite = createAutoRAGLite({ flags: { config: configPath }, cwd: root });
		const response = lite.recordReport("report query", {
			answer: "Report answer [1].",
			results: [{ number: 1, title: "Report", summary: "Report summary", evidence: [{ excerpt: "report body" }] }],
			mapping: [
				{
					number: 1,
					source: file,
					method: "minsync",
					content: "report body",
					evidenceRefs: [{ method: "minsync", source: file, excerpt: "report body" }],
				},
			],
			warnings: [],
		});
		const scope = { scope: { searchPaths: [docs] } };
		const before = evidenceFor(lite.getMemorySchema(), response.sessionId, undefined, scope);
		expect(before.results[0]?.chunks[0]).toMatchObject({
			source: file,
			sourceVersion: { kind: "local-file" },
			verification: { status: "unchanged" },
		});

		writeFileSync(file, "changed report body");
		const after = evidenceFor(lite.getMemorySchema(), response.sessionId, undefined, scope);
		expect(after.results[0]?.chunks[0]).toMatchObject({ verification: { status: "modified" } });
	});

	it("omits a version-less connector citation whose connector is no longer configured", async () => {
		const source = "/github/default/chunks/issue-1";
		const memory = memoryWith([
			record({ conversationId: "current", source, title: "Omitted unconfigured connector" }),
		]);
		const connectors = createConnectorProvenanceResolver({ workspaceRoot: root, datasources: {} });
		const verifier = new SourceVerifier({ connectors, scope: { searchPaths: [docs] } });
		const context = await loadMemoryContext(memory, "budget memo owner", {
			conversationId: "current",
			verifySource: (candidate) => verifier.verify(candidate.source, candidate.sourceVersion),
		});

		expect(context.current).toEqual([]);
		expect(context.sourceIssues).toEqual([{ source, status: "unverifiable", reason: "archive-unavailable" }]);
		expect(context.text).toContain("unverifiable (local archive unavailable)");
		expect(context.text).not.toContain("Omitted unconfigured connector");
	});

	it("keeps a local-copy-match connector record and omits server-source records with labels", async () => {
		const workspace = join(root, "workspace");
		const store = join(workspace, ".autorag", "datasources", "github", "default");
		mkdirSync(store, { recursive: true });
		const writeChunks = (content: string): void => {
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
		};
		writeChunks("archive body");
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { github: true, lark: true },
		});
		const archiveSource = "/github/default/chunks/issue-1";
		const archiveVersion = captureSourceVersion(archiveSource, { connectors });
		const serverSource = "/lark/default/messages/msg-1";
		const serverVersion = captureSourceVersion(serverSource, { connectors });
		const memory = memoryWith([
			record({
				conversationId: "current",
				source: archiveSource,
				title: "Visible archive",
				sourceVersion: archiveVersion,
			}),
			record({
				conversationId: "current",
				source: serverSource,
				title: "Omitted server",
				sourceVersion: serverVersion,
			}),
		]);
		const verifier = new SourceVerifier({ connectors });
		const context = await loadMemoryContext(memory, "budget memo owner", {
			conversationId: "current",
			verifySource: (candidate) => verifier.verify(candidate.source, candidate.sourceVersion),
		});

		expect(context.current.map((entry) => entry.title)).toEqual(["Visible archive"]);
		expect(context.sourceIssues).toEqual([{ source: serverSource, status: "server-source" }]);
		expect(context.text).toContain("Visible archive");
		expect(context.text).not.toContain("Omitted server");
		expect(context.text).toContain("server source (not checked locally)");
		expect(verifier.reads).toBe(1);

		writeChunks("changed archive body");
		const next = await loadMemoryContext(memory, "budget memo owner", {
			conversationId: "current",
			verifySource: (candidate) =>
				new SourceVerifier({ connectors }).verify(candidate.source, candidate.sourceVersion),
		});
		expect(next.current).toEqual([]);
		expect(next.sourceIssues).toEqual(
			expect.arrayContaining([
				{ source: archiveSource, status: "modified" },
				{ source: serverSource, status: "server-source" },
			]),
		);
	});

	it("captures connector provenance when a fresh lite report is recorded", () => {
		const store = join(root, ".autorag", "datasources", "github", "default");
		mkdirSync(store, { recursive: true });
		const writeChunks = (content: string): void => {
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
		};
		writeChunks("report archive body");
		const configPath = join(root, "config.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				searchPaths: [docs],
				workspacePath: root,
				memoryPath,
				minSync: { autoInstall: false },
				lightfind: false,
				datasources: { github: true },
			}),
		);
		const lite = createAutoRAGLite({ flags: { config: configPath }, cwd: root });
		const source = "/github/default/chunks/issue-1";
		const response = lite.recordReport("connector query", {
			answer: "Connector answer [1].",
			results: [
				{
					number: 1,
					title: "Connector",
					summary: "Connector summary",
					evidence: [{ excerpt: "report archive body" }],
				},
			],
			mapping: [
				{
					number: 1,
					source,
					method: "minsync",
					content: "report archive body",
					evidenceRefs: [{ method: "minsync", source, excerpt: "report archive body" }],
				},
			],
			warnings: [],
		});
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: root,
			datasources: { github: true },
		});
		const before = evidenceFor(lite.getMemorySchema(), response.sessionId, undefined, { connectors });
		expect(before.results[0]?.chunks[0]).toMatchObject({
			source,
			sourceVersion: {
				kind: "local-archive",
				connector: "github",
				instanceId: "default",
				recordId: "issue-1",
			},
			verification: { status: "local-copy-match" },
		});

		writeChunks("changed report archive body");
		const after = evidenceFor(lite.getMemorySchema(), response.sessionId, undefined, { connectors });
		expect(after.results[0]?.chunks[0]).toMatchObject({ verification: { status: "modified" } });
	});
});
