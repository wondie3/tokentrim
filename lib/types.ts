export type ProviderId = 'openai' | 'anthropic' | 'google' | 'mistral' | 'deepseek' | 'groq';
export type QualityTier = 'frontier' | 'mid' | 'small';
export type TaskType =
    | 'chat'
    | 'classification_extraction'
    | 'summarisation'
    | 'code_generation'
    | 'rag_qa'
    | 'agentic_multistep';

export type QualityRequirement = 'must_stay_frontier' | 'good_enough' | 'cheapest_that_works';

export interface ModelSpec {
    id: string;
    name: string;
    provider: ProviderId;
    tier: QualityTier;
    inputPer1M: number;       // USD per 1M input tokens
    outputPer1M: number;      // USD per 1M output tokens
    cacheReadPer1M: number;   // USD per 1M cached input tokens
    batchDiscount: number;    // e.g., 0.50 = 50% off standard rates
    pricingUrl: string;
    benchmarkNote: string;
    benchmarkUrl: string;
}

export interface WorkloadLine {
    id: string;
    label: string;
    provider: ProviderId;
    modelId: string;
    requestsPerMonth: number;
    avgInputTokens: number;
    avgOutputTokens: number;
    taskType: TaskType;
    qualityRequirement: QualityRequirement;
    repeatedPrefixShare: number; // 0 to 1
    batchEligibleShare: number;  // 0 to 1
    inferredFields?: string[];
}

export interface LeverBreakdown {
    currentMonthlyUsd: number;
    afterDowngradeUsd: number;
    afterCachingUsd: number;
    afterBatchUsd: number;
    afterRoutingUsd: number;
    afterMeterlineUsd: number;
    downgradeSavingsUsd: number;
    cachingSavingsUsd: number;
    batchSavingsUsd: number;
    routingSavingsUsd: number;
    meterlineSavingsUsd: number;
    totalOptimizedMonthlyUsd: number;
    totalMonthlySavingsUsd: number;
    totalAnnualSavingsUsd: number;
}

export interface LineAuditResult {
    line: WorkloadLine;
    currentModel: ModelSpec;
    recommendedModel: ModelSpec;
    reason: string;
    topThreeOptions: {
        model: ModelSpec;
        estimatedMonthlyUsd: number;
        tradeOff: string;
    }[];
    breakdown: LeverBreakdown;
}

export interface FullAuditReport {
    lines: LineAuditResult[];
    totals: LeverBreakdown;
    routingAssumedSplit: number;
    routingRationale: string;
    leverOrderExplanation: string;
}
