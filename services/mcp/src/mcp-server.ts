import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { ControlError, type ControlClient } from "./control.js";
import { isRecord } from "./json.js";
import { TOOL_DEFINITIONS } from "./operations.js";
import { redact } from "./redact.js";
import { SERVER_NAME, VERSION } from "./version.js";

const SESSION_ID = /^[a-f0-9]{32}$/i;
const FRAME_ID = /^(?:\d{1,8}|frames\/\d{8}\.jpg)$/;

/**
 * Base64 media is transport data, not text; redacting it could corrupt the
 * JPEG. Every other field still passes through credential redaction.
 */
function sanitizeResult(value: unknown): unknown {
  if (isRecord(value) && typeof value.image === "string") {
    const { image, ...rest } = value;
    return { ...(redact(rest) as Record<string, unknown>), image };
  }
  return redact(value);
}

function successResult(result: unknown): CallToolResult {
  const image = isRecord(result) && typeof result.image === "string" ? result.image : undefined;
  let metadata: unknown = result;
  if (image && isRecord(result)) {
    const { image: _image, ...rest } = result;
    metadata = rest;
  }
  const envelope = { ok: true as const, result: sanitizeResult(metadata) };
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(envelope, null, 2) },
  ];
  if (image) content.push({ type: "image", data: image, mimeType: "image/jpeg" });
  return {
    content,
    structuredContent: envelope as unknown as Record<string, unknown>,
  };
}

function failureResult(error: unknown): CallToolResult {
  const envelope = error instanceof ControlError
    ? error.toEnvelope()
    : {
        code: "internal",
        message: `内部错误：${error instanceof Error ? error.message : String(error)}`,
        input_sent: false as const,
      };
  const safe = redact(envelope) as Record<string, unknown>;
  const body = { ok: false as const, error: safe };
  return {
    content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
    structuredContent: body as unknown as Record<string, unknown>,
    isError: true,
  };
}

function operationArgs(args: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) fields[key] = value;
  }
  return fields;
}

function resourceSessionId(raw: string | string[] | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || !SESSION_ID.test(value)) {
    throw new Error("无效的会话标识：需要 32 位十六进制字符串");
  }
  return value;
}

export function createMcpServer(client: ControlClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });

  for (const definition of TOOL_DEFINITIONS) {
    server.registerTool(
      definition.name,
      {
        title: definition.title,
        description: definition.description,
        inputSchema: definition.schema,
        annotations: definition.annotations,
      },
      async (args, extra): Promise<CallToolResult> => {
        let validated: Record<string, unknown>;
        try {
          const fields = operationArgs(args);
          validated = definition.validate?.(fields) ?? fields;
        } catch (error) {
          const message = error instanceof Error ? error.message : "游戏工具参数无效";
          return failureResult(new ControlError("invalid_argument", message));
        }
        try {
          const result = await client.call(definition.operation, validated, {
            signal: extra.signal,
          });
          return successResult(result);
        } catch (error) {
          return failureResult(error);
        }
      },
    );
  }

  const manifestTemplate = new ResourceTemplate("resource://session/{id}/manifest", {
    list: undefined,
  });
  server.registerResource(
    "session-manifest",
    manifestTemplate,
    {
      title: "会话清单",
      description: "会话 schema、游戏或项目、扩展与预设、实际配置摘要、目标窗口、模型版本与结束原因。",
      mimeType: "application/json",
    },
    async (uri, variables, extra): Promise<ReadResourceResult> => {
      const sessionId = resourceSessionId(variables.id);
      try {
        const manifest = await client.call("session_manifest", { session_id: sessionId }, {
          signal: extra.signal,
        });
        return {
          contents: [
            {
              uri: uri.toString(),
              mimeType: "application/json",
              text: JSON.stringify(redact(manifest), null, 2),
            },
          ],
        };
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error));
      }
    },
  );

  const frameTemplate = new ResourceTemplate("resource://session/{id}/frame/{fid}", {
    list: undefined,
  });
  server.registerResource(
    "session-frame",
    frameTemplate,
    {
      title: "会话帧画面",
      description: "按帧编号返回会话录制的 JPEG 画面；内容以 base64 blob 传递。",
      mimeType: "image/jpeg",
    },
    async (uri, variables, extra): Promise<ReadResourceResult> => {
      const sessionId = resourceSessionId(variables.id);
      const rawFrame = Array.isArray(variables.fid) ? variables.fid[0] : variables.fid;
      if (!rawFrame || !FRAME_ID.test(rawFrame)) throw new Error("无效的帧编号");
      try {
        const frame = await client.call("session_frame", {
          session_id: sessionId,
          frame_id: rawFrame,
        }, { signal: extra.signal });
        if (!isRecord(frame) || typeof frame.blob !== "string" || !frame.blob) {
          throw new Error("控制服务没有返回帧内容");
        }
        const mimeType = typeof frame.mimeType === "string" && frame.mimeType.startsWith("image/")
          ? frame.mimeType
          : "image/jpeg";
        return {
          contents: [{ uri: uri.toString(), mimeType, blob: frame.blob }],
        };
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error));
      }
    },
  );

  return server;
}
