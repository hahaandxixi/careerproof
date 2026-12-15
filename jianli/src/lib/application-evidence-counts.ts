import type { ApplicationView } from "./api/client";

export const primaryEvidenceBuckets = ["supported", "claimed", "gap"] as const;
export const otherEvidenceBuckets = ["unsupported", "unrecorded", "rejected", "corrected"] as const;
export type EvidenceBucket = typeof primaryEvidenceBuckets[number] | typeof otherEvidenceBuckets[number];
export type EvidenceCandidate = Pick<ApplicationView, "id" | "candidateId" | "candidateName" | "reportId" | "status">;

export type EvidenceCountRow = {
  key: string;
  requirementId: string;
  title: string;
  basis: "current" | "historical" | "unconfirmed";
  buckets: Record<EvidenceBucket, string[]>;
};

export type ApplicationEvidenceCounts = {
  people: EvidenceCandidate[];
  requirements: EvidenceCountRow[];
  unplaced: string[];
};
