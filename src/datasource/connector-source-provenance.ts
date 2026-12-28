import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { normalizeVirtualPath } from "../retrieval/scope.ts";
import type {
	ConnectorArchiveRead,
	ConnectorSourceRef,
	ConnectorSourceResolver,
} from "../retrieval/source-provenance.ts";
import { datasourceChunkStorePath } from "./chunk-store.ts";
import { openReadOnlySqlite } from "./grep.ts";
import { readTomlDbPath, resolveCrawlerDbPath } from "./sidecar/config.ts";
import { CRAWLER_DESCRIPTORS } from "./sidecar/descriptors.ts";
import { readClawGalleryRecord } from "./skills/clawgallery/archive.ts";
import { discrawlConfigPath, discrawlDatabasePath, discrawlStoreCandidates } from "./skills/discrawl/paths.ts";
import type { DatasourceSkillConfig, DatasourcesConfig } from "./skills/factory.ts";
import { mailcrawlArchivePath } from "./skills/mailcrawl/config.ts";
import { resolveNotcrawlDbPath } from "./skills/notion/index.ts";
import { wombatCatalogPath } from "./skills/wombat/agents.ts";
import { canonicalDatasourceTemplate } from "./template-aliases.ts";

export interface ConnectorProvenanceResolverOptions {
	readonly workspaceRoot?: string | undefined;
	readonly datasources?: DatasourcesConfig | undefined;
}

interface ConnectorEntry {
	readonly connector: string;
	readonly registrationName: string;
	readonly template: string;
	readonly instanceId: string;
	readonly options: Readonly<Record<string, unknown>>;
}

const CHUNK_STORE_TEMPLATES: ReadonlySet<string> = new Set([
	"github",
	"github-gist",
	"rss",
	"apple-notes",
	"bookmarks",
]);
const CHAT_TEMPLATES: ReadonlySet<string> = new Set([
	"discord",
	"telegram",
	"whatsapp",
	"teams",
	"slack",
	"imessage",
	"kakao",
]);
const LOCAL_ARCHIVE_TEMPLATES: ReadonlySet<string> = new Set([
	...CHUNK_STORE_TEMPLATES,
	...CHAT_TEMPLATES,
	"obsidian",
	"notion",
	"mailcrawl",
	"wombat",
	"clawgallery",
]);
const SERVER_TEMPLATES: ReadonlySet<string> = new Set(["lark", "nogon"]);
const TRACKED_TEMPLATES: ReadonlySet<string> = new Set([...LOCAL_ARCHIVE_TEMPLATES, ...SERVER_TEMPLATES]);
const BUILTIN_CONNECTOR_SOURCE_TEMPLATES: ReadonlyMap<string, string> = new Map([
	...[...TRACKED_TEMPLATES].map((template) => [template, template] as const),
	["screenshots", "clawgallery"],
	["hister", "nogon"],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function fileSystemErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function isPermissionError(error: unknown): boolean {
	const code = fileSystemErrorCode(error);
	return code === "EACCES" || code === "EPERM";
}

function isWithinRoot(root: string, target: string): boolean {
	const relation = relative(root, target);
	return relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}

function decodePosixRelativePath(segments: readonly string[]): string | undefined {
	if (segments.length === 0) return undefined;
	const decoded: string[] = [];
	for (const segment of segments) {
		if (segment.length === 0) return undefined;
		let value: string;
		try {
			value = decodeURIComponent(segment);
		} catch {
			return undefined;
		}
		if (
			value.length === 0 ||
			value === "." ||
			value === ".." ||
			value.includes("/") ||
			value.includes("\\") ||
			value.includes("\0")
		) {
			return undefined;
		}
		decoded.push(value);
	}
	return decoded.join("/").normalize("NFC");
}

function decodeSourceSegment(segment: string): string | undefined {
	try {
		return decodeURIComponent(segment);
	} catch {
		return undefined;
	}
}

interface ConnectorSourcePath {
	readonly root: string;
	readonly instanceId: string;
	readonly rest: readonly string[];
}

function parseConnectorSourcePath(source: string): ConnectorSourcePath | undefined {
	if (source.length === 0 || source.includes("#")) return undefined;
	const normalized = normalizeVirtualPath(source);
	if (!normalized.startsWith("/") || normalized === "/") return undefined;
	const segments = normalized.slice(1).split("/");
	if (segments.length < 3) return undefined;
	const root = segments[0];
	const instanceId = segments[1];
	if (root === undefined || root.length === 0 || instanceId === undefined || instanceId.length === 0) {
		return undefined;
	}
	return { root, instanceId, rest: segments.slice(2) };
}

function chunkRecordId(rest: readonly string[]): string | undefined {
	const marker = rest.lastIndexOf("chunks");
	if (marker < 0 || marker === rest.length - 1) return undefined;
	return rest.slice(marker + 1).join("/");
}

function clawGalleryRecordId(rest: readonly string[]): string | undefined {
	if (rest[0] !== "images" || rest.length < 2) return undefined;
	const decoded = decodeSourceSegment(rest.slice(1).join("/"));
	return decoded !== undefined && decoded.length > 0 ? decoded : undefined;
}

function stringEnvMap(value: unknown): Readonly<Record<string, string | undefined>> | undefined {
	if (!isRecord(value)) return undefined;
	const entries: Array<[string, string | undefined]> = [];
	for (const [key, item] of Object.entries(value)) {
		if (typeof item === "string" || item === undefined) entries.push([key, item]);
	}
	return Object.fromEntries(entries);
}

export function createConnectorProvenanceResolver(
	options: ConnectorProvenanceResolverOptions = {},
): ConnectorSourceResolver {
	const workspaceRoot = options.workspaceRoot;
	const knownSourceTemplates = new Map(BUILTIN_CONNECTOR_SOURCE_TEMPLATES);
	const entriesByRoot = new Map<string, ConnectorEntry[]>();
	const add = (entry: ConnectorEntry): void => {
		const list = entriesByRoot.get(entry.connector);
		if (list === undefined) entriesByRoot.set(entry.connector, [entry]);
		else list.push(entry);
	};
	for (const [name, raw] of Object.entries(options.datasources ?? {})) {
		if (raw === false) continue;
		if (raw !== true && !isRecord(raw)) continue;
		const entry: DatasourceSkillConfig = raw === true ? {} : raw;
		const template = canonicalDatasourceTemplate(entry.type ?? name);
		if (!TRACKED_TEMPLATES.has(template)) continue;
		knownSourceTemplates.set(name, template);
		if (template === "clawgallery") knownSourceTemplates.set("screenshots", template);
		if (entry.enabled === false) continue;
		const instanceId = entry.instanceId ?? (entry.type !== undefined ? name : "default");
		const connectorOptions = isRecord(entry.connector) ? entry.connector : {};
		const configured: ConnectorEntry = {
			connector: name,
			registrationName: name,
			template,
			instanceId,
			options: connectorOptions,
		};
		add(configured);
		if (template === "clawgallery" && name !== "screenshots") {
			add({ ...configured, connector: "screenshots" });
		}
	}

	const findEntry = (connector: string, instanceId: string): ConnectorEntry | undefined =>
		entriesByRoot.get(connector)?.find((entry) => entry.instanceId === instanceId);

	function classify(source: string): ConnectorSourceRef | undefined {
		const parsed = parseConnectorSourcePath(source);
		if (parsed === undefined) return undefined;
		const { root, rest } = parsed;
		let instanceId = parsed.instanceId;
		let entry = findEntry(root, instanceId);
		if (entry === undefined) {
			const decodedInstance = decodeSourceSegment(instanceId);
			if (decodedInstance !== undefined && decodedInstance !== instanceId) {
				entry = findEntry(root, decodedInstance);
				if (entry !== undefined) instanceId = decodedInstance;
			}
		}
		if (entry === undefined) return undefined;
		if (SERVER_TEMPLATES.has(entry.template)) {
			return { kind: "server-source", connector: root, instanceId };
		}
		const recordId =
			entry.template === "obsidian"
				? decodePosixRelativePath(rest)
				: entry.template === "clawgallery"
					? (clawGalleryRecordId(rest) ?? chunkRecordId(rest))
					: chunkRecordId(rest);
		return {
			kind: "local-archive",
			connector: root,
			instanceId,
			...(recordId !== undefined ? { recordId } : {}),
		};
	}

	function classifyUnconfigured(source: string): ConnectorSourceRef | undefined {
		const parsed = parseConnectorSourcePath(source);
		if (parsed === undefined) return undefined;
		const template = knownSourceTemplates.get(parsed.root);
		if (template === undefined) return undefined;
		const decodedInstance = decodeSourceSegment(parsed.instanceId);
		const instanceId =
			decodedInstance !== undefined && decodedInstance.length > 0 ? decodedInstance : parsed.instanceId;
		if (SERVER_TEMPLATES.has(template)) {
			return { kind: "server-source", connector: parsed.root, instanceId };
		}
		const recordId =
			template === "obsidian"
				? decodePosixRelativePath(parsed.rest)
				: template === "clawgallery"
					? (clawGalleryRecordId(parsed.rest) ?? chunkRecordId(parsed.rest))
					: chunkRecordId(parsed.rest);
		return {
			kind: "local-archive",
			connector: parsed.root,
			instanceId,
			...(recordId !== undefined ? { recordId } : {}),
		};
	}

	function supportsLocalArchive(connector: string, instanceId: string): boolean {
		const entry = findEntry(connector, instanceId);
		return entry !== undefined && LOCAL_ARCHIVE_TEMPLATES.has(entry.template);
	}

	function readLocalRecord(ref: {
		readonly connector: string;
		readonly instanceId: string;
		readonly recordId: string;
	}): ConnectorArchiveRead {
		const entry = findEntry(ref.connector, ref.instanceId);
		if (entry === undefined || !LOCAL_ARCHIVE_TEMPLATES.has(entry.template)) return { status: "unavailable" };
		try {
			if (CHUNK_STORE_TEMPLATES.has(entry.template)) {
				return readChunkStoreRecord(workspaceRoot, entry, ref.recordId);
			}
			if (CHAT_TEMPLATES.has(entry.template)) return readChatArchiveRecord(entry, ref.recordId, workspaceRoot);
			if (entry.template === "obsidian") return readObsidianNote(entry, ref.recordId);
			if (entry.template === "notion") return readNotionPage(entry, ref.recordId);
			if (entry.template === "mailcrawl") return readMailcrawlChunk(entry, ref.recordId);
			if (entry.template === "wombat") return readWombatChunk(entry, ref.recordId);
			if (entry.template === "clawgallery") {
				return readClawGalleryRecord({
					...(typeof entry.options.configDir === "string" ? { configDir: entry.options.configDir } : {}),
					...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
					registrationName: entry.registrationName,
					...(isRecord(entry.options.env) ? { env: stringEnvMap(entry.options.env) ?? {} } : {}),
					recordId: ref.recordId,
				});
			}
			return { status: "unavailable" };
		} catch {
			return { status: "unavailable" };
		}
	}

	return { classify, classifyUnconfigured, supportsLocalArchive, readLocalRecord };
}

function readChunkStoreRecord(
	workspaceRoot: string | undefined,
	entry: ConnectorEntry,
	recordId: string,
): ConnectorArchiveRead {
	if (workspaceRoot === undefined) return { status: "unavailable" };
	const storePath = datasourceChunkStorePath(workspaceRoot, entry.connector, entry.instanceId);
	if (!existsSync(storePath)) return { status: "unavailable" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(storePath, "utf8"));
	} catch (error) {
		return isPermissionError(error) ? { status: "access-denied" } : { status: "unavailable" };
	}
	if (!isRecord(parsed) || !Array.isArray(parsed.chunks)) return { status: "unavailable" };
	for (const candidate of parsed.chunks) {
		if (!isRecord(candidate) || candidate.chunkId !== recordId) continue;
		return typeof candidate.content === "string"
			? { status: "found", content: candidate.content }
			: { status: "unavailable" };
	}
	return { status: "missing" };
}

type ReadOnlyArchiveDb = NonNullable<ReturnType<typeof openReadOnlySqlite>>;

function readSqliteArchive(
	dbPath: string,
	read: (db: ReadOnlyArchiveDb) => ConnectorArchiveRead,
): ConnectorArchiveRead {
	if (!existsSync(dbPath)) return { status: "unavailable" };
	try {
		accessSync(dbPath, constants.R_OK);
	} catch (error) {
		return isPermissionError(error) ? { status: "access-denied" } : { status: "unavailable" };
	}
	const db = openReadOnlySqlite(dbPath);
	if (db === undefined) return { status: "unavailable" };
	try {
		return read(db);
	} catch (error) {
		return isPermissionError(error) ? { status: "access-denied" } : { status: "unavailable" };
	} finally {
		db.close();
	}
}

function readChatArchiveRecord(
	entry: ConnectorEntry,
	recordId: string,
	workspaceRoot: string | undefined,
): ConnectorArchiveRead {
	const dbPath = resolveChatArchivePath(entry, workspaceRoot);
	if (dbPath === undefined || dbPath.length === 0) return { status: "unavailable" };
	return readSqliteArchive(dbPath, (db) => {
		const descriptor = CRAWLER_DESCRIPTORS[entry.template as keyof typeof CRAWLER_DESCRIPTORS];
		const where =
			entry.template === "slack"
				? "(m.channel_id || '-' || replace(cast(m.ts as text), '.', '-')) = ?"
				: `${descriptor.keyExpression} = ?`;
		const row = db
			.prepare(
				`select (${descriptor.textExpression}) as content from ${descriptor.fromClause} where (${where}) and (${descriptor.liveWhere}) limit 1`,
			)
			.get(recordId) as { readonly content?: unknown } | undefined;
		if (row === undefined) return { status: "missing" };
		return { status: "found", content: String(row.content ?? "") };
	});
}

function resolveChatArchivePath(entry: ConnectorEntry, workspaceRoot: string | undefined): string | undefined {
	const connector = entry.options;
	switch (entry.template) {
		case "discord":
			return resolveDiscordArchivePath(connector, workspaceRoot);
		case "telegram":
			return resolveCrawlerDbPath(
				CRAWLER_DESCRIPTORS.telegram,
				connector,
				join(homedir(), ".telecrawl", "telecrawl.db"),
			);
		case "whatsapp":
			return resolveCrawlerDbPath(
				CRAWLER_DESCRIPTORS.whatsapp,
				connector,
				join(homedir(), ".wacrawl", "wacrawl.db"),
			);
		case "teams":
			return resolveCrawlerDbPath(
				CRAWLER_DESCRIPTORS.teams,
				connector,
				join(homedir(), ".teamscrawl", "teamscrawl.db"),
			);
		case "slack":
			return resolveCrawlerDbPath(CRAWLER_DESCRIPTORS.slack, connector, join(homedir(), ".slacrawl", "slacrawl.db"));
		case "imessage":
			return resolveCrawlerDbPath(
				CRAWLER_DESCRIPTORS.imessage,
				connector,
				nonEmptyString(connector.archivePath) ?? join(homedir(), ".imsgcrawl", "archive.db"),
			);
		case "kakao": {
			const dataDir =
				nonEmptyString(connector.workspacePath) ?? join(homedir(), "Library", "Application Support", "katok");
			return resolveCrawlerDbPath(CRAWLER_DESCRIPTORS.kakao, connector, join(dataDir, "archive.sqlite3"));
		}
		default:
			return undefined;
	}
}

function resolveDiscordArchivePath(
	connector: Readonly<Record<string, unknown>>,
	workspaceRoot: string | undefined,
): string | undefined {
	const workspace = nonEmptyString(connector.workspacePath) ?? nonEmptyString(connector.root) ?? workspaceRoot;
	const configPath = nonEmptyString(connector.configPath);
	const defaultDb =
		(configPath !== undefined ? readTomlDbPath(configPath) : undefined) ??
		(workspace !== undefined ? readTomlDbPath(discrawlConfigPath(workspace)) : undefined) ??
		discrawlStoreCandidates(workspace).find((candidate) => existsSync(candidate)) ??
		(workspace !== undefined ? discrawlDatabasePath(workspace) : undefined);
	return defaultDb === undefined ? undefined : resolveCrawlerDbPath(CRAWLER_DESCRIPTORS.discord, connector, defaultDb);
}

function readObsidianNote(entry: ConnectorEntry, recordId: string): ConnectorArchiveRead {
	const vaultPath = nonEmptyString(entry.options.vaultPath);
	if (vaultPath === undefined) return { status: "unavailable" };
	const segments = recordId.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
		return { status: "unavailable" };
	}
	const root = resolve(vaultPath);
	const target = resolve(root, ...segments);
	if (!isWithinRoot(root, target)) return { status: "unavailable" };
	try {
		if (!statSync(target).isFile()) return { status: "missing" };
		return { status: "found", content: readFileSync(target, "utf8") };
	} catch (error) {
		const code = fileSystemErrorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
		if (code === "EACCES" || code === "EPERM") return { status: "access-denied" };
		return { status: "unavailable" };
	}
}

function readNotionPage(entry: ConnectorEntry, recordId: string): ConnectorArchiveRead {
	const databasePath = nonEmptyString(entry.options.databasePath);
	const configPath = nonEmptyString(entry.options.configPath);
	const dbPath = resolveNotcrawlDbPath({
		...(databasePath !== undefined ? { databasePath } : {}),
		...(configPath !== undefined ? { configPath } : {}),
	});
	return readSqliteArchive(dbPath, (db) => {
		const page = db.prepare("select title from pages where id = ? and alive = 1").get(recordId) as
			| { readonly title?: unknown }
			| undefined;
		if (page === undefined) return { status: "missing" };
		const blocks = db
			.prepare(
				"select text from blocks where page_id = ? and alive = 1 and text is not null order by display_order asc, id asc",
			)
			.all(recordId) as Array<{ readonly text?: unknown }>;
		const content = [String(page.title ?? ""), ...blocks.map((block) => String(block.text ?? ""))].join("\n");
		return { status: "found", content };
	});
}

function readMailcrawlChunk(entry: ConnectorEntry, recordId: string): ConnectorArchiveRead {
	const env = isRecord(entry.options.env) ? entry.options.env : undefined;
	const dbPath = mailcrawlArchivePath(nonEmptyString(entry.options.dataDir), nonEmptyString(env?.MAILCRAWL_DATA_DIR));
	return readSqliteArchive(dbPath, (db) => {
		const row = db
			.prepare(
				"select c.text as content from chunks c join messages m on m.message_id = c.message_id where c.chunk_id = ? limit 1",
			)
			.get(recordId) as { readonly content?: unknown } | undefined;
		if (row === undefined) return { status: "missing" };
		return { status: "found", content: String(row.content ?? "") };
	});
}

function readWombatChunk(entry: ConnectorEntry, recordId: string): ConnectorArchiveRead {
	const dataDir = typeof entry.options.dataDir === "string" ? entry.options.dataDir : undefined;
	const env = stringEnvMap(entry.options.env);
	const dbPath = wombatCatalogPath({
		...(dataDir !== undefined ? { dataDir } : {}),
		...(env !== undefined ? { env } : {}),
	});
	return readSqliteArchive(dbPath, (db) => {
		const row = db
			.prepare(
				"select c.text as content from chunks c join sessions s on s.catalog_key = c.catalog_key where c.chunk_id = ? limit 1",
			)
			.get(recordId) as { readonly content?: unknown } | undefined;
		if (row === undefined) return { status: "missing" };
		return { status: "found", content: String(row.content ?? "") };
	});
}
