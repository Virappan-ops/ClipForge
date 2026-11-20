/** @typedef {'up' | 'down'} ServiceStatus */
/** @typedef {{ db: ServiceStatus, redis: ServiceStatus, 'ai-engine': ServiceStatus }} HealthServices */
/** @typedef {{ status: 'up' | 'degraded', services: HealthServices }} HealthResponse */
/** @typedef {{ name: string, status: string, startedAt?: string, endedAt?: string, error?: string }} AnalysisStage */
/** @typedef {{ id: string, videoId: string, status: string, weightsProfile: string, stages: AnalysisStage[], canRetry: boolean }} AnalysisRun */
/** @typedef {{ w: string, s: number, e: number, c: number }} TranscriptWord */
/** @typedef {{ words: TranscriptWord[], page: number, hasMore: boolean }} TranscriptPage */
/** @typedef {{ index: number, start: number, end: number }} AnalysisScene */
/** @typedef {{ duration: number, provisionalHype: number[] }} AnalysisSignals */
/** @typedef {{ _id: string, category: string, confidence?: number|null, score: number, start: number, end: number, state: 'suggested'|'confirmed'|'rejected', designation: 'AI SUGGESTED'|null, confidenceLabel?: 'LOW-CONFIDENCE', reasons: string[], rerankStatus: 'unavailable', subScores: Record<string,number|null>, signals: Record<string,number> }} AnalysisMoment */

export {};
