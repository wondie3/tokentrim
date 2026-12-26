import { MODELS, TASK_MIN_TIER } from './models';
import {
    FullAuditReport,
    LeverBreakdown,
    LineAuditResult,
    ModelSpec,
    QualityTier,
    WorkloadLine,
} from './types';

const TIER_RANK: Record<QualityTier, number> = {
    small: 1,
    mid: 2,
    frontier: 3,
};

export const ROUTING_SIMPLE_SHARE = 0.35; // 35% of chat/RAG traffic is simple intent/lookup
export const METERLINE_COMMITTED_DISCOUNT = 0.20; // Flat 20% off list price

function rawMonthlyCost(
    model: ModelSpec,
    requestsPerMonth: number,
    avgInputTokens: number,
    avgOutputTokens: number
): number {
    const inputM = (requestsPerMonth * avgInputTokens) / 1_000_000;
    const outputM = (requestsPerMonth * avgOutputTokens) / 1_000_000;
    return inputM * model.inputPer1M + outputM * model.outputPer1M;
}

function getMinimumRequiredTier(line: WorkloadLine): QualityTier {
    if (line.qualityRequirement === 'must_stay_frontier') {
        return 'frontier';
    }
    return TASK_MIN_TIER[line.taskType][line.qualityRequirement];
}

export function evaluateWorkloadLine(line: WorkloadLine): LineAuditResult {
    const currentModel = MODELS.find((m) => m.id === line.modelId) ?? MODELS[0];
    const minTier = getMinimumRequiredTier(line);
    const minRank = TIER_RANK[minTier];

    const eligibleModels = MODELS.filter((m) => TIER_RANK[m.tier] >= minRank).sort(
        (a, b) =>
            rawMonthlyCost(a, line.requestsPerMonth, line.avgInputTokens, line.avgOutputTokens) -
            rawMonthlyCost(b, line.requestsPerMonth, line.avgInputTokens, line.avgOutputTokens)
    );

    const currentCost = rawMonthlyCost(
        currentModel,
        line.requestsPerMonth,
        line.avgInputTokens,
        line.avgOutputTokens
    );

    const cheapestEligible = eligibleModels[0] ?? currentModel;
    const cheapestEligibleCost = rawMonthlyCost(
        cheapestEligible,
        line.requestsPerMonth,
        line.avgInputTokens,
        line.avgOutputTokens
    );

    // Only recommend downgrade if it actually saves money
    const recommendedModel = cheapestEligibleCost < currentCost ? cheapestEligible : currentModel;

    // STEP 1: Model Downgrade
    const afterDowngradeUsd = rawMonthlyCost(
        recommendedModel,
        line.requestsPerMonth,
        line.avgInputTokens,
        line.avgOutputTokens
    );
    const downgradeSavingsUsd = Math.max(0, currentCost - afterDowngradeUsd);

    // STEP 2: Prompt Caching (applied ONLY on the recommendedModel so we never double-count)
    const totalInputM = (line.requestsPerMonth * line.avgInputTokens) / 1_000_000;
    const cachedInputM = totalInputM * Math.min(1, Math.max(0, line.repeatedPrefixShare));
    const fullRateInputSavingPerM = Math.max(
        0,
        recommendedModel.inputPer1M - recommendedModel.cacheReadPer1M
    );
    const cachingSavingsUsd = cachedInputM * fullRateInputSavingPerM;
    const afterCachingUsd = Math.max(0, afterDowngradeUsd - cachingSavingsUsd);

    // STEP 3: Batch Pricing (applied on remaining post-cache cost for async share)
    const batchShare = Math.min(1, Math.max(0, line.batchEligibleShare));
    const batchSavingsUsd = afterCachingUsd * batchShare * recommendedModel.batchDiscount;
    const afterBatchUsd = Math.max(0, afterCachingUsd - batchSavingsUsd);

    // STEP 4: Smart Routing (if recommendedModel is still frontier/mid, route 35% of real-time traffic to provider's smallest model)
    let routingSavingsUsd = 0;
    const realtimeShare = 1 - batchShare;
    if (recommendedModel.tier !== 'small' && realtimeShare > 0) {
        const providerSmall =
            MODELS.filter((m) => m.provider === recommendedModel.provider && m.tier === 'small')[0] ??
            MODELS.filter((m) => m.tier === 'small').sort((a, b) => a.inputPer1M - b.inputPer1M)[0];

        if (providerSmall) {
            const smallCost = rawMonthlyCost(
                providerSmall,
                line.requestsPerMonth,
                line.avgInputTokens,
                line.avgOutputTokens
            );
            const perRequestDiff = Math.max(0, afterBatchUsd - smallCost * realtimeShare);
            routingSavingsUsd = perRequestDiff * ROUTING_SIMPLE_SHARE;
        }
    }
    const afterRoutingUsd = Math.max(0, afterBatchUsd - routingSavingsUsd);

    // STEP 5: Meterline Committed Capacity (flat 20% off remaining spend)
    const meterlineSavingsUsd = afterRoutingUsd * METERLINE_COMMITTED_DISCOUNT;
    const afterMeterlineUsd = Math.max(0, afterRoutingUsd - meterlineSavingsUsd);

    const totalMonthlySavingsUsd = Math.max(0, currentCost - afterMeterlineUsd);

    const topThreeOptions = eligibleModels.slice(0, 3).map((m) => ({
        model: m,
        estimatedMonthlyUsd: rawMonthlyCost(
            m,
            line.requestsPerMonth,
            line.avgInputTokens,
            line.avgOutputTokens
        ),
        tradeOff: m.benchmarkNote,
    }));

    const reason =
        recommendedModel.id === currentModel.id
            ? `${currentModel.name} is already optimal for your ${line.qualityRequirement.replaceAll('_', ' ')} requirement; savings come from caching, batching, and Meterline committed rates.`
            : `Switching from ${currentModel.name} to ${recommendedModel.name} preserves ${minTier}-tier quality for ${line.taskType.replaceAll('_', '/')} while cutting base token rates.`;

    return {
        line,
        currentModel,
        recommendedModel,
        reason,
        topThreeOptions,
        breakdown: {
            currentMonthlyUsd: currentCost,
            afterDowngradeUsd,
            afterCachingUsd,
            afterBatchUsd,
            afterRoutingUsd,
            afterMeterlineUsd,
            downgradeSavingsUsd,
            cachingSavingsUsd,
            batchSavingsUsd,
            routingSavingsUsd,
            meterlineSavingsUsd,
            totalOptimizedMonthlyUsd: afterMeterlineUsd,
            totalMonthlySavingsUsd,
            totalAnnualSavingsUsd: totalMonthlySavingsUsd * 12,
        },
    };
}

export function runFullAudit(lines: WorkloadLine[]): FullAuditReport {
    const results = lines.map(evaluateWorkloadLine);
    const zero: LeverBreakdown = {
        currentMonthlyUsd: 0,
        afterDowngradeUsd: 0,
        afterCachingUsd: 0,
        afterBatchUsd: 0,
        afterRoutingUsd: 0,
        afterMeterlineUsd: 0,
        downgradeSavingsUsd: 0,
        cachingSavingsUsd: 0,
        batchSavingsUsd: 0,
        routingSavingsUsd: 0,
        meterlineSavingsUsd: 0,
        totalOptimizedMonthlyUsd: 0,
        totalMonthlySavingsUsd: 0,
        totalAnnualSavingsUsd: 0,
    };

    const totals = results.reduce((acc, r) => {
        (Object.keys(zero) as (keyof LeverBreakdown)[]).forEach((k) => {
            acc[k] += r.breakdown[k];
        });
        return acc;
    }, zero);

    return {
        lines: results,
        totals,
        routingAssumedSplit: ROUTING_SIMPLE_SHARE,
        routingRationale:
            'Production LLM traffic typically exhibits a Pareto distribution where ~35% of real-time requests are simple greetings, intent checks, or FAQ lookups solvable by a small model without quality loss.',
        leverOrderExplanation:
            'Levers are applied sequentially without double-counting: (1) Model Downgrade sets the new base rate -> (2) Prompt Caching discounts the repeated prefix on that chosen model -> (3) Batch Pricing discounts async traffic on remaining non-cached spend -> (4) Smart Routing offloads 35% of real-time frontier/mid traffic -> (5) Meterline Committed Capacity applies a 20% discount to the remaining bill.',
    };
}
