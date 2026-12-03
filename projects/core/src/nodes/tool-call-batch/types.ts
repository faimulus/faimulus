export interface ToolCallBatchRequest {
  tool: string;
  arguments: Record<string, unknown>;
}
