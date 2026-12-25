import type { Embedder } from "../embedding/embedder.ts";
import {
	isVerifiedSourceStatus,
	type SourceCheckReason,
	type SourceCheckStatus,
	type SourceVerification,
	sourceVersionIdentity,
} from "../retrieval/source-provenance.ts";
import type { JudgedEvidenceRecord } from "./judged-evidence.ts";
import type { RetrievalInsight, RetrievalMemory } from "./memory.ts";
import { CURRENT_CONVERSATION_RECORD_LIMIT, renderMemoryContext } from "./renderer.ts";
import { findSimilarQuestions, SIMILAR_QUESTION_LIMIT, type SimilarQuestion } from "./similar-queries.ts";

export interface MemoryContextOptions {
	readonly conversationId: string;
	readonly isVisible?: (record: JudgedEvidenceRecord) => boolean;
	readonly isInsightVisible?: (insight: RetrievalInsight) => boolean;
	readonly embedder?: Embedder;
	readonly vectorStorePath?: string;
	readonly verifySource?: (record: JudgedEvidenceRecord) => SourceVerification | undefined;
}

export interface ReusedSourceIssue {
	readonly source: string;
	readonly status: SourceCheckStatus;
	readonly reason?: SourceCheckReason;
}

export interface MemoryContext {
	readonly text: string;
	readonly empty: boolean;
	readonly current: readonly JudgedEvidenceRecord[];
	readonly related: readonly SimilarQuestion[];
	readonly similar: readonly SimilarQuestion[];
	readonly currentCount: number;
	readonly similarCount: number;
	readonly insightCount: number;
	readonly sourceIssues: readonly ReusedSourceIssue[];
	readonly fallbackReason?: string;
}

export async function loadMemoryContext(
	memory: RetrievalMemory,
	query: string,
	options: MemoryContextOptions,
): Promise<MemoryContext> {
	const { isVisible, verifySource } = options;
	const currentConversation = memory.getConversationEvidence(options.conversationId);
	const pastEvidence = memory.getJudgedEvidence();
	const visibleCurrent = isVisible === undefined ? currentConversation : currentConversation.filter(isVisible);
	const past = isVisible === undefined ? pastEvidence : pastEvidence.filter(isVisible);
	const verificationCache = new Map<string, SourceVerification | undefined>();
	const sourceIssues: ReusedSourceIssue[] = [];
	const issueKeys = new Set<string>();
	const isCurrentEvidence = (record: JudgedEvidenceRecord): boolean => {
		if (verifySource === undefined) return true;
		const cacheKey = `${record.source.normalize("NFC")}\0${sourceVersionIdentity(record.sourceVersion)}`;
		let verification = verificationCache.get(cacheKey);
		if (!verificationCache.has(cacheKey)) {
			verification = verifySource(record);
			verificationCache.set(cacheKey, verification);
		}
		if (verification === undefined || isVerifiedSourceStatus(verification.status)) return true;
		const issueKey = `${record.source.normalize("NFC")}\0${verification.status}\0${verification.reason ?? ""}`;
		if (!issueKeys.has(issueKey)) {
			issueKeys.add(issueKey);
			sourceIssues.push({
				source: record.source,
				status: verification.status,
				...(verification.status === "unverifiable" && verification.reason !== undefined
					? { reason: verification.reason }
					: {}),
			});
		}
		return false;
	};
	const current = visibleCurrent.filter(isCurrentEvidence);
	const currentQuestions = new Set(current.map((record) => record.question)).size;
	const similarResult = await findSimilarQuestions(past, query, {
		limit: SIMILAR_QUESTION_LIMIT + currentQuestions,
		...(options.embedder !== undefined ? { embedder: options.embedder } : {}),
		...(options.vectorStorePath !== undefined ? { vectorStorePath: options.vectorStorePath } : {}),
	});
	const verifiedQuestions = similarResult.questions
		.map((question) => ({ ...question, records: question.records.filter(isCurrentEvidence) }))
		.filter((question) => question.records.length > 0);
	const related = verifiedQuestions.slice(0, SIMILAR_QUESTION_LIMIT);
	const similar = verifiedQuestions
		.map((question) => ({
			...question,
			records: question.records.filter((record) => record.conversationId !== options.conversationId),
		}))
		.filter((question) => question.records.length > 0)
		.slice(0, SIMILAR_QUESTION_LIMIT);
	const matchedInsights = memory.getInsights(query);
	const insights =
		options.isInsightVisible === undefined ? matchedInsights : matchedInsights.filter(options.isInsightVisible);
	const text = renderMemoryContext({
		current,
		similar,
		insights,
		...(sourceIssues.length > 0 ? { sourceIssues } : {}),
	});
	return {
		text,
		empty: current.length === 0 && similar.length === 0 && insights.length === 0 && sourceIssues.length === 0,
		current,
		related,
		similar,
		currentCount: Math.min(current.length, CURRENT_CONVERSATION_RECORD_LIMIT),
		similarCount: similar.length,
		insightCount: insights.length,
		sourceIssues,
		...(similarResult.fallbackReason !== undefined ? { fallbackReason: similarResult.fallbackReason } : {}),
	};
}
