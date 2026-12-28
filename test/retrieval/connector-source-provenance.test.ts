import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createConnectorProvenanceResolver } from "../../src/datasource/connector-source-provenance.ts";
import { resolveClawGalleryArchiveDir } from "../../src/datasource/skills/clawgallery/archive.ts";
import { builtinDatasourceSkillNames } from "../../src/datasource/skills/factory.ts";
import { captureSourceVersion, SourceVerifier, sourceCheckStatusLabel } from "../../src/retrieval/source-provenance.ts";

let root: string;
let workspace: string;
let vault: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "autorag-connector-provenance-"));
	workspace = join(root, "workspace");
	vault = join(root, "vault");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(vault, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function clawGalleryImage(id: string, path: string, active = true, sha256 = "sha-1"): Record<string, unknown> {
	return {
		id,
		path,
		original_path: path,
		sha256,
		size: 1,
		modified_at: null,
		discovered_at: "2026-12-25T00:00:00Z",
		extension: "png",
		active,
		removed_at: null,
	};
}

function clawGalleryCaption(
	imageId: string,
	path: string,
	title: string,
	description: string,
	sourceSha256: string | null = "sha-1",
): Record<string, unknown> {
	return {
		image_id: imageId,
		path,
		source_sha256: sourceSha256,
		title,
		description,
		model: "test",
		provider: "test",
		created_at: "2026-12-25T00:00:00Z",
		filename_meaningful: false,
	};
}

function writeClawGalleryState(
	dir: string,
	images: readonly Record<string, unknown>[],
	captions: readonly Record<string, unknown>[],
): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "images.jsonl"), images.map((image) => `${JSON.stringify(image)}\n`).join(""));
	writeFileSync(join(dir, "captions.jsonl"), captions.map((caption) => `${JSON.stringify(caption)}\n`).join(""));
}

function writeChunkStore(
	skill: string,
	instance: string,
	chunks: readonly { chunkId: string; content: string }[],
): void {
	const dir = join(workspace, ".autorag", "datasources", skill, instance);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "chunks.json"),
		JSON.stringify({
			version: 1,
			skill,
			instance,
			updatedAt: 1,
			chunks: chunks.map((chunk) => ({
				chunkId: chunk.chunkId,
				docId: "doc-1",
				hierarchy: [],
				content: chunk.content,
				metadata: {},
			})),
		}),
	);
}

describe("connector source provenance", () => {
	it("captures and verifies a chunk-store record by ID", () => {
		writeChunkStore("github", "default", [{ chunkId: "issue-1", content: "alpha" }]);
		const connectors = createConnectorProvenanceResolver({ workspaceRoot: workspace, datasources: { github: true } });
		const source = "/github/default/chunks/issue-1";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toEqual({
			kind: "local-archive",
			connector: "github",
			instanceId: "default",
			recordId: "issue-1",
			sha256: sha256("alpha"),
		});
		const verifier = new SourceVerifier({ connectors });
		const matched = verifier.verify(source, stored);
		expect(matched).toMatchObject({
			status: "local-copy-match",
			currentSha256: sha256("alpha"),
		});
		expect(verifier.verify(source, stored)).toBe(matched);
		expect(verifier.reads).toBe(1);
		expect(sourceCheckStatusLabel("local-copy-match")).toBe("local copy match");

		writeChunkStore("github", "default", [{ chunkId: "issue-1", content: "beta" }]);
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "modified",
			currentSha256: sha256("beta"),
		});

		writeChunkStore("github", "default", []);
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({ status: "deleted" });

		rmSync(join(workspace, ".autorag"), { recursive: true, force: true });
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "unverifiable",
			reason: "archive-unavailable",
		});
		expect(new SourceVerifier().verify(source, stored)).toMatchObject({
			status: "unverifiable",
			reason: "archive-unavailable",
		});
		expect(sourceCheckStatusLabel("unverifiable", "archive-unavailable")).toBe(
			"unverifiable (local archive unavailable)",
		);
	});

	it("captures and verifies a bookmarks record with a folder hierarchy", () => {
		writeChunkStore("bookmarks", "default", [{ chunkId: "bm-1", content: "Bookmark alpha" }]);
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { bookmarks: true },
		});
		const source = "/bookmarks/default/chrome/Default/Bookmarks-Bar/chunks/chunks/bm-1";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toEqual({
			kind: "local-archive",
			connector: "bookmarks",
			instanceId: "default",
			recordId: "bm-1",
			sha256: sha256("Bookmark alpha"),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
			currentSha256: sha256("Bookmark alpha"),
		});
	});

	it("tracks every builtin datasource template", () => {
		for (const name of builtinDatasourceSkillNames("darwin")) {
			const connectors = createConnectorProvenanceResolver({ datasources: { [name]: true } });
			const ref = connectors.classify(`/${name}/default/chunks/record-1`);
			expect(ref, name).toBeDefined();
			if (ref === undefined) continue;
			if (connectors.supportsLocalArchive(name, "default")) {
				expect(ref.kind, name).toBe("local-archive");
				expect(ref.recordId, name).toBeDefined();
			}
		}
	});

	it("keeps version-less archive records unverified", () => {
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { github: true },
		});
		expect(new SourceVerifier({ connectors }).verify("/github/default/chunks/missing", undefined)).toMatchObject({
			status: "unverifiable",
			reason: "missing-source-version",
		});
		expect(sourceCheckStatusLabel("unverifiable", "missing-source-version")).toBe(
			"unverifiable (no recorded version)",
		);
		expect(sourceCheckStatusLabel("unverifiable", "archive-not-supported")).toBe(
			"unverifiable (local archive not supported)",
		);

		const archiveConnectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: {
				wombat: { connector: { dataDir: join(root, "missing-wombat") } },
				screenshots: {
					type: "clawgallery",
					instanceId: "default",
					connector: { configDir: join(root, "missing-clawgallery") },
				},
			},
		});
		const archiveVerifier = new SourceVerifier({ connectors: archiveConnectors });
		expect(archiveVerifier.verify("/wombat/default/chunks/missing", undefined)).toMatchObject({
			status: "unverifiable",
			reason: "missing-source-version",
		});
		expect(archiveVerifier.verify("/screenshots/default/images/missing", undefined)).toMatchObject({
			status: "unverifiable",
			reason: "missing-source-version",
		});
	});

	it("reports a version-less connector citation whose connector is no longer configured", () => {
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: {},
		});
		const verifier = new SourceVerifier({
			connectors,
			scope: { searchPaths: [workspace] },
		});
		for (const source of [
			"/github/default/chunks/issue-1",
			"/wombat/default/chunks/chunk-1",
			"/screenshots/default/images/img-1",
		]) {
			expect(verifier.verify(source, undefined)).toMatchObject({
				status: "unverifiable",
				reason: "archive-unavailable",
			});
		}
		expect(verifier.verify("/lark/default/messages/msg-1", undefined)).toMatchObject({
			status: "unverifiable",
			reason: "missing-source-version",
		});
		expect(verifier.reads).toBe(0);
		expect(sourceCheckStatusLabel("unverifiable", "archive-unavailable")).toBe(
			"unverifiable (local archive unavailable)",
		);
	});

	it("compares wombat chunks with the catalog record and reports edits and deletions", () => {
		const dataDir = join(root, "wombat-data");
		mkdirSync(dataDir, { recursive: true });
		const dbPath = join(dataDir, "catalog.sqlite3");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE sessions (
				catalog_key TEXT PRIMARY KEY, item_key TEXT NOT NULL UNIQUE, agent TEXT NOT NULL,
				session_id TEXT NOT NULL, source_path TEXT NOT NULL, mirror_rel_path TEXT NOT NULL UNIQUE,
				cwd TEXT, title TEXT NOT NULL, started_at TEXT, ended_at TEXT,
				turn_count INTEGER NOT NULL, mirror_sha256 TEXT NOT NULL
			);
			CREATE TABLE chunks (
				chunk_id TEXT PRIMARY KEY, catalog_key TEXT NOT NULL, mirror_rel_path TEXT NOT NULL,
				start_turn INTEGER NOT NULL, end_turn INTEGER NOT NULL, text TEXT NOT NULL
			);
			INSERT INTO sessions VALUES (
				'codex:s1', 'codex:s1', 'codex', 's1', '/logs/s1.jsonl', 'codex/proj/s1__abc.md',
				'/proj', 'Session title', '2026-12-25T00:00:00Z', '2026-12-25T00:01:00Z', 1, 'mirror-hash'
			);
			INSERT INTO chunks VALUES (
				'wombat-chunk-1', 'codex:s1', 'codex/proj/s1__abc.md', 1, 1, 'wombat alpha'
			);
		`);
		db.close();
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { wombat: { connector: { dataDir } } },
		});
		const source = "/wombat/default/chunks/wombat-chunk-1";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toEqual({
			kind: "local-archive",
			connector: "wombat",
			instanceId: "default",
			recordId: "wombat-chunk-1",
			sha256: sha256("wombat alpha"),
		});
		const verifier = new SourceVerifier({ connectors });
		expect(verifier.verify(source, stored)).toMatchObject({
			status: "local-copy-match",
			currentSha256: sha256("wombat alpha"),
		});

		const edit = new DatabaseSync(dbPath);
		edit.prepare("UPDATE chunks SET text = ? WHERE chunk_id = ?").run("wombat beta", "wombat-chunk-1");
		edit.close();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "modified",
			currentSha256: sha256("wombat beta"),
		});

		const removeSession = new DatabaseSync(dbPath);
		removeSession.prepare("DELETE FROM sessions WHERE catalog_key = ?").run("codex:s1");
		removeSession.close();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({ status: "deleted" });

		rmSync(dataDir, { recursive: true, force: true });
		expect(captureSourceVersion(source, { connectors })).toBeUndefined();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "unverifiable",
			reason: "archive-unavailable",
		});
	});

	it("compares ClawGallery images with the latest active record and current caption", () => {
		const imagePath = join(root, "images", "Login screen.png");
		const configDir = join(workspace, ".autorag", "datasources", "clawgallery", "screenshots");
		writeClawGalleryState(
			configDir,
			[clawGalleryImage("img-1", imagePath)],
			[clawGalleryCaption("img-1", imagePath, "Login screen", "A login form")],
		);
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { screenshots: { type: "clawgallery", instanceId: "default" } },
		});
		const source = `/screenshots/default/images/${encodeURIComponent(imagePath)}`;
		const expected = "Login screen\nA login form";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toEqual({
			kind: "local-archive",
			connector: "screenshots",
			instanceId: "default",
			recordId: imagePath,
			sha256: sha256(expected),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
			currentSha256: sha256(expected),
		});

		const byId = "/screenshots/default/images/img-1";
		expect(captureSourceVersion(byId, { connectors })).toMatchObject({
			kind: "local-archive",
			recordId: "img-1",
			sha256: sha256(expected),
		});

		appendFileSync(
			join(configDir, "captions.jsonl"),
			`${JSON.stringify(clawGalleryCaption("img-1", imagePath, "Login screen", "An edited login form"))}\n`,
		);
		const edited = "Login screen\nAn edited login form";
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "modified",
			currentSha256: sha256(edited),
		});

		appendFileSync(
			join(configDir, "captions.jsonl"),
			`${JSON.stringify(clawGalleryCaption("img-1", imagePath, "Stale title", "Stale caption", "sha-old"))}\n`,
		);
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "modified",
			currentSha256: sha256(imagePath),
		});

		appendFileSync(
			join(configDir, "images.jsonl"),
			`${JSON.stringify(clawGalleryImage("img-1", imagePath, false))}\n`,
		);
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({ status: "deleted" });

		appendFileSync(
			join(configDir, "images.jsonl"),
			`${JSON.stringify(clawGalleryImage("img-1", imagePath, true))}\n`,
		);
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "modified",
			currentSha256: sha256(imagePath),
		});

		rmSync(configDir, { recursive: true, force: true });
		expect(captureSourceVersion(source, { connectors })).toBeUndefined();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "unverifiable",
			reason: "archive-unavailable",
		});
	});

	it("reads ClawGallery aliases from their registration state directory and configured configDir", () => {
		const firstDir = join(workspace, ".autorag", "datasources", "clawgallery", "first");
		writeClawGalleryState(
			firstDir,
			[clawGalleryImage("photo-first", "/pics/first.png")],
			[clawGalleryCaption("photo-first", "/pics/first.png", "First", "First caption")],
		);
		const secondDir = join(root, "second-gallery");
		writeClawGalleryState(
			secondDir,
			[clawGalleryImage("photo-second", "/pics/second.png")],
			[clawGalleryCaption("photo-second", "/pics/second.png", "Second", "Second caption")],
		);
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: {
				first: { type: "clawgallery" },
				second: { type: "clawgallery", connector: { configDir: secondDir } },
			},
		});
		const firstSource = "/screenshots/first/images/photo-first";
		const firstStored = captureSourceVersion(firstSource, { connectors });
		expect(firstStored).toMatchObject({
			kind: "local-archive",
			connector: "screenshots",
			instanceId: "first",
			recordId: "photo-first",
			sha256: sha256("First\nFirst caption"),
		});
		expect(new SourceVerifier({ connectors }).verify(firstSource, firstStored)).toMatchObject({
			status: "local-copy-match",
		});

		const secondSource = "/screenshots/second/images/photo-second";
		const secondStored = captureSourceVersion(secondSource, { connectors });
		expect(secondStored).toMatchObject({
			kind: "local-archive",
			connector: "screenshots",
			instanceId: "second",
			recordId: "photo-second",
			sha256: sha256("Second\nSecond caption"),
		});
		expect(new SourceVerifier({ connectors }).verify(secondSource, secondStored)).toMatchObject({
			status: "local-copy-match",
		});
	});

	it("treats a missing ClawGallery caption log as uncaptioned and a malformed log as unavailable", () => {
		const imagePath = join(root, "images", "Plain.png");
		const configDir = join(root, "clawgallery-state");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(join(configDir, "images.jsonl"), `${JSON.stringify(clawGalleryImage("plain-1", imagePath))}\n`);
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { gallery: { type: "clawgallery", connector: { configDir } } },
		});
		const source = "/screenshots/gallery/images/plain-1";
		const stored = captureSourceVersion(source, { connectors });
		expect(stored).toMatchObject({
			kind: "local-archive",
			recordId: "plain-1",
			sha256: sha256(imagePath),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
		});

		writeFileSync(join(configDir, "captions.jsonl"), "{not json\n");
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "unverifiable",
			reason: "archive-unavailable",
		});
		writeFileSync(
			join(configDir, "captions.jsonl"),
			`${JSON.stringify({ image_id: "plain-1", path: imagePath, title: null, description: "Broken" })}\n`,
		);
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "unverifiable",
			reason: "archive-unavailable",
		});
	});

	it("ignores an inherited ClawGallery config dir when connector env deletes it", () => {
		const previous = process.env.CLAWGALLERY_CONFIG_DIR;
		process.env.CLAWGALLERY_CONFIG_DIR = join(root, "inherited-gallery");
		try {
			expect(resolveClawGalleryArchiveDir({ env: { CLAWGALLERY_CONFIG_DIR: undefined } })).not.toBe(
				resolve(join(root, "inherited-gallery")),
			);
			expect(resolveClawGalleryArchiveDir({ env: {} })).toBe(resolve(join(root, "inherited-gallery")));
		} finally {
			if (previous === undefined) delete process.env.CLAWGALLERY_CONFIG_DIR;
			else process.env.CLAWGALLERY_CONFIG_DIR = previous;
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports an unreadable ClawGallery state as access denied",
		() => {
			const configDir = join(root, "locked-gallery");
			writeClawGalleryState(
				configDir,
				[clawGalleryImage("lock-1", "/pics/lock.png")],
				[clawGalleryCaption("lock-1", "/pics/lock.png", "Lock", "Locked")],
			);
			const connectors = createConnectorProvenanceResolver({
				workspaceRoot: workspace,
				datasources: { locked: { type: "clawgallery", connector: { configDir } } },
			});
			const source = "/screenshots/locked/images/lock-1";
			const stored = captureSourceVersion(source, { connectors });
			chmodSync(join(configDir, "images.jsonl"), 0o000);
			try {
				expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
					status: "access-denied",
					reason: "permission-denied",
				});
			} finally {
				chmodSync(join(configDir, "images.jsonl"), 0o644);
			}
		},
	);

	it("distinguishes a server-source connector", () => {
		const connectors = createConnectorProvenanceResolver({ workspaceRoot: workspace, datasources: { lark: true } });
		const source = "/lark/default/messages/msg-1";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toEqual({ kind: "server-source", connector: "lark", instanceId: "default" });
		const verifier = new SourceVerifier({ connectors });
		expect(verifier.verify(source, stored)).toMatchObject({ status: "server-source" });
		expect(verifier.verify(source, undefined)).toMatchObject({ status: "server-source" });
		expect(verifier.reads).toBe(0);
		expect(sourceCheckStatusLabel("server-source")).toBe("server source (not checked locally)");
	});

	it("locates the default discrawl archive from OS data directories", () => {
		const dataDir = join(root, "data");
		const dbDir = join(dataDir, "discrawl");
		mkdirSync(dbDir, { recursive: true });
		const dbPath = join(dbDir, "discrawl.db");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE guilds (id TEXT, name TEXT);
			CREATE TABLE channels (id TEXT, name TEXT);
			CREATE TABLE messages (
				id TEXT PRIMARY KEY, channel_id TEXT, guild_id TEXT, content TEXT,
				normalized_content TEXT, deleted_at TEXT
			);
			INSERT INTO guilds VALUES ('G1', 'Guild');
			INSERT INTO channels VALUES ('C1', 'general');
			INSERT INTO messages VALUES ('disc-1', 'C1', 'G1', 'discord default', 'discord default', NULL);
		`);
		db.close();
		const previousXdg = process.env.XDG_DATA_HOME;
		const previousLocalAppData = process.env.LOCALAPPDATA;
		process.env.XDG_DATA_HOME = dataDir;
		process.env.LOCALAPPDATA = dataDir;
		try {
			const connectors = createConnectorProvenanceResolver({
				workspaceRoot: workspace,
				datasources: { discord: { connector: { root: join(root, "discrawl-root") } } },
			});
			const source = "/discord/default/chunks/disc-1";
			const stored = captureSourceVersion(source, { connectors });

			expect(stored).toMatchObject({
				kind: "local-archive",
				connector: "discord",
				instanceId: "default",
				recordId: "disc-1",
				sha256: sha256("discord default"),
			});
			expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
				status: "local-copy-match",
			});
		} finally {
			if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = previousXdg;
			if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
			else process.env.LOCALAPPDATA = previousLocalAppData;
		}
	});

	it("compares chat archive messages by event ID and reports edits and deletions", () => {
		const dbPath = join(root, "telecrawl.db");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE messages (
				event_id TEXT PRIMARY KEY, chat_jid TEXT, chat_name TEXT, sender_name TEXT,
				ts REAL, text TEXT, deleted_at INTEGER DEFAULT 0
			);
			INSERT INTO messages (event_id, chat_jid, chat_name, sender_name, ts, text)
			VALUES ('evt-1', 'chat-1', 'Ops', 'Alex', 1760000000, 'first');
		`);
		db.close();
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { telegram: { connector: { databasePath: dbPath } } },
		});
		const source = "/telegram/default/chunks/evt-1";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toMatchObject({
			kind: "local-archive",
			connector: "telegram",
			instanceId: "default",
			recordId: "evt-1",
			sha256: sha256("first"),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
		});

		const edit = new DatabaseSync(dbPath);
		edit.prepare("UPDATE messages SET text = ? WHERE event_id = ?").run("changed", "evt-1");
		edit.close();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "modified",
			currentSha256: sha256("changed"),
		});

		const remove = new DatabaseSync(dbPath);
		remove.prepare("UPDATE messages SET deleted_at = 1 WHERE event_id = ?").run("evt-1");
		remove.close();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({ status: "deleted" });
	});

	it("locates Slack messages by channel and timestamp chunk ID", () => {
		const dbPath = join(root, "slacrawl.db");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE channels (id TEXT, name TEXT, workspace_id TEXT);
			CREATE TABLE users (id TEXT, real_name TEXT, name TEXT);
			CREATE TABLE messages (
				workspace_id TEXT, channel_id TEXT, ts TEXT, user_id TEXT,
				text TEXT, normalized_text TEXT, deleted_ts TEXT
			);
			INSERT INTO channels VALUES ('C1', 'general', 'W1');
			INSERT INTO users VALUES ('U1', 'Alex', 'alex');
			INSERT INTO messages VALUES ('W1', 'C1', '1700000000.000100', 'U1', 'hello', '', '');
		`);
		db.close();
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { slack: { connector: { databasePath: dbPath } } },
		});
		const source = "/slack/default/chunks/C1-1700000000-000100";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toMatchObject({
			kind: "local-archive",
			connector: "slack",
			recordId: "C1-1700000000-000100",
			sha256: sha256("hello"),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
		});
	});

	it("compares Notion pages by page ID", () => {
		const dbPath = join(root, "notcrawl.db");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE pages (id TEXT PRIMARY KEY, title TEXT, url TEXT, last_edited_time INTEGER, alive INTEGER);
			CREATE TABLE blocks (
				id TEXT PRIMARY KEY, page_id TEXT, type TEXT, text TEXT, display_order INTEGER, alive INTEGER
			);
			INSERT INTO pages VALUES ('pg-1', 'Plan', NULL, 1, 1);
			INSERT INTO blocks VALUES ('b1', 'pg-1', 'paragraph', 'alpha', 1, 1);
		`);
		db.close();
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { notion: { connector: { databasePath: dbPath } } },
		});
		const source = "/notion/default/chunks/pg-1";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toMatchObject({
			kind: "local-archive",
			connector: "notion",
			recordId: "pg-1",
			sha256: sha256("Plan\nalpha"),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
		});

		const edit = new DatabaseSync(dbPath);
		edit.prepare("UPDATE blocks SET text = ? WHERE id = ?").run("beta", "b1");
		edit.close();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "modified",
			currentSha256: sha256("Plan\nbeta"),
		});

		const remove = new DatabaseSync(dbPath);
		remove.prepare("UPDATE pages SET alive = 0 WHERE id = ?").run("pg-1");
		remove.close();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({ status: "deleted" });
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports an unreadable archive as access denied",
		() => {
			const dbPath = join(root, "notcrawl.db");
			const db = new DatabaseSync(dbPath);
			db.exec(`
				CREATE TABLE pages (id TEXT PRIMARY KEY, title TEXT, url TEXT, last_edited_time INTEGER, alive INTEGER);
				CREATE TABLE blocks (
					id TEXT PRIMARY KEY, page_id TEXT, type TEXT, text TEXT, display_order INTEGER, alive INTEGER
				);
				INSERT INTO pages VALUES ('pg-1', 'Plan', NULL, 1, 1);
				INSERT INTO blocks VALUES ('b1', 'pg-1', 'paragraph', 'alpha', 1, 1);
			`);
			db.close();
			const connectors = createConnectorProvenanceResolver({
				workspaceRoot: workspace,
				datasources: { notion: { connector: { databasePath: dbPath } } },
			});
			const source = "/notion/default/chunks/pg-1";
			const stored = captureSourceVersion(source, { connectors });
			chmodSync(dbPath, 0o000);
			try {
				expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
					status: "access-denied",
					reason: "permission-denied",
				});
			} finally {
				chmodSync(dbPath, 0o644);
			}
		},
	);

	it("compares Obsidian vault notes by document ID and blocks path escapes", () => {
		mkdirSync(join(vault, "Projects"), { recursive: true });
		const note = join(vault, "Projects", "Alpha.md");
		writeFileSync(note, "# Alpha\nfirst");
		writeFileSync(join(root, "outside.md"), "secret");
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { obsidian: { connector: { vaultPath: vault } } },
		});
		const source = "/obsidian/default/Projects/Alpha.md";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toMatchObject({
			kind: "local-archive",
			connector: "obsidian",
			recordId: "Projects/Alpha.md",
			sha256: sha256("# Alpha\nfirst"),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
		});

		writeFileSync(note, "# Alpha\nsecond");
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({ status: "modified" });

		unlinkSync(note);
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({ status: "deleted" });

		expect(captureSourceVersion("/obsidian/default/%2E%2E/outside.md", { connectors })).toBeUndefined();
		const traversal = {
			kind: "local-archive" as const,
			connector: "obsidian",
			instanceId: "default",
			recordId: "../outside.md",
			sha256: sha256("secret"),
		};
		expect(new SourceVerifier({ connectors }).verify(source, traversal)).toMatchObject({
			status: "unverifiable",
			reason: "archive-unavailable",
		});
	});

	it("compares mailcrawl chunks by chunk ID", () => {
		const dir = join(root, "mail");
		mkdirSync(dir, { recursive: true });
		const dbPath = join(dir, "archive.sqlite");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE messages (
				message_id TEXT PRIMARY KEY, account_id TEXT, mailbox TEXT, provider_key TEXT,
				thread_id TEXT, subject TEXT, from_address TEXT, to_addresses TEXT, date TEXT
			);
			CREATE TABLE chunks (
				chunk_id TEXT PRIMARY KEY, account_id TEXT, mailbox TEXT, message_id TEXT,
				thread_id TEXT, section TEXT, ordinal INTEGER, text TEXT
			);
			INSERT INTO messages VALUES
				('m1', 'acct', 'INBOX', 'pk1', 't1', 'Subject', 'a@test', '[]', '2026-01-01');
			INSERT INTO chunks VALUES
				('chunk-1', 'acct', 'INBOX', 'm1', 't1', 'latest', 0, 'body');
		`);
		db.close();
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { mailcrawl: { connector: { dataDir: dir } } },
		});
		const source = "/mailcrawl/default/chunks/chunk-1";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toMatchObject({
			kind: "local-archive",
			connector: "mailcrawl",
			recordId: "chunk-1",
			sha256: sha256("body"),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
		});

		const remove = new DatabaseSync(dbPath);
		remove.prepare("DELETE FROM chunks WHERE chunk_id = ?").run("chunk-1");
		remove.close();
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({ status: "deleted" });
	});

	it("classifies aliases by registration name and instance", () => {
		writeChunkStore("work", "work", [{ chunkId: "issue-1", content: "alias body" }]);
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { work: { type: "github" } },
		});
		const source = "/work/work/chunks/issue-1";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toMatchObject({
			kind: "local-archive",
			connector: "work",
			instanceId: "work",
			recordId: "issue-1",
			sha256: sha256("alias body"),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
		});
	});
	it("classifies an encoded Obsidian instance ID", () => {
		mkdirSync(join(vault, "Projects"), { recursive: true });
		writeFileSync(join(vault, "Projects", "Alpha.md"), "alpha");
		const connectors = createConnectorProvenanceResolver({
			workspaceRoot: workspace,
			datasources: { obsidian: { instanceId: "work#1", connector: { vaultPath: vault } } },
		});
		const source = "/obsidian/work%231/Projects/Alpha.md";
		const stored = captureSourceVersion(source, { connectors });

		expect(stored).toMatchObject({
			kind: "local-archive",
			connector: "obsidian",
			instanceId: "work#1",
			recordId: "Projects/Alpha.md",
			sha256: sha256("alpha"),
		});
		expect(new SourceVerifier({ connectors }).verify(source, stored)).toMatchObject({
			status: "local-copy-match",
		});
	});

	it("compares Discord, WhatsApp, Teams, iMessage, and Kakao archives by record ID", () => {
		const cases = [
			{
				name: "discord",
				dbName: "discord.db",
				options: (dbPath: string) => ({ databasePath: dbPath }),
				setup: (db: DatabaseSync) =>
					db.exec(`
						CREATE TABLE guilds (id TEXT, name TEXT);
						CREATE TABLE channels (id TEXT, name TEXT);
						CREATE TABLE messages (
							id TEXT PRIMARY KEY, channel_id TEXT, guild_id TEXT, content TEXT,
							normalized_content TEXT, deleted_at TEXT
						);
						INSERT INTO guilds VALUES ('G1', 'Guild');
						INSERT INTO channels VALUES ('C1', 'general');
						INSERT INTO messages VALUES ('disc-1', 'C1', 'G1', 'discord body', 'discord body', NULL);
					`),
				source: "/discord/default/chunks/disc-1",
				recordId: "disc-1",
				content: "discord body",
			},
			{
				name: "whatsapp",
				dbName: "whatsapp.db",
				options: (dbPath: string) => ({ databasePath: dbPath }),
				setup: (db: DatabaseSync) =>
					db.exec(`
						CREATE TABLE messages (
							event_id TEXT PRIMARY KEY, chat_jid TEXT, chat_name TEXT, sender_name TEXT,
							ts REAL, text TEXT, deleted_at INTEGER
						);
						INSERT INTO messages VALUES ('wa-1', 'chat', 'Chat', 'Alex', 1, 'whatsapp body', NULL);
					`),
				source: "/whatsapp/default/chunks/wa-1",
				recordId: "wa-1",
				content: "whatsapp body",
			},
			{
				name: "teams",
				dbName: "teams.db",
				options: (dbPath: string) => ({ databasePath: dbPath }),
				setup: (db: DatabaseSync) =>
					db.exec(`
						CREATE TABLE messages (
							event_id TEXT PRIMARY KEY, chat_jid TEXT, chat_name TEXT, sender_name TEXT,
							ts REAL, text TEXT, deleted_at INTEGER, content_type TEXT, account_key TEXT
						);
						INSERT INTO messages VALUES
							('teams-1', 'chat', 'Chat', 'Alex', 1, 'teams body', NULL, 'text/html', 'acct');
					`),
				source: "/teams/default/chunks/teams-1",
				recordId: "teams-1",
				content: "teams body",
			},
			{
				name: "imessage",
				dbName: "imessage.db",
				options: (dbPath: string) => ({ archivePath: dbPath }),
				setup: (db: DatabaseSync) =>
					db.exec(`
						CREATE TABLE messages (
							source_rowid INTEGER PRIMARY KEY, handle_rowid INTEGER, date INTEGER,
							date_retracted INTEGER, deleted_at TEXT, text TEXT
						);
						CREATE TABLE chat_messages (message_rowid INTEGER, chat_rowid INTEGER, deleted_at TEXT);
						CREATE TABLE chats (
							source_rowid INTEGER, display_name TEXT, room_name TEXT, chat_identifier TEXT,
							guid TEXT, deleted_at TEXT
						);
						CREATE TABLE handles (source_rowid INTEGER, deleted_at TEXT);
						INSERT INTO messages VALUES (42, NULL, 0, 0, NULL, 'imessage body');
					`),
				source: "/imessage/default/chunks/42",
				recordId: "42",
				content: "imessage body",
			},
			{
				name: "kakao",
				dbName: "archive.sqlite3",
				options: (dbPath: string) => ({ workspacePath: dirname(dbPath) }),
				setup: (db: DatabaseSync) =>
					db.exec(`
						CREATE TABLE chunks (
							chunk_id TEXT PRIMARY KEY, text TEXT, started_at TEXT, chat_id TEXT, chat_name TEXT
						);
						INSERT INTO chunks VALUES ('kakao-1', 'kakao body', '2026-01-01', 'chat', 'Chat');
					`),
				source: "/kakao/default/chunks/kakao-1",
				recordId: "kakao-1",
				content: "kakao body",
			},
		] as const;
		for (const item of cases) {
			const dbPath = join(root, item.dbName);
			const db = new DatabaseSync(dbPath);
			item.setup(db);
			db.close();
			const connectors = createConnectorProvenanceResolver({
				workspaceRoot: workspace,
				datasources: { [item.name]: { connector: item.options(dbPath) } },
			});
			const stored = captureSourceVersion(item.source, { connectors });
			expect(stored).toMatchObject({
				kind: "local-archive",
				connector: item.name,
				recordId: item.recordId,
				sha256: sha256(item.content),
			});
			expect(new SourceVerifier({ connectors }).verify(item.source, stored)).toMatchObject({
				status: "local-copy-match",
			});
		}
	});
});
