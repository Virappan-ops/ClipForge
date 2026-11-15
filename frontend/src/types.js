/** @typedef {'up' | 'down'} ServiceStatus */
/** @typedef {{ db: ServiceStatus, redis: ServiceStatus, 'ai-engine': ServiceStatus }} HealthServices */
/** @typedef {{ status: 'up' | 'degraded', services: HealthServices }} HealthResponse */

export {};
