import { once } from "node:events";
import { WebSocketServer } from "ws";
import { parseInterviewerDeviceMessage } from "../src/interviewer-protocol";

type Exchange = { question: string; answer: string };

export async function* scriptedInterview() {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: Number(process.env.PORT) || 8787,
  });

  const question = "How would you introduce the visit?";
  const state = { topicId: "behavior_guidance", currentQuestion: question, reportId: "" };
  const exchanges: Exchange[] = [];
  let room: string | undefined;

  server.on("connection", (socket, request) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;

    const sendState = (phase: string, fields = {}) => {
      socket.send(
        JSON.stringify({
          type: "cf_agent_state",
          state: { ...state, phase, exchanges, ...fields },
        }),
      );
    };

    const resuming = path === room && exchanges.length === 1;

    if (resuming) {
      sendState("evaluating");
    }

    socket.on("message", (data, binary) => {
      if (binary || !Buffer.isBuffer(data)) {
        return;
      }

      const message = parseInterviewerDeviceMessage(data.toString());

      if (!message) {
        return;
      }

      if (message.type === "start_call" && !room) {
        room = path;
        sendState("interviewing");
        socket.send(JSON.stringify({ type: "status", status: "listening" }));
      } else if (message.type === "candidate_text" && room === path && !resuming) {
        exchanges.push({ question, answer: message.text });
        sendState("evaluating");
        socket.close(1012, "Scripted restart");
      } else if (message.type === "recover_report" && resuming) {
        sendState("complete", {
          reportId: "12345678-1234-4234-8234-123456789abc",
          evaluation: {
            outcome: "pass",
            examinerSummary: `Reviewed answer: ${exchanges[0].answer}`,
            scoreSummary: [
              {
                skillset: "Communication",
                skill: "understand_apply",
                score: 3,
                rationale: "Clear introduction.",
              },
            ],
          },
        });
      }
    });
  });

  try {
    await once(server, "listening");
    yield {};
  } finally {
    for (const client of server.clients) {
      client.terminate();
    }

    const closed = once(server, "close");
    server.close();
    await closed;
  }
}
