import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { evaluateWorkloadLine, runFullAudit } from '../lib/costEngine';
import { WorkloadLine } from '../lib/types';

export const IntakeWorkloadSchema = z.object({
    lines: z
        .array(
            z.object({
                label: z.string().min(1),
                provider: z.enum(['openai', 'anthropic', 'google', 'mistral', 'deepseek', 'groq']),
                modelId: z.string().min(1),
                requestsPerMonth: z.number().int().positive(),
                avgInputTokens: z.number().int().positive(),
                avgOutputTokens: z.number().int().positive(),
                taskType: z.enum([
                    'chat',
                    'classification_extraction',
                    'summarisation',
                    'code_generation',
                    'rag_qa',
                    'agentic_multistep',
                ]),
                qualityRequirement: z.enum(['must_stay_frontier', 'good_enough', 'cheapest_that_works']),
                repeatedPrefixShare: z.number().min(0).max(1),
                batchEligibleShare: z.number().min(0).max(1),
                inferredFields: z.array(z.string()).default([]),
            })
        )
        .min(1),
});

const baseLine: WorkloadLine = {
    id: '1',
    label: 'Support Bot',
    provider: 'openai',
    modelId: 'gpt-4o',
    requestsPerMonth: 100_000,
    avgInputTokens: 1_000,
    avgOutputTokens: 200,
    taskType: 'classification_extraction',
    qualityRequirement: 'good_enough',
    repeatedPrefixShare: 0.5,
    batchEligibleShare: 0.4,
};

describe('Cost Engine Deterministic Math', () => {
    it('1. calculates exact baseline monthly spend for GPT-4o', () => {
        const res = evaluateWorkloadLine(baseLine);
        expect(res.breakdown.currentMonthlyUsd).toBeCloseTo(450, 2);
    });

    it('2. recommends cheaper eligible model when qualityRequirement allows downgrade', () => {
        const res = evaluateWorkloadLine(baseLine);
        expect(res.recommendedModel.id).not.toBe('gpt-4o');
        expect(res.breakdown.downgradeSavingsUsd).toBeGreaterThan(0);
    });

    it('3. prevents double-counting caching on replaced expensive models', () => {
        const res = evaluateWorkloadLine(baseLine);
        const totalLevers =
            res.breakdown.downgradeSavingsUsd +
            res.breakdown.cachingSavingsUsd +
            res.breakdown.batchSavingsUsd +
            res.breakdown.routingSavingsUsd +
            res.breakdown.meterlineSavingsUsd;

        expect(res.breakdown.currentMonthlyUsd - totalLevers).toBeCloseTo(
            res.breakdown.totalOptimizedMonthlyUsd,
            4
        );
        expect(res.breakdown.totalOptimizedMonthlyUsd).toBeGreaterThanOrEqual(0);
    });

    it('4. respects must_stay_frontier constraint and keeps frontier tier', () => {
        const frontierLine: WorkloadLine = {
            ...baseLine,
            taskType: 'code_generation',
            qualityRequirement: 'must_stay_frontier',
        };
        const res = evaluateWorkloadLine(frontierLine);
        expect(res.recommendedModel.tier).toBe('frontier');
    });



    it('6. aggregates multiple workload lines cleanly in runFullAudit', () => {
        const report = runFullAudit([baseLine, { ...baseLine, id: '2', label: 'Nightly Tagger' }]);
        expect(report.lines).toHaveLength(2);
        expect(report.totals.currentMonthlyUsd).toBeCloseTo(900, 2);
        expect(report.totals.totalAnnualSavingsUsd).toBeCloseTo(
            report.totals.totalMonthlySavingsUsd * 12,
            2
        );
    });
});

describe('Plain-English Intake LLM Output Schema Validation', () => {
    it('7. accepts valid structured workload JSON from LLM', () => {
        const validPayload = {
            lines: [
                {
                    label: 'Ticket Tagger',
                    provider: 'openai',
                    modelId: 'gpt-4o',
                    requestsPerMonth: 200000,
                    avgInputTokens: 400,
                    avgOutputTokens: 50,
                    taskType: 'classification_extraction',
                    qualityRequirement: 'cheapest_that_works',
                    repeatedPrefixShare: 0.2,
                    batchEligibleShare: 1.0,
                    inferredFields: ['avgInputTokens', 'avgOutputTokens'],
                },
            ],
        };
        expect(() => IntakeWorkloadSchema.parse(validPayload)).not.toThrow();
    });

    it('8. rejects malformed LLM JSON with out-of-range shares or negative tokens', () => {
        const invalidPayload = {
            lines: [
                {
                    label: 'Broken Line',
                    provider: 'openai',
                    modelId: 'gpt-4o',
                    requestsPerMonth: -50,
                    avgInputTokens: 400,
                    avgOutputTokens: 50,
                    taskType: 'chat',
                    qualityRequirement: 'good_enough',
                    repeatedPrefixShare: 1.8,
                    batchEligibleShare: 0,
                },
            ],
        };
        expect(() => IntakeWorkloadSchema.parse(invalidPayload)).toThrow();
    });
});

it('5. applies prompt caching savings accurately when repeatedPrefixShare > 0', () => {
    const cacheableLine: WorkloadLine = {
        ...baseLine,
        provider: 'deepseek',
        modelId: 'deepseek-reasoner',
        avgInputTokens: 4_000,
        avgOutputTokens: 100,
        taskType: 'code_generation',
        qualityRequirement: 'must_stay_frontier',
    };
    const noCache = evaluateWorkloadLine({ ...cacheableLine, repeatedPrefixShare: 0 });
    const withCache = evaluateWorkloadLine({ ...cacheableLine, repeatedPrefixShare: 0.8 });
    expect(withCache.breakdown.cachingSavingsUsd).toBeGreaterThan(
        noCache.breakdown.cachingSavingsUsd
    );
});

