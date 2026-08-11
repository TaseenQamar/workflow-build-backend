export type NodeType =
  | 'webhook'
  | 'chat_trigger'
  | 'manual_trigger'
  | 'http'
  | 'ai'
  | 'ai_agent'
  | 'chat_model'
  | 'memory'
  | 'tool'
  | 'email'
  | 'slack'
  | 'discord'
  | 'telegram'
  | 'condition'
  | 'switch'
  | 'delay'
  | 'code'
  | 'n8n'
  | 'schedule'
  | 'spreadsheet'
  | 'google_sheets'
  | 'facebook'
  | 'instagram'
  | 'whatsapp'
  | 'twitter'
  | 'tiktok'
  | 'youtube'
  | 'linkedin'
  | 'set'
  | 'filter'
  | 'merge'
  | 'split_out'
  | 'aggregate'
  | 'noop'
  | 'stop_and_error'
  | 'respond_webhook'
  | 'graphql'
  | 'datetime'
  | 'crypto'
  | 'postgres'
  | 'rss'
  | 'html';

export const CONFIG_NODE_TYPES: NodeType[] = ['chat_model', 'memory', 'tool'];

export function isConfigNodeType(type: string): boolean {
  return CONFIG_NODE_TYPES.includes(type as NodeType);
}

export interface NodePosition {
  x: number;
  y: number;
}

export interface WorkflowNode {
  id: string;
  type: NodeType;
  label: string;
  position: NodePosition;
  data: Record<string, unknown>;
}

export interface WorkflowConnection {
  from: string;
  to: string;
  output?: string;
  /** flow = main execution path, config = sub-node attachment */
  kind?: 'flow' | 'config';
  /** Target input port for config connections (chatModel, memory, tool) */
  targetPort?: string;
}

export interface WorkflowDefinition {
  nodes: WorkflowNode[];
  connections: WorkflowConnection[];
  settings?: Record<string, unknown>;
}

export type NodeRunEvent = {
  type: 'node_start' | 'node_success' | 'node_error' | 'done' | 'error';
  nodeId?: string;
  nodeType?: string;
  nodeLabel?: string;
  error?: string;
  result?: Record<string, unknown>;
};

export interface ExecutionContext {
  executionId: string;
  workflowId: string;
  data: Record<string, unknown>;
  variables: Record<string, unknown>;
  definition?: WorkflowDefinition;
  /** Live UI: node loader / success / error */
  onNodeEvent?: (event: NodeRunEvent) => void;
}

export interface NodeResult {
  output: Record<string, unknown>;
  branch?: string;
  error?: string;
}

export interface NodeHandler {
  readonly type: NodeType;
  execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult>;
}
