import { vi } from "vitest";
import {
  InterviewerCore,
  initialInterviewState,
  type InterviewHost,
  type InterviewServices,
  type LiveSession,
} from "@/interviewer-core";
import { addInterviewCheatsheet, finalizeInterviewReport } from "@/interview-finalization";

export function fakeLiveSession(overrides: Partial<LiveSession> = {}) {
  return {
    sendRealtimeInput: vi.fn<LiveSession["sendRealtimeInput"]>(),
    sendToolResponse: vi.fn<LiveSession["sendToolResponse"]>(),
    close: vi.fn<LiveSession["close"]>(),
    ...overrides,
  };
}

export function testInterviewer(
  services: Partial<InterviewServices> = {},
  hostOverrides: Partial<InterviewHost> = {},
) {
  let state = initialInterviewState();

  const host: InterviewHost = {
    getState: () => state,
    env: {
      ZEROROUTER_API_KEY: "test-zerorouter-key",
      INTERVIEW_REPORTS: { put: vi.fn().mockResolvedValue(null) },
    },
    getName: () => "synthetic-protocol-test",
    setState(next) {
      state = structuredClone(next);
    },
    sql: vi.fn(() => []),
    keepAlive: vi.fn().mockResolvedValue(() => undefined),
    keepAliveWhile: (operation) => operation(),
    retry: (operation) => operation(1),
    ...hostOverrides,
  };

  return new InterviewerCore(host, {
    connect: () => Promise.reject(new Error("No synthetic Live provider configured")),
    generateOpeningCase: () => Promise.reject(new Error("No synthetic case provider configured")),
    synthesizeOpeningSpeech: () =>
      Promise.reject(new Error("No synthetic speech provider configured")),
    synthesizeCloudflareSpeech: () =>
      Promise.reject(new Error("No synthetic Cloudflare speech configured")),
    finalizeInterviewReport,
    addInterviewCheatsheet,
    ...services,
  });
}
