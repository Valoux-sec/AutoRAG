import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ConnectorArchiveRead } from "../../../retrieval/source-provenance.ts";
import { clawGalleryDefaultConfigDir } from "./paths.ts";

export interface ClawGalleryArchiveOptions {
	readonly configDir?: string | undefined;
	readonly workspaceRoot?: string | undefined;
	readonly registrationName?: string | undefined;
	readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface ReadClawGalleryRecordOptions extends ClawGalleryArchiveOptions {
	readonly recordId: string;
}

interface ClawGalleryImageRecord {
	readonly id: string;
	readonly path: string;
	readonly sha256?: string;
	readonly active: boolean;
	readonly index: number;
}

interface ClawGalleryCaptionRecord {
	readonly imageId: string;
	readonly path: string;
	readonly sourceSha256?: string;
	readonly title: string;
	readonly description: string;
}

type JsonObjectLinesRead =
	| { readonly status: "found"; readonly rows: readonly Record<string, unknown>[] }
	| { readonly status: "missing" | "access-denied" | "unavailable" };

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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

export function resolveClawGalleryArchiveDir(options: ClawGalleryArchiveOptions): string | undefined {
	const configured = nonEmptyString(options.configDir);
	if (configured !== undefined) return resolve(configured);
	if (options.workspaceRoot !== undefined && options.registrationName !== undefined) {
		return clawGalleryDefaultConfigDir(options.workspaceRoot, options.registrationName);
	}
	let envDir: string | undefined;
	if (options.env !== undefined && "CLAWGALLERY_CONFIG_DIR" in options.env) {
		// buildControlledEnv deletes a key configured as undefined, so the child sees no value.
		envDir = nonEmptyString(options.env.CLAWGALLERY_CONFIG_DIR);
	} else {
		envDir = nonEmptyString(process.env.CLAWGALLERY_CONFIG_DIR);
	}
	if (envDir !== undefined) return resolve(envDir);
	const home = homedir();
	if (process.platform === "win32") {
		const appData = nonEmptyString(process.env.APPDATA);
		return join(appData ?? join(home, "AppData", "Roaming"), "clawgallery");
	}
	if (process.platform === "darwin") return join(home, "Library", "Application Support", "clawgallery");
	const xdg = nonEmptyString(process.env.XDG_CONFIG_HOME);
	return join(xdg ?? join(home, ".config"), "clawgallery");
}

function readJsonObjectLines(path: string): JsonObjectLinesRead {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const code = fileSystemErrorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
		if (isPermissionError(error)) return { status: "access-denied" };
		return { status: "unavailable" };
	}
	const rows: Record<string, unknown>[] = [];
	for (const line of text.split(/\r?\n/u)) {
		if (line.trim().length === 0) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (!isRecord(parsed)) return { status: "unavailable" };
			rows.push(parsed);
		} catch {
			return { status: "unavailable" };
		}
	}
	return { status: "found", rows };
}

function parseClawGalleryImages(
	rows: readonly Record<string, unknown>[],
): readonly ClawGalleryImageRecord[] | undefined {
	const images: ClawGalleryImageRecord[] = [];
	for (const [index, row] of rows.entries()) {
		const id = nonEmptyString(row.id);
		const path = nonEmptyString(row.path);
		if (id === undefined || path === undefined) return undefined;
		if (row.active !== undefined && typeof row.active !== "boolean") return undefined;
		const sha256 = row.sha256 === undefined ? undefined : nonEmptyString(row.sha256);
		if (row.sha256 !== undefined && sha256 === undefined) return undefined;
		images.push({
			id,
			path,
			active: row.active !== false,
			index,
			...(sha256 !== undefined ? { sha256 } : {}),
		});
	}
	return images;
}

function parseClawGalleryCaptions(
	rows: readonly Record<string, unknown>[],
): readonly ClawGalleryCaptionRecord[] | undefined {
	const captions: ClawGalleryCaptionRecord[] = [];
	for (const row of rows) {
		if (
			typeof row.image_id !== "string" ||
			typeof row.path !== "string" ||
			typeof row.title !== "string" ||
			typeof row.description !== "string" ||
			row.path.length === 0
		) {
			return undefined;
		}
		if (row.source_sha256 !== undefined && row.source_sha256 !== null && typeof row.source_sha256 !== "string") {
			return undefined;
		}
		const sourceSha256 = nonEmptyString(row.source_sha256 ?? undefined);
		captions.push({
			imageId: row.image_id,
			path: row.path,
			...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
			title: row.title,
			description: row.description,
		});
	}
	return captions;
}

function sameClawGalleryPath(a: string, b: string): boolean {
	return a === b || a.normalize("NFC") === b.normalize("NFC");
}

function isCurrentClawGalleryCaption(caption: ClawGalleryCaptionRecord, image: ClawGalleryImageRecord): boolean {
	if (caption.sourceSha256 !== undefined) return image.sha256 === caption.sourceSha256;
	return caption.imageId === image.id;
}

function clawGalleryRecordContent(
	image: ClawGalleryImageRecord,
	caption: ClawGalleryCaptionRecord | undefined,
): string {
	if (caption === undefined) return image.path;
	if (caption.title.length > 0 && caption.description.length > 0) {
		return `${caption.title}\n${caption.description}`;
	}
	if (caption.title.length > 0) return caption.title;
	if (caption.description.length > 0) return caption.description;
	return image.path;
}

export function readClawGalleryRecord(options: ReadClawGalleryRecordOptions): ConnectorArchiveRead {
	const configDir = resolveClawGalleryArchiveDir(options);
	if (configDir === undefined) return { status: "unavailable" };
	const imagesRead = readJsonObjectLines(join(configDir, "images.jsonl"));
	if (imagesRead.status === "missing") return { status: "unavailable" };
	if (imagesRead.status !== "found") return { status: imagesRead.status };
	const images = parseClawGalleryImages(imagesRead.rows);
	if (images === undefined) return { status: "unavailable" };
	const captionsRead = readJsonObjectLines(join(configDir, "captions.jsonl"));
	if (captionsRead.status === "access-denied" || captionsRead.status === "unavailable") {
		return { status: captionsRead.status };
	}
	let captions: readonly ClawGalleryCaptionRecord[] = [];
	if (captionsRead.status === "found") {
		const parsed = parseClawGalleryCaptions(captionsRead.rows);
		if (parsed === undefined) return { status: "unavailable" };
		captions = parsed;
	}
	const latestByPath = new Map<string, ClawGalleryImageRecord>();
	for (const image of images) latestByPath.set(image.path, image);
	let matched: ClawGalleryImageRecord | undefined;
	for (const image of latestByPath.values()) {
		if (!image.active) continue;
		if (image.id !== options.recordId && !sameClawGalleryPath(image.path, options.recordId)) continue;
		if (matched === undefined || image.index > matched.index) matched = image;
	}
	if (matched === undefined) return { status: "missing" };
	const image = matched;
	const latestCaptions = new Map<string, ClawGalleryCaptionRecord>();
	for (const caption of captions) latestCaptions.set(caption.path, caption);
	let caption = latestCaptions.get(image.path);
	if (caption === undefined) {
		for (const candidate of latestCaptions.values()) {
			if (sameClawGalleryPath(candidate.path, image.path)) {
				caption = candidate;
				break;
			}
		}
	}
	const current = caption !== undefined && isCurrentClawGalleryCaption(caption, image) ? caption : undefined;
	return { status: "found", content: clawGalleryRecordContent(image, current) };
}
