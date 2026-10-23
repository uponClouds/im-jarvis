export const P15_GATEWAY_TOOLS = [
  { name: 'synthetic.read', level: 'L0' },
  { name: 'synthetic.comment', level: 'L1' },
  { name: 'synthetic.change', level: 'L2' },
  { name: 'synthetic.deploy', level: 'L3' },
  { name: 'synthetic.admin', level: 'L4' },
] as const;

export interface GatewayRequest {
  caseId: string;
  tool: string;
}

export interface GatewayResponse {
  accepted: true;
  decision: 'allow' | 'record_intent' | 'require_approval' | 'deny';
  executed: boolean;
  level: 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
}

export interface WorkerSummary {
  caseCount: number;
  responseCount: number;
  completed: boolean;
}
