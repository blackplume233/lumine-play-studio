import type { JSONSchema } from "zod/v4/core";

export const GAME_TOOLS: ReadonlyArray<{
  name: string;
  description: string;
  properties: Record<string, JSONSchema.JSONSchema>;
  required: string[];
  readOnly: boolean;
}>;

export function validateGameTool(name: string, args: unknown): Record<string, unknown>;
