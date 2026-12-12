// The KPI math lives with the API (backend/src/lib/ecom-metrics.ts) so the
// dashboard and the MCP endpoint agents read compute MER, CPA, profit %… the
// same way.
export * from '@contract/ecom-metrics';
