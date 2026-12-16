// Network adapter contract. Adding a network = one file implementing this + registry entry.
// Adapters only READ genuine statistics from authorised reporting sources. They never
// request, render or report ads on behalf of synthetic traffic.
export interface DailyStat { date: string; impressions: number; clicks: number; revenue_usd: number; currency?: string }
export interface AdapterCapabilities {
  reportingApi: 'verified' | 'unverified' | 'none';
  testEnvironment: string;     // what the network offers for safe testing
  auth: string;
  notes: string;
}
export interface NetworkAdapter {
  id: string; name: string; capabilities: AdapterCapabilities;
  configFields: string[];
  fetchDaily?(config: Record<string, string>, start: string, end: string): Promise<DailyStat[]>;
}
