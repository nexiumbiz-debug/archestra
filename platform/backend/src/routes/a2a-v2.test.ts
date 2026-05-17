import { vi } from "vitest";
import { A2AProtocolRole } from "@/agents/a2a/a2a-protocol";
import type { FastifyInstanceWithZod } from "@/server";
import { createFastifyInstance } from "@/server";
import { afterEach, beforeEach, describe, expect, test } from "@/test";

const { mockExecuteA2AMessage, mockValidateMCPGatewayToken } = vi.hoisted(
  () => ({
    mockExecuteA2AMessage: vi.fn(),
    mockValidateMCPGatewayToken: vi.fn(),
  }),
);

vi.mock("@/agents/a2a-executor", () => ({
  executeA2AMessage: (...args: unknown[]) => mockExecuteA2AMessage(...args),
}));

vi.mock("@/routes/mcp-gateway.utils", async () => {
  const actual = await vi.importActual<
    typeof import("@/routes/mcp-gateway.utils")
  >("@/routes/mcp-gateway.utils");
  return {
    ...actual,
    validateMCPGatewayToken: (...args: unknown[]) =>
      mockValidateMCPGatewayToken(...args),
  };
});

vi.mock("@/observability/tracing", async () => {
  const actual = await vi.importActual<
    typeof import("@/observability/tracing")
  >("@/observability/tracing");
  return {
    ...actual,
    startActiveChatSpan: async <T>(params: {
      callback: () => Promise<T>;
    }): Promise<T> => params.callback(),
  };
});

describe("a2a v2 routes", () => {
  let app: FastifyInstanceWithZod;

  beforeEach(async ({ makeInternalAgent }) => {
    const agent = await makeInternalAgent();
    mockValidateMCPGatewayToken.mockResolvedValue({
      organizationId: agent.organizationId,
      userId: null,
    });
    mockExecuteA2AMessage.mockResolvedValue({
      messageId: "msg-1",
      text: "agent-response",
      finishReason: "stop",
      responseUiMessage: {
        id: "msg-1",
        role: "assistant",
        parts: [{ type: "text", text: "agent-response" }],
      },
    });

    app = createFastifyInstance();
    const { default: a2aV2Routes } = await import("./a2a-v2");
    await app.register(a2aV2Routes);

    (app as FastifyInstanceWithZod & { __agentId: string }).__agentId =
      agent.id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    mockExecuteA2AMessage.mockReset();
    mockValidateMCPGatewayToken.mockReset();
    await app.close();
  });

  test("advertises streaming support in the agent card", async () => {
    const agentId = (app as FastifyInstanceWithZod & { __agentId: string })
      .__agentId;

    const response = await app.inject({
      method: "GET",
      url: `/v2/a2a/${agentId}/.well-known/agent-card.json`,
      headers: { authorization: "Bearer test-token" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      capabilities: {
        streaming: true,
        pushNotifications: false,
        stateTransitionHistory: false,
      },
    });
  });

  test("streams SendStreamingMessage responses as JSON-RPC SSE events", async () => {
    const agentId = (app as FastifyInstanceWithZod & { __agentId: string })
      .__agentId;

    const response = await app.inject({
      method: "POST",
      url: `/v2/a2a/${agentId}`,
      headers: { authorization: "Bearer test-token" },
      payload: {
        jsonrpc: "2.0",
        id: "stream-1",
        method: "SendStreamingMessage",
        params: {
          message: {
            messageId: "user-msg-1",
            role: A2AProtocolRole.User,
            parts: [{ text: "hello" }],
          },
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.body).toContain("data: ");

    const payload = JSON.parse(
      response.body.replace(/^data: /, "").trim(),
    ) as Record<string, unknown>;

    expect(payload).toMatchObject({
      jsonrpc: "2.0",
      id: "stream-1",
      result: {
        message: {
          messageId: "msg-1",
          role: A2AProtocolRole.Agent,
          parts: [{ text: "agent-response" }],
        },
      },
    });
  });
});
