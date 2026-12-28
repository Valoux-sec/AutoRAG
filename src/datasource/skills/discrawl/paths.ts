import { isAbsolute, join, win32 } from "node:path";
import { resolveUserHome } from "../../../config/home.ts";
import { getEnvEntry } from "../../../process/controlled-env.ts";

export const AUTORAG_DIRNAME = ".autorag";
export const DATASOURCES_DIRNAME = "datasources";
export const DISCRAWL_DATASOURCE_DIRNAME = "discrawl";

export const DISCRAWL_SOURCE_KIND = "discord" as const;

export function discrawlDatasourceRoot(workspaceRoot: string): string {
	return join(workspaceRoot, AUTORAG_DIRNAME, DATASOURCES_DIRNAME, DISCRAWL_DATASOURCE_DIRNAME);
}

export function discrawlConfigPath(workspaceRoot: string): string {
	return join(discrawlDatasourceRoot(workspaceRoot), "config.toml");
}

export function discrawlDatabasePath(workspaceRoot: string): string {
	return join(discrawlDatasourceRoot(workspaceRoot), "discrawl.db");
}

export function discrawlStoreCandidates(
	workspaceRoot: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): readonly string[] {
	const home = resolveUserHome(env);
	const xdgDataHome = env.XDG_DATA_HOME;
	const localAppData = platform === "win32" ? getEnvEntry(env, "LOCALAPPDATA", "win32") : undefined;
	return [
		...(localAppData && (win32.isAbsolute(localAppData) || isAbsolute(localAppData))
			? [join(localAppData, "discrawl", "discrawl.db")]
			: []),
		...(xdgDataHome && isAbsolute(xdgDataHome) ? [join(xdgDataHome, "discrawl", "discrawl.db")] : []),
		join(home, "Library", "Application Support", "discrawl", "discrawl.db"),
		join(home, ".local", "share", "discrawl", "discrawl.db"),
		join(home, ".discrawl", "discrawl.db"),
		...(workspaceRoot === undefined
			? []
			: [join(workspaceRoot, AUTORAG_DIRNAME, DATASOURCES_DIRNAME, DISCRAWL_DATASOURCE_DIRNAME, "discrawl.db")]),
	];
}

export function discrawlSourcePath(instanceId: string, messageId: string): string {
	return `/${DISCRAWL_SOURCE_KIND}/${instanceId}/chunks/${messageId}`;
}

export function parseDiscrawlSourcePath(
	source: string,
): { readonly instanceId: string; readonly messageId: string } | undefined {
	const match = /^\/discord\/([^/]+)\/chunks\/([^/]+)$/.exec(source);
	if (match === null) return undefined;
	const [, instanceId, messageId] = match;
	if (instanceId === undefined || messageId === undefined) return undefined;
	return { instanceId, messageId };
}
