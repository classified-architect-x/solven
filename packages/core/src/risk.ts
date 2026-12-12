/**
 * Deterministic, explainable transfer risk rules. These are heuristics that
 * produce *signals for review*, not judgements about any person. Statistical or
 * model-based detectors may add factors later, but they feed this structure and
 * never replace the policy engine's decision.
 */
export const RISK_RULES_VERSION = 'risk-rules/1';

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export interface RiskFactor {
  readonly code: string;
  readonly weight: number;
  readonly explanation: string;
}

export interface RiskAssessment {
  readonly rulesVersion: string;
  readonly score: number; // 0..100
  readonly level: RiskLevel;
  readonly factors: readonly RiskFactor[];
}

export interface TransferRiskInput {
  readonly now: Date;
  readonly amount: bigint;
  /** Completed outgoing transfers from the source account. */
  readonly history: { readonly sampleSize: number; readonly medianAmount: bigint };
  readonly destination: {
    readonly createdAt: Date;
    readonly detailsChangedAt: Date | null;
    readonly previousTransfersFromSource: number;
  };
  readonly velocity: { readonly countLastHour: number; readonly countLast24h: number };
}

const HOUR = 3_600_000;

export function assessTransferRisk(input: TransferRiskInput): RiskAssessment {
  const factors: RiskFactor[] = [];
  const { now, destination: d, history: h, velocity: v } = input;

  if (d.previousTransfersFromSource === 0) {
    factors.push({ code: 'FIRST_TRANSFER_TO_RECIPIENT', weight: 20, explanation: 'No prior completed transfers from this account to this recipient.' });
  }
  if (now.getTime() - d.createdAt.getTime() < 24 * HOUR) {
    factors.push({ code: 'RECIPIENT_RECENTLY_ADDED', weight: 20, explanation: 'Recipient account was created less than 24 hours ago.' });
  }
  if (d.detailsChangedAt && now.getTime() - d.detailsChangedAt.getTime() < 72 * HOUR) {
    factors.push({ code: 'RECIPIENT_DETAILS_CHANGED', weight: 35, explanation: 'Recipient details changed within the last 72 hours (common in invoice-redirection fraud).' });
  }
  if (h.sampleSize < 5) {
    factors.push({ code: 'LIMITED_HISTORY', weight: 10, explanation: `Only ${h.sampleSize} prior transfers; amount baseline is unreliable.` });
  } else if (h.medianAmount > 0n && input.amount > h.medianAmount * 5n) {
    factors.push({ code: 'UNUSUAL_AMOUNT', weight: 25, explanation: `Amount exceeds 5x the median of ${h.sampleSize} prior transfers.` });
  }
  if (v.countLastHour >= 10) {
    factors.push({ code: 'HIGH_VELOCITY_1H', weight: 25, explanation: `${v.countLastHour} transfers from this account in the last hour.` });
  } else if (v.countLast24h >= 50) {
    factors.push({ code: 'HIGH_VELOCITY_24H', weight: 15, explanation: `${v.countLast24h} transfers from this account in the last 24 hours.` });
  }

  const score = Math.min(
    100,
    factors.reduce((s, f) => s + f.weight, 0),
  );
  const level: RiskLevel = score >= 60 ? 'HIGH' : score >= 30 ? 'MEDIUM' : 'LOW';
  return { rulesVersion: RISK_RULES_VERSION, score, level, factors };
}
