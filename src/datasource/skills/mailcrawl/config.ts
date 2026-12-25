import { chmodSync, mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export function validateMailcrawlInstanceId(instanceId: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(instanceId)) {
		throw new Error("mailcrawl instanceId must be a safe single path segment");
	}
}

export function mailcrawlArchivePath(dataDir: string | undefined, envDataDir: string | undefined): string {
	const dir = dataDir ?? envDataDir ?? process.env.MAILCRAWL_DATA_DIR ?? ".mailcrawl";
	return join(isAbsolute(dir) ? dir : resolve(dir), "archive.sqlite");
}

export function ensurePrivateMailcrawlDataDir(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") chmodSync(path, 0o700);
}
