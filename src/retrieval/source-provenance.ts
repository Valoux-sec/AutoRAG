import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, win32 } from "node:path";
import { createPathExclusionMatcher } from "../filesystem/path-exclusions.ts";

export interface LocalFileSourceVersion {
	readonly kind: "local-file";
	/** File identity token at capture time: `${size}:${mtimeMs}`. */
	readonly version: string;
	/** SHA-256 of the whole source file at capture time. */
	readonly sha256: string;
}

export interface LocalArchiveSourceVersion {
	readonly kind: "local-archive";
	readonly connector: string;
	readonly instanceId: string;
	readonly recordId: string;
	readonly sha256: string;
}

export interface ServerSourceVersion {
	readonly kind: "server-source";
	readonly connector: string;
	readonly instanceId: string;
}

export type SourceVersion = LocalFileSourceVersion | LocalArchiveSourceVersion | ServerSourceVersion;

type ConnectorSourceKind = "local-archive" | "server-source";

export interface ConnectorSourceRef {
	readonly kind: ConnectorSourceKind;
	readonly connector: string;
	readonly instanceId: string;
	readonly recordId?: string;
}

export type ConnectorArchiveRead =
	| { readonly status: "found"; readonly content: string }
	| { readonly status: "missing" }
	| { readonly status: "access-denied" }
	| { readonly status: "unavailable" };

export interface ConnectorSourceResolver {
	classify(source: string): ConnectorSourceRef | undefined;
	/** Classify a source from a known connector namespace when that connector is not configured. */
	classifyUnconfigured?(source: string): ConnectorSourceRef | undefined;
	supportsLocalArchive(connector: string, instanceId: string): boolean;
	readLocalRecord(ref: {
		readonly connector: string;
		readonly instanceId: string;
		readonly recordId: string;
	}): ConnectorArchiveRead;
}

export type SourceCheckStatus =
	| "unchanged"
	| "local-copy-match"
	| "modified"
	| "deleted"
	| "access-denied"
	| "server-source"
	| "unverifiable";

export type SourceCheckReason =
	| "excluded"
	| "outside-search-scope"
	| "permission-denied"
	| "not-a-regular-file"
	| "missing-source-version"
	| "archive-unavailable"
	| "archive-not-supported";

export interface SourceVerification {
	readonly status: SourceCheckStatus;
	readonly checkedAt: number;
	readonly reason?: SourceCheckReason;
	readonly currentVersion?: string;
	readonly currentSha256?: string;
}

export interface SourceScope {
	readonly searchPaths?: readonly string[];
	readonly excludePaths?: readonly string[];
}

export interface SourceProbeOptions {
	readonly scope?: SourceScope;
	readonly now?: () => number;
	readonly connectors?: ConnectorSourceResolver;
}

export interface SourceCaptureCacheEntry {
	readonly version: string;
	readonly sourceVersion: LocalFileSourceVersion;
}

export type SourceCaptureCache = Map<string, SourceCaptureCacheEntry>;

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const GLOB_PATTERN = /[*?[]/u;
const HASH_CHUNK_BYTES = 64 * 1024;
const PLATFORM_PATHS = process.platform === "win32" ? win32 : posix;

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export function isLocalFileSourceVersion(value: unknown): value is LocalFileSourceVersion {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		candidate.kind === "local-file" &&
		typeof candidate.version === "string" &&
		candidate.version.length > 0 &&
		typeof candidate.sha256 === "string" &&
		SHA256_PATTERN.test(candidate.sha256)
	);
}

function isLocalArchiveSourceVersion(value: unknown): value is LocalArchiveSourceVersion {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		candidate.kind === "local-archive" &&
		isNonEmptyString(candidate.connector) &&
		isNonEmptyString(candidate.instanceId) &&
		isNonEmptyString(candidate.recordId) &&
		typeof candidate.sha256 === "string" &&
		SHA256_PATTERN.test(candidate.sha256)
	);
}

function isServerSourceVersion(value: unknown): value is ServerSourceVersion {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		candidate.kind === "server-source" &&
		isNonEmptyString(candidate.connector) &&
		isNonEmptyString(candidate.instanceId)
	);
}

export function normalizeSourceVersion(value: unknown): SourceVersion | undefined {
	if (isLocalFileSourceVersion(value)) {
		return { kind: "local-file", version: value.version, sha256: value.sha256 };
	}
	if (isLocalArchiveSourceVersion(value)) {
		return {
			kind: "local-archive",
			connector: value.connector,
			instanceId: value.instanceId,
			recordId: value.recordId,
			sha256: value.sha256,
		};
	}
	if (isServerSourceVersion(value)) {
		return { kind: "server-source", connector: value.connector, instanceId: value.instanceId };
	}
	return undefined;
}

export function sourceVersionIdentity(version: SourceVersion | undefined): string {
	if (version === undefined) return "";
	switch (version.kind) {
		case "local-file":
			return `local-file\0${version.version}\0${version.sha256}`;
		case "local-archive":
			return `local-archive\0${version.connector}\0${version.instanceId}\0${version.recordId}\0${version.sha256}`;
		case "server-source":
			return `server-source\0${version.connector}\0${version.instanceId}`;
	}
}

export function sourceVersionEquals(a: SourceVersion | undefined, b: SourceVersion | undefined): boolean {
	return sourceVersionIdentity(a) === sourceVersionIdentity(b);
}

export function sourceCheckStatusLabel(status: SourceCheckStatus, reason?: SourceCheckReason): string {
	switch (status) {
		case "unchanged":
			return "unchanged";
		case "local-copy-match":
			return "local copy match";
		case "modified":
			return "modified";
		case "deleted":
			return "deleted";
		case "access-denied":
			return "access denied";
		case "server-source":
			return "server source (not checked locally)";
		case "unverifiable":
			if (reason === "archive-unavailable") return "unverifiable (local archive unavailable)";
			if (reason === "archive-not-supported") return "unverifiable (local archive not supported)";
			return "unverifiable (no recorded version)";
	}
}

export function isVerifiedSourceStatus(status: SourceCheckStatus): boolean {
	return status === "unchanged" || status === "local-copy-match";
}

function isLocalPath(source: string): boolean {
	return isAbsolute(source) && !URL_PATTERN.test(source);
}

function scopeNormalize(path: string): string {
	const absolute = PLATFORM_PATHS.resolve(path).normalize("NFC");
	return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function pathVariants(path: string): string[] {
	const variants = [scopeNormalize(path)];
	try {
		const real = scopeNormalize(realpathSync(path));
		if (!variants.includes(real)) variants.push(real);
	} catch {
		// A missing or unreadable path keeps its spelled form; the existence check reports its status later.
	}
	return variants;
}

function isWithinRoot(root: string, target: string): boolean {
	const relation = PLATFORM_PATHS.relative(root, target);
	return (
		relation === "" ||
		(relation !== ".." && !relation.startsWith(`..${PLATFORM_PATHS.sep}`) && !PLATFORM_PATHS.isAbsolute(relation))
	);
}

function scopeBlockReason(
	source: string,
	scope: SourceScope | undefined,
): "excluded" | "outside-search-scope" | undefined {
	if (scope === undefined) return undefined;
	const targets = pathVariants(source);
	const excludePaths = scope.excludePaths ?? [];
	if (excludePaths.length > 0) {
		const excluded = createPathExclusionMatcher(
			excludePaths.flatMap((entry) => (GLOB_PATTERN.test(entry) ? [entry] : pathVariants(entry))),
		);
		if (targets.some((target) => excluded(target))) return "excluded";
	}
	if (scope.searchPaths !== undefined) {
		if (scope.searchPaths.length === 0) return "outside-search-scope";
		const roots = scope.searchPaths.flatMap((root) => pathVariants(root));
		if (!targets.some((target) => roots.some((root) => isWithinRoot(root, target)))) {
			return "outside-search-scope";
		}
	}
	return undefined;
}

function fileSystemErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function statusFromError(error: unknown): SourceCheckStatus {
	const code = fileSystemErrorCode(error);
	if (code === "ENOENT" || code === "ENOTDIR") return "deleted";
	if (code === "EACCES" || code === "EPERM") return "access-denied";
	return "unverifiable";
}

function sourceVersionToken(size: number, mtimeMs: number): string {
	return `${size}:${mtimeMs}`;
}

function sha256Text(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

type HashFileResult = { readonly sha256: string } | { readonly status: SourceCheckStatus };

function hashFile(path: string, onRead: () => void): HashFileResult {
	let descriptor: number | undefined;
	try {
		descriptor = openSync(path, "r");
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
		for (;;) {
			const bytes = readSync(descriptor, buffer, 0, buffer.length, null);
			if (bytes <= 0) break;
			hash.update(buffer.subarray(0, bytes));
		}
		onRead();
		return { sha256: hash.digest("hex") };
	} catch (error) {
		return { status: statusFromError(error) };
	} finally {
		if (descriptor !== undefined) {
			try {
				closeSync(descriptor);
			} catch {
				// Closing a read-only descriptor cannot affect the verification result.
			}
		}
	}
}

/**
 * Capture the version and SHA-256 of a local source file. Returns undefined
 * for URLs, virtual datasource paths, missing or unreadable sources. When a
 * shared cache is given, several chunks of the same unchanged file hash once.
 */
export function captureLocalSourceVersion(
	source: string,
	cache?: SourceCaptureCache,
): LocalFileSourceVersion | undefined {
	if (!isLocalPath(source)) return undefined;
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(source);
	} catch {
		return undefined;
	}
	if (!stat.isFile()) return undefined;
	const version = sourceVersionToken(stat.size, stat.mtimeMs);
	const key = source.normalize("NFC");
	const cached = cache?.get(key);
	if (cached !== undefined && cached.version === version) return cached.sourceVersion;
	const hashed = hashFile(source, () => undefined);
	if (!("sha256" in hashed)) return undefined;
	const sourceVersion: LocalFileSourceVersion = { kind: "local-file", version, sha256: hashed.sha256 };
	cache?.set(key, { version, sourceVersion });
	return sourceVersion;
}

export interface CaptureSourceVersionOptions {
	readonly connectors?: ConnectorSourceResolver;
	readonly cache?: SourceCaptureCache;
}

function readConnectorRecord(
	connectors: ConnectorSourceResolver,
	connector: string,
	instanceId: string,
	recordId: string,
): ConnectorArchiveRead {
	try {
		return connectors.readLocalRecord({ connector, instanceId, recordId });
	} catch {
		return { status: "unavailable" };
	}
}

export function captureSourceVersion(
	source: string,
	options: CaptureSourceVersionOptions = {},
): SourceVersion | undefined {
	const local = captureLocalSourceVersion(source, options.cache);
	if (local !== undefined) return local;
	const connectors = options.connectors;
	const classified = connectors?.classify(source);
	if (connectors === undefined || classified === undefined) return undefined;
	if (classified.kind === "server-source") {
		return { kind: "server-source", connector: classified.connector, instanceId: classified.instanceId };
	}
	const recordId = classified.recordId;
	if (recordId === undefined) return undefined;
	if (!connectors.supportsLocalArchive(classified.connector, classified.instanceId)) return undefined;
	const read = readConnectorRecord(connectors, classified.connector, classified.instanceId, recordId);
	if (read.status !== "found") return undefined;
	return {
		kind: "local-archive",
		connector: classified.connector,
		instanceId: classified.instanceId,
		recordId,
		sha256: sha256Text(read.content),
	};
}

function verifyConnectorVersion(
	stored: LocalArchiveSourceVersion | ServerSourceVersion,
	connectors: ConnectorSourceResolver | undefined,
	now: () => number,
	onRead: () => void,
): SourceVerification {
	if (stored.kind === "server-source") return { status: "server-source", checkedAt: now() };
	if (connectors === undefined) {
		return { status: "unverifiable", checkedAt: now(), reason: "archive-unavailable" };
	}
	onRead();
	const read = readConnectorRecord(connectors, stored.connector, stored.instanceId, stored.recordId);
	switch (read.status) {
		case "found": {
			const sha256 = sha256Text(read.content);
			if (sha256 === stored.sha256) {
				return { status: "local-copy-match", checkedAt: now(), currentSha256: sha256 };
			}
			return { status: "modified", checkedAt: now(), currentSha256: sha256 };
		}
		case "missing":
			return { status: "deleted", checkedAt: now() };
		case "access-denied":
			return { status: "access-denied", checkedAt: now(), reason: "permission-denied" };
		case "unavailable":
			return { status: "unverifiable", checkedAt: now(), reason: "archive-unavailable" };
	}
}

function verifyUnversionedConnector(
	classified: ConnectorSourceRef,
	connectors: ConnectorSourceResolver,
	now: () => number,
): SourceVerification {
	if (classified.kind === "server-source") return { status: "server-source", checkedAt: now() };
	if (!connectors.supportsLocalArchive(classified.connector, classified.instanceId)) {
		return { status: "unverifiable", checkedAt: now(), reason: "archive-not-supported" };
	}
	return { status: "unverifiable", checkedAt: now(), reason: "missing-source-version" };
}

function verifyUncached(
	source: string,
	stored: SourceVersion | undefined,
	options: SourceProbeOptions,
	onRead: () => void,
): SourceVerification | undefined {
	const now = options.now ?? Date.now;
	const connectors = options.connectors;
	if (stored !== undefined && (stored.kind === "local-archive" || stored.kind === "server-source")) {
		return verifyConnectorVersion(stored, connectors, now, onRead);
	}
	const localStored = stored?.kind === "local-file" ? stored : undefined;
	if (localStored === undefined) {
		const classified = connectors?.classify(source);
		if (classified !== undefined && connectors !== undefined && !(isLocalPath(source) && existsSync(source))) {
			return verifyUnversionedConnector(classified, connectors, now);
		}
		const unconfigured = connectors?.classifyUnconfigured?.(source);
		if (unconfigured !== undefined && !(isLocalPath(source) && existsSync(source))) {
			return {
				status: "unverifiable",
				checkedAt: now(),
				reason: unconfigured.kind === "server-source" ? "missing-source-version" : "archive-unavailable",
			};
		}
		if (!isLocalPath(source)) return undefined;
		if (scopeBlockReason(source, options.scope) !== undefined) return undefined;
		return { status: "unverifiable", checkedAt: now() };
	}
	const blocked = scopeBlockReason(source, options.scope);
	if (blocked !== undefined) return { status: "access-denied", checkedAt: now(), reason: blocked };
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(source);
	} catch (error) {
		const status = statusFromError(error);
		return {
			status,
			checkedAt: now(),
			...(status === "access-denied" ? { reason: "permission-denied" as const } : {}),
		};
	}
	const currentVersion = sourceVersionToken(stat.size, stat.mtimeMs);
	if (!stat.isFile()) {
		return { status: "modified", checkedAt: now(), reason: "not-a-regular-file", currentVersion };
	}
	const hashed = hashFile(source, onRead);
	if (!("sha256" in hashed)) {
		return {
			status: hashed.status,
			checkedAt: now(),
			...(hashed.status === "access-denied" ? { reason: "permission-denied" as const } : {}),
		};
	}
	if (hashed.sha256 === localStored.sha256) {
		return { status: "unchanged", checkedAt: now(), currentVersion, currentSha256: hashed.sha256 };
	}
	return { status: "modified", checkedAt: now(), currentVersion, currentSha256: hashed.sha256 };
}

export class SourceVerifier {
	private readonly options: SourceProbeOptions;
	private readonly cache = new Map<string, SourceVerification | undefined>();
	private readCount = 0;

	constructor(options: SourceProbeOptions = {}) {
		this.options = options;
	}

	get reads(): number {
		return this.readCount;
	}

	verify(source: string, stored: SourceVersion | undefined): SourceVerification | undefined {
		const key = `${source.normalize("NFC")}\0${sourceVersionIdentity(stored)}`;
		if (this.cache.has(key)) return this.cache.get(key);
		const verification = verifyUncached(source, stored, this.options, () => {
			this.readCount += 1;
		});
		this.cache.set(key, verification);
		return verification;
	}
}
