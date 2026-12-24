export interface Page<T> { items: T[]; total: number; page: number; pageSize: number }
export interface Option { value: string; label: string }
export interface JobOptions { categories: Option[]; employmentTypes: Option[]; skills: { name: string; category: string }[] }
export interface Enterprise {
  id: string; code: string; name: string; description: string; isVerified: boolean;
  role: "owner" | "reviewer" | "hr";
  canManageTeam?: boolean;
  departmentId?: string | null; departmentName?: string | null;
}
export interface RequirementInput { rawText: string; skillName: string; weight: number; isRequired: boolean;
  sourceQuote?: string | null; sourceStart?: number | null; sourceEnd?: number | null }
export interface JobDraftRequirement extends RequirementInput {
  sourceQuote: string; sourceStart: number; sourceEnd: number;
  evidenceRequest?: string; verificationQuestion?: string; weightReason?: string;
}
export interface JobDraftResult {
  normalizedDescription?: string; // Older servers are rejected explicitly during draft adoption.
  requirements: JobDraftRequirement[]; model: string; usage: { input_tokens?: number; output_tokens?: number } | null;
  confirmed: boolean;
}
export interface JobRequirement extends RequirementInput { id: string; skillId: string | null; normalizedStatus: string }
export interface JobSummary {
  id: string; title: string; companyName: string; description: string; status: string;
  category: string; city: string; employmentType: string; requirementCount: number; createdAt: string;
  staffingStatus?: "ready" | "pending_assignment" | "missing_hr" | "missing_reviewer";
  // Curated experience sample rather than a real vacancy; the flag comes from the server.
  isDemo?: boolean; discoveryVisible?: boolean;
  teamApplicationCount?: number | null;
  teamInProgressCount?: number | null;
  applicationCount?: number | null; pendingApplicationCount?: number | null;
  careerDirection?: string | null; technicalTags?: string[];
}
export interface JobDetail extends JobSummary { enterpriseId: string | null; createdBy: string; requirements: JobRequirement[]; recordProvenance?: "test_fixture" | null }
export interface JobInput {
  departmentId?: string;
  title: string; companyName: string; description: string; enterpriseId: string;
  category: string; city: string; employmentType: string; status: string; requirements: RequirementInput[];
}
export interface ResumePreview {
  id: string;
  title: string;
  originalFilename: string | null;
  versionNumber: number;
  status: string;
  sections: { id: string; sectionType: string; content: string; pageNumber: number | null }[];
}
export interface ProjectFileSummary { id: string; relativePath: string; language: string | null; sizeBytes: number; lineCount: number }
export interface ProjectFileContent { id: string; relativePath: string; content: string; projectVersionId: string }
/** Per-report verdict tallies returned by the history list only. */
export interface VerdictCounts {
  supported: number; partial: number; claimedOnly: number; gap: number; unsupported: number; total: number;
}
export interface ReportSummary {
  id: string; jobId: string; jobTitle: string; candidateId: string; candidateName: string;
  overallScore: number | null; summary: string; createdAt: string; taskId: string; jobCategory: string;
  analysisMode: string; aiProvider: string | null; aiModel: string | null; aiFallbackUsed: boolean;
  evidenceContextVersion: string | null;
  materials?: { kind: string; id: string; title: string; versionNumber: number; contentHash: string; materialRole?: "portfolio" | "reference" | null }[];
  jobReportCount?: number; isLatestForJob?: boolean;
  recordProvenance?: "test_fixture" | null;
  // Optional so older stored lists and fixtures keep validating unchanged.
  verdictCounts?: VerdictCounts | null;
}
export interface ReportEvidence {
  citationId: string | null;
  provenance?: "portfolio" | "reference";
  contextComplete: boolean; contextNote: string;
  // Newer snapshots know whether the saved unit is complete and how many
  // lines the single-pass snippet cap omitted; contextComplete stays as the
  // legacy compatibility flag.
  unitComplete?: boolean | null;
  truncatedLines?: number | null;
  functionLineStart?: number | null; functionLineEnd?: number | null; sourceLineCount?: number | null;
  skill: string; evidenceType: string; filePath: string; lineStart: number; lineEnd: number;
  snippet: string; strength: string; explanation: string; contentHash: string;
  projectFileId: string | null; projectVersionId: string | null; sourceId: string | null;
}
export interface FunctionSourceCoverage {
  file_path: string; function_line_start: number; function_line_end: number;
  covered_line_count: number; fully_covered: boolean; citation_ids: string[];
}
export interface FileSourceCoverage {
  file_path: string; source_line_count: number;
  covered_line_count: number; fully_covered: boolean; citation_ids: string[];
}
export interface ReportItem {
  quote?: string; reason?: string; check?: string;
  functionSourceCoverage?: FunctionSourceCoverage[]; fileSourceCoverage?: FileSourceCoverage[];
    evidenceLevelSource?: string; skillPath?: string[];
    ratingCriteria?: { criterion: string; supported: boolean; citation_ids: string[]; reason: string }[];
  requirementId: string; requirementTitle: string; skill: string; claimed: boolean; claimText: string | null;
  evidence: ReportEvidence | null; evidenceList: ReportEvidence[]; verdict: string; aiConfidence: number | null;
  evidenceLevel?: number | null; evidenceLevelLabel?: string; evidenceLevelReason?: string; evidenceLevelGap?: string; evidenceLevelVersion?: string;
  ruleBaseScore: number; weight: number; finalScore: number | null; explanation: string; formulaVersion: string;
  evidenceId: string | null; confirmationStatus: "pending" | "accepted" | "rejected" | "corrected" | null;
  confirmedAt: string | null; reviewerNote: string | null;
  aiExplanation: string | null; aiCitationIds: string[]; aiInformationGap: string | null;
  aiSuggestion: string | null; aiTaskPlan?: { deliverable: string; steps: string[]; acceptanceChecks: string[] } | null;
  aiTaskPlanWarning?: string | null;
  aiSuggestionRedundant?: boolean; aiStatus: string; aiOrigin?: string | null;
}
export interface RetrievalSummary {
  mode: string;
  semanticEnabled?: boolean | null;
  modelAvailable?: boolean | null;
  engine?: string | null;
  windowCount?: number | null;
  candidateCount?: number | null;
  lexicalCandidateCount?: number | null;
  steps?: Record<string, unknown>[];
}
export interface GuardInterception {
  requirementId?: string | null;
  reasonCode: string;
  action: string;
}
export interface GuardAudit {
  status: string;
  repaired: boolean;
  interceptionCount: number;
  interceptions: GuardInterception[];
}
export interface MatchReport extends ReportSummary {
  resumeText?: string;
  analysisState?: "pending" | "running" | "manual" | "failed" | "completed";
  previews?: Record<string, { file: string; excerpt: string }>;
  reviewRevision?: number | null;
  aiProcess?: { planningSkippedReason?: string | null; skippedReason?: string | null; fallbackReason?: string | null; failureStage?: string | null };
  retrievalSummary?: RetrievalSummary | null;
  guardAudit?: GuardAudit | null;
  visualClaims?: VisualReview[];
  materials: { kind: string; id: string; title: string; versionNumber: number; contentHash: string; materialRole?: "portfolio" | "reference" | null }[];
  gaps: string[]; claimedOnly: string[]; items: ReportItem[];
  aiUsage: { input_tokens?: number; output_tokens?: number; latency_ms?: number } | null;
  aiToolCalls: { tool: string; round?: number; requirementId?: string; query?: string; resultCount?: number; scope?: string; citationId?: string; status?: string; reason?: string }[];
  actionPlan: {
    requirementId: string; requirementTitle: string; skill: string; weight: number;
    currentLevel: number | null; source: "ai_suggestion" | "rules" | "review";
    evidenceGap: string; action: string; citationIds: string[];
  }[];
}

export interface ApplicationVerificationItem {
  requirementId: string;
  visibleSupport: string | null;
  informationGap: string;
  verificationQuestions: string[];
  nextStep: "review_materials" | "request_evidence" | "discuss_implementation" | null;
  nextStepReason: string | null;
  citationIds: string[];
}

export interface GrowthPlan {
  requirementId: string;
  gapKind: "implementation" | "execution" | "contribution" | "review";
  deliverable: string;
  steps: string[];
  acceptanceChecks: string[];
}
// PRODUCT-01 私人回答草稿：保存回执里的引用（含服务端验证的可用性与原文片段）。
export interface PrivateAnswerDraftReference {
  reportId: string; requirementId: string; citationId: string;
  available: boolean; snippet: string | null;
  filePath: string | null; lineStart: number | null; lineEnd: number | null;
  provenance?: "portfolio" | "reference" | null;
}
export interface PrivateAnswerDraft {
  taskId: string; requirementId: string; text: string;
  references: PrivateAnswerDraftReference[];
  revision: number; updatedAt: string; boundary: string;
}
// 可选引用列表条目：三重引用ID + 报告来源；按协议不含 snippet。
export interface PrivateAnswerReferenceOption {
  reportId: string; requirementId: string; citationId: string;
  reportKind: "base" | "target";
  filePath: string; lineStart: number; lineEnd: number;
  provenance?: "portfolio" | "reference" | null;
}
// PUT 为完整替换；后端 extra=forbid，载荷不得携带任何额外字段。
export interface PrivateAnswerSaveReference { reportId: string; requirementId: string; citationId: string }
export interface PrivateAnswerSave { text: string; references: PrivateAnswerSaveReference[]; expectedRevision: number }
export interface EnterpriseReplyContext {
  applicationId: string; reportId: string; requirementId: string;
  replyKind: string | null; text: string; citationIds: string[];
}
export interface GrowthTask {
  id: string; baseReportId: string; jobId: string; jobTitle: string;
  // 有效已保存的目标岗位；旧任务后端回填原岗位。后端未升级前字段可能缺失。
  targetJobId?: string | null; targetJobTitle?: string | null;
  requirementId: string; requirementTitle: string; gap: string; originalAction: string;
  actionSource?: "ai_suggestion" | "rules" | "review"; actionCitationIds?: string[];
  actionNeedsRecheck?: boolean; taskPlanNeedsRecheck?: boolean; taskPlanWarning?: string | null;
  enterpriseReply?: EnterpriseReplyContext | null;
  plan: GrowthPlan; baseMaterials: MatchReport["materials"]; materials: MatchReport["materials"];
  status: "planned" | "materials_selected" | "analyzing" | "analysis_failed" | "compared";
  analysisTaskId: string | null; analysisStatus: string | null; analysisError: string | null;
  targetReportId: string | null; comparison: ReportComparison | null;
  createdAt: string; boundary: string;
}

export interface ApplicationVerificationTask {
  usageKnown?: boolean;
  dailyBudget?: {
    reportCount: number; knownInputTokens: number; knownOutputTokens: number;
    heldInputBound: number; heldOutputBound: number;
    adjustedInputCapacity: number; adjustedOutputCapacity: number;
    unknownReservationCount: number;
  };
  taskId: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  aiStatus: string;
  aiModel: string | null;
  promptVersion: string;
  snapshotHash: string;
  analysis: { items: ApplicationVerificationItem[] } | null;
  usage: { inputTokens?: number; outputTokens?: number; cacheHitTokens?: number; latencyMs?: number } | null;
  inputPreflights: Record<string, unknown>[];
  failureKind: string | null;
  currentStep: string | null;
  createdAt: string;
  errorMessage: string | null;
  boundary: string;
  reused?: boolean;
}

export interface VisualReview {
  id: string; projectVersionId: string; sourceHash: string;
  status: "completed" | "unavailable"; failureKind?: string | null; model: string | null; promptVersion: string;
  observations: { image_kind: string; observations: {
    description: string; visible_text: string; region: number[]; needs_verification: string;
  }[] } | null;
  reviewStatus: "pending" | "accepted" | "rejected"; reviewerNote: string;
  reviewedAt: string | null; createdAt: string; boundary: string;
  usage: { input_tokens?: number; output_tokens?: number; latency_ms?: number } | null;
}
export interface JobRecommendation {
  matchReasons?: string[];
  jobId: string; jobTitle: string; companyName: string; category: string; city: string; employmentType: string;
  priority: "high" | "medium" | "explore"; assessedCount: number; requirementCount: number;
  /** Older snapshots combined full and partial support in supportedCount. */
  supportedCount: number; partialCount?: number | null; claimedCount: number; matchedSkills: string[]; gaps: string[];
  /** Missing or null means the saved preview did not record truncation. */
  requirementsTruncated?: boolean | null;
  /** Only primary citations for the returned requirements count toward the limit. */
  evidenceTruncated?: boolean | null;
  requirements?: { requirementId?: string | null; text: string; skill: string; weight: number; isRequired: boolean; ruleVerdict: string }[];
  evidence: { requirementId?: string | null; citationId?: string | null; projectFileId?: string | null; projectVersionId?: string | null; skill: string; filePath: string; lineStart: number; lineEnd: number; strength: string; explanation: string; snippet?: string; contentHash?: string }[];
}
export interface JobRecommendationResult {
  rankingSource?: "local" | "ai" | "fallback";
  rankingModel?: string | null;
  rankingTaskId?: string | null;
  primaryDirection: string | null; summary: string;
  materials: { kind: string; id: string; title: string; versionNumber: number; contentHash: string }[];
  /** Missing or null means the skipped count was not recorded. Zero is a known count. */
  skippedProjectCount?: number | null;
  recommendations: JobRecommendation[];
}
export interface CareerPlanResult extends JobRecommendationResult {
  planId: string | null; previousPlanId: string | null;
  partialAdvice?: NonNullable<CareerPlanResult["aiPlan"]>["advice"] | null;
  aiPlan: {
    comparison: string; focusJobId: string | null;
    advice: { jobId: string; reason: string; keyGap: string; nextTask: string; taskPlan?: { deliverable: string; steps: string[]; acceptanceChecks: string[] } | null; citationIds: string[] }[];
  } | null;
  aiFallbackUsed: boolean; aiStatus: string; aiModel: string | null;
  aiUsage: { input_tokens?: number; output_tokens?: number; latency_ms?: number } | null;
  changes: { jobId: string; jobTitle: string; status?: "current" | "not_in_current";
    previousSupportedCount: number | null; currentSupportedCount: number | null;
    previousPriority: string | null; currentPriority: string | null;
    detail: string; materialsChanged?: boolean; requirementsChanged?: boolean; jobDetailsChanged?: boolean; evidenceIds: string[] }[];
  aiValidationIssues?: { reason: string; rejectedClaim: string; citationIds: string[] }[];
}
export const CATEGORY_LABELS: Record<string, string> = {
  software: "软件开发", data_analysis: "数据分析", operations: "运营", design: "设计", other: "其他",
};
export const EMPLOYMENT_LABELS: Record<string, string> = {
  internship: "实习", campus: "校园招聘", full_time: "全职",
};

export interface ReportComparison {
  baseId: string; targetId: string; contextChanges: string[];
  // 跨岗位补证对比携带的原/目标岗位身份；旧同岗位比较后端可能不下发。
  baseJobId?: string | null; targetJobId?: string | null;
  baseJobTitle?: string | null; targetJobTitle?: string | null;
  baseMaterials: MatchReport["materials"]; targetMaterials: MatchReport["materials"];
  limitations: string[];
  items: { requirementId: string; title: string; status: string;
    baseRequirement: { title?: string; skill?: string; weight?: number } | null;
    targetRequirement: { title?: string; skill?: string; weight?: number } | null;
    baseLevel: number | null; targetLevel: number | null;
    baseAiStatus: string | null; targetAiStatus: string | null;
    baseReview: string | null; targetReview: string | null;
    baseExplanation?: string | null; targetExplanation?: string | null;
    baseSuggestion?: string | null; targetSuggestion?: string | null;
    baseTaskPlanWarning?: string | null; targetTaskPlanWarning?: string | null;
    baseTaskPlan?: ReportItem["aiTaskPlan"]; targetTaskPlan?: ReportItem["aiTaskPlan"];
    baseInformationGap?: string | null; targetInformationGap?: string | null;
    addedEvidence: ReportEvidence[]; removedEvidence: ReportEvidence[]; changes: string[];
  }[];
}

export interface NotificationItem {
  id: string; type: string; title: string; createdAt: string;
  readAt: string | null; accessible: boolean;
  jobId?: string; jobTitle?: string; companyName?: string;
}
export interface NotificationPage {
  items: NotificationItem[]; total: number; page: number; pageSize: number; unreadCount: number;
}

// 文字模拟面试：会话绑定一份报告的某一项要求，材料与知识依据在创建时固定。
export interface PracticeEvidence {
  citationId: string | null;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  snippet: string;
  contentHash?: string;
  provenance?: "portfolio" | "reference";
  projectVersionId?: string | null;
}
export interface PracticeKnowledge {
  knowledgeId: string; title: string; skill: string; document: string; section: string;
  sourceLocator: string; sourceLabel: string; sourceVersion: string;
  reviewStatus: string; reviewedAt: string;
}
export interface PracticeFeedback {
  covered: string[]; inconsistent: string[]; missing: string[]; reviewSuggestion: string;
  conflictDetails?: { answerQuote: string; reason: string; basisId: string }[];
  citations: PracticeEvidence[]; knowledge: PracticeKnowledge[];
}
export interface PracticeGeneration {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  errorMessage: string | null;
}

export interface PracticeTurn {
  turnIndex: number; kind: "first" | "follow_up"; question: string; focus: string;
  state: "question" | "answered" | "feedback" | "failed";
  answerText: string | null; answeredAt: string | null; failureReason: string | null;
  citations: PracticeEvidence[]; knowledge: PracticeKnowledge[]; feedback: PracticeFeedback | null;
  feedbackTask?: PracticeGeneration | null;
}
export interface PracticeSummary {
  answeredTurns: number; covered: string[]; inconsistent: string[]; remaining: string[];
  nextStep: string; note: string;
  resolvedIssues?: { issueId: string; kind: "missing" | "inconsistent"; text: string; answerQuote: string; turnIndex: number }[];
  issueTrail?: {
    issueId: string; kind: "missing" | "inconsistent"; text: string;
    answerQuote?: string | null; turnIndex?: number | null;
    conflict?: { answerQuote: string; reason: string; basisId: string } | null;
    questionQuote?: string | null;
    origin: {
      issueId: string; point?: string | null; text: string; questionQuote?: string | null;
      conflict?: { answerQuote: string; reason: string; basisId: string } | null;
    };
  }[] | null;
}
export interface InterviewSessionSummary {
  id: string;
  reportId: string;
  requirementId: string | null;
  jobId: string;
  jobTitle: string | null;
  requirementTitle: string | null;
  skill: string | null;
  status: string;
  needsAttention: boolean;
  updatedAt: string;
}
export interface InterviewSession {
  id: string; status: "draft" | "in_progress" | "completed";
  reportId: string; jobId: string; requirementId: string; requirementTitle: string; skill: string; jobTitle: string;
  materials: MatchReport["materials"]; evidence: PracticeEvidence[]; knowledge: PracticeKnowledge[]; knowledgeOutdated?: boolean;
  consentAt: string | null; consentScope: string | null;
  currentTurn: number; maxTurns: number;
  summary: PracticeSummary | null; failureReason: string | null;
  questionTask?: PracticeGeneration | null;
  createdAt: string; updatedAt: string; turns: PracticeTurn[];
}

