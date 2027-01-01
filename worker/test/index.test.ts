import { z } from "zod";
import { assert, afterEach, describe, expect, it, vi } from "vitest";

import { PEDIATRIC_TOPICS } from "@/interview-content";
import {
  buildInterviewTopic,
  DEFAULT_INTERVIEW_DIFFICULTY,
  DEFAULT_INTERVIEW_QUESTION_COUNT,
  resolveInterviewConfiguration,
} from "@/interview-config";
import {
  shouldRetryProviderError,
  buildCheatsheetMarkdown,
  buildInterviewCheatsheet,
  buildInterviewMarkdown,
  evaluateInterview,
  interviewEvaluationSchema,
  PRACTICE_SCORE_RUBRIC,
  storeInterviewReport,
  type StoredInterviewReport,
  type InterviewExchange,
} from "@/interview-report";
import { isResponseComplete } from "@/turn-completion";
import {
  appendBoundedTranscript,
  isBoundedProviderAudio,
  isValidPcm16Input,
  liveReconnectDelayMs,
  MAX_INPUT_PCM_BYTES,
  MAX_INPUT_PCM_BYTES_PER_SECOND,
  PcmInputRateGuard,
} from "@/live-session-lifecycle";
import {
  GEMINI_LIVE_MODEL,
  geminiLiveConfig,
  turnDispositionToolOutput,
  TURN_DISPOSITION_TOOL,
} from "@/gemini-live-protocol";
import { openingPresentationForDisplay, questionForDisplay } from "@/interview-display";
import {
  addInterviewCheatsheet,
  cloneInterviewExchanges,
  finalizeInterviewReport,
} from "@/interview-finalization";
import { parseInterviewerDeviceMessage } from "@/interviewer-protocol";
import { synthesizeOpeningSpeech } from "@/opening-speech";
import { generateOpeningCase, parseOpeningCaseResponse } from "@/opening-case";
import { resamplePcm16 } from "@/pcm-audio";
import {
  CLOUDFLARE_TTS_MODEL,
  CLOUDFLARE_TTS_SAMPLE_RATE,
  synthesizeCloudflareSpeech,
} from "@/cloudflare-speech";
import { createLiveToken, ProviderHttpError } from "@/zerorouter";

afterEach(() => vi.restoreAllMocks());

function pcm16Wav(pcm: Uint8Array, sampleRate = 24_000): Uint8Array {
  const wav = Buffer.alloc(44 + pcm.byteLength);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + pcm.byteLength, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(pcm.byteLength, 40);
  Buffer.from(pcm).copy(wav, 44);

  return wav;
}

const pulpTherapyTopic = PEDIATRIC_TOPICS.find(({ id }) => id === "pulp_therapy");

assert(pulpTherapyTopic);

const retry = <T>(operation: (attempt: number) => Promise<T>): Promise<T> => operation(1);

describe("Interviewer device display", () => {
  it("fits the generated presentation on screen while preserving its question", () => {
    const presentation = openingPresentationForDisplay(
      `A seven-year-old presents after a playground injury. ${"Additional evolving clinical detail. ".repeat(20)}What findings determine your immediate management?`,
    );

    expect(presentation.length).toBeLessThanOrEqual(380);
    expect(presentation).toMatch(/^A seven-year-old presents/);
    expect(presentation).toMatch(/What findings determine your immediate management\?$/);
  });

  it("extracts the final spoken question for the compact device view", () => {
    expect(
      questionForDisplay(
        "Understood. The radiograph shows furcation radiolucency. What treatment do you recommend?",
      ),
    ).toBe("What treatment do you recommend?");
  });
});

describe("Pediatric oral-board interviewer", () => {
  it("requests bounded raw PCM from the Cloudflare Workers AI binding", async () => {
    const run = vi.fn().mockResolvedValue(
      new Response(Uint8Array.from([1, 0, 2, 0]), {
        headers: { "Content-Type": "audio/l16" },
      }),
    );

    await expect(synthesizeCloudflareSpeech({ run }, "Are you ready to begin?")).resolves.toEqual({
      pcm: Uint8Array.from([1, 0, 2, 0]),
      sampleRate: CLOUDFLARE_TTS_SAMPLE_RATE,
    });
    expect(run).toHaveBeenCalledWith(
      CLOUDFLARE_TTS_MODEL,
      {
        text: "Are you ready to begin?",
        speaker: "orpheus",
        encoding: "linear16",
        container: "none",
        sample_rate: 24_000,
      },
      expect.objectContaining({
        returnRawResponse: true,
        tags: ["angry-cat", "opening-tts"],
      }),
    );
  });

  it.each([
    [503, "0", "HTTP 503"],
    [200, "2400001", "oversized audio"],
  ] as const)("cancels unread speech on %s with length %s", async (status, length, error) => {
    const cancel = vi.fn().mockRejectedValue(new Error("cleanup failed"));

    const response = new Response(new ReadableStream<Uint8Array>({ cancel }), {
      status,
      headers: { "Content-Length": length },
    });

    const run = vi.fn().mockResolvedValue(response);

    await expect(synthesizeCloudflareSpeech({ run }, "Synthetic speech")).rejects.toThrow(error);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects malformed Cloudflare PCM before device playback", async () => {
    const run = vi.fn().mockResolvedValue(new Response(Uint8Array.from([1, 2, 3])));

    await expect(synthesizeCloudflareSpeech({ run }, "Synthetic speech")).rejects.toThrow(
      "invalid PCM16 audio",
    );
  });

  it("asks for a fast, untraced, schema-constrained opening case", async () => {
    const vignette =
      "An anxious four-year-old child presents with intermittent lower molar pain, limited prior dental care, escalating distress in clinic, and a caregiver requesting completion of all necessary treatment today.";

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(completion(JSON.stringify({ vignette })));

    await expect(
      generateOpeningCase("test-zerorouter-key", PEDIATRIC_TOPICS[0], "standard"),
    ).resolves.toBe(`Here is your case. ${vignette}`);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://router.lucasarango.space/v1/chat/completions");
    expect(init?.headers).not.toHaveProperty("x-zerorouter-omit-trace");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(z.string().parse(init?.body))).toMatchObject({
      model: "auto:fast",
      response_format: {
        type: "json_schema",
        json_schema: {
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: { vignette: { type: "string" } },
            required: ["vignette"],
          },
        },
      },
    });
    expect(parseProviderRequest(init?.body).user).toContain("Domain: Behavior Guidance");
  });

  it("asks again when the opening case is unusable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.resolve(completion(JSON.stringify({ vignette: "Pain." }))));

    await expect(
      generateOpeningCase("test-zerorouter-key", PEDIATRIC_TOPICS[0], "standard"),
    ).rejects.toThrow("Could not generate a valid opening case");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("turns a semantically valid structured vignette into the runtime-owned case", () => {
    expect(
      parseOpeningCaseResponse(
        JSON.stringify({
          vignette:
            "Here is your case. An anxious four-year-old child presents with intermittent lower molar pain, limited prior dental care, escalating distress in clinic, and a caregiver requesting completion of all necessary treatment today.",
        }),
      ),
    ).toBe(
      "Here is your case. An anxious four-year-old child presents with intermittent lower molar pain, limited prior dental care, escalating distress in clinic, and a caregiver requesting completion of all necessary treatment today.",
    );
  });

  it("rejects schema-valid text that crosses the opening speech boundary", () => {
    expect(() =>
      parseOpeningCaseResponse(
        JSON.stringify({
          vignette:
            "An anxious four-year-old child presents with intermittent lower molar pain and limited prior dental care. What is your initial assessment and management plan for this patient?",
        }),
      ),
    ).toThrow("violated the spoken vignette boundary");
    expect(() =>
      parseOpeningCaseResponse(
        JSON.stringify({
          vignette:
            "An anxious four-year-old child presents with intermittent lower molar pain, limited prior dental care, escalating distress in clinic, and a caregiver requesting treatment. Are you ready to begin.",
        }),
      ),
    ).toThrow("violated the spoken vignette boundary");
  });

  it("accepts only typed interviewer device commands", () => {
    expect(
      parseInterviewerDeviceMessage(
        JSON.stringify({ type: "start_call", topic_id: "pulp_therapy" }),
      ),
    ).toEqual({ type: "start_call", topic_id: "pulp_therapy" });
    expect(
      parseInterviewerDeviceMessage(
        JSON.stringify({
          type: "start_call",
          topic_ids: ["pulp_therapy", "behavior_guidance"],
          question_count: 8,
          difficulty: "hard",
        }),
      ),
    ).toEqual({
      type: "start_call",
      topic_ids: ["pulp_therapy", "behavior_guidance"],
      question_count: 8,
      difficulty: "hard",
    });
    expect(
      parseInterviewerDeviceMessage(
        JSON.stringify({ type: "start_call", question_count: 11, difficulty: "expert" }),
      ),
    ).toBeNull();
    expect(
      parseInterviewerDeviceMessage(
        JSON.stringify({ type: "candidate_text", text: "  I would reassess the child.  " }),
      ),
    ).toEqual({
      type: "candidate_text",
      text: "I would reassess the child.",
    });
    expect(
      parseInterviewerDeviceMessage(
        JSON.stringify({ type: "candidate_text", text: " ".repeat(20) }),
      ),
    ).toBeNull();
    expect(parseInterviewerDeviceMessage("null")).toBeNull();
    expect(parseInterviewerDeviceMessage(JSON.stringify({ type: "unknown" }))).toBeNull();
  });

  it("resamples PCM when provider and device rates differ", () => {
    const source = new Uint8Array(12);
    const view = new DataView(source.buffer);

    for (const [index, sample] of [0, 1_000, 2_000, 3_000, 4_000, 5_000].entries()) {
      view.setInt16(index * 2, sample, true);
    }

    const output = resamplePcm16(source, 24_000, 16_000);
    expect(output.byteLength).toBe(8);

    const samples = Array.from({ length: 4 }, (_, index) =>
      new DataView(output.buffer).getInt16(index * 2, true),
    );

    expect(samples).toEqual([0, 1_500, 3_000, 4_500]);
  });

  it("preserves Gemini's native 24 kHz PCM without resampling", () => {
    const source = new Uint8Array([0, 1, 2, 3, 4, 5]);
    expect(resamplePcm16(source, 24_000, 24_000)).toEqual(source);
  });

  it("configures one Gemini Live session for audio, transcripts, and VAD", () => {
    const config = geminiLiveConfig(PEDIATRIC_TOPICS[0]);
    expect(GEMINI_LIVE_MODEL).toBe("@google/gemini-live-latest");
    expect(config.responseModalities).toEqual(["AUDIO"]);
    expect(config.inputAudioTranscription).toEqual({});
    expect(config.outputAudioTranscription).toEqual({});
    expect(config.contextWindowCompression).toEqual({ slidingWindow: {} });
    expect(config.sessionResumption).toEqual({});
    expect(
      geminiLiveConfig(PEDIATRIC_TOPICS[0], { sessionResumptionHandle: "resume-token" })
        .sessionResumption,
    ).toEqual({ handle: "resume-token" });

    const recoveryInstruction = z.string().parse(
      geminiLiveConfig(PEDIATRIC_TOPICS[0], {
        recoveryContext: {
          casePresentation: "A four-year-old presents with pain.",
          currentQuestion: "How would you assess cooperation?",
          persistedAnswerCount: 2,
          plannedQuestionCount: 6,
        },
      }).systemInstruction,
    );

    expect(recoveryInstruction).toContain("A four-year-old presents with pain");
    expect(recoveryInstruction).toContain("How would you assess cooperation?");
    expect(recoveryInstruction).toContain("persisted 2 of 6 scored exchanges");
    expect(config.thinkingConfig).toEqual({
      thinkingLevel: "MINIMAL",
    });
    expect(config.speechConfig).toMatchObject({
      voiceConfig: { prebuiltVoiceConfig: { voiceName: "Charon" } },
    });
    expect(config.realtimeInputConfig?.automaticActivityDetection).toMatchObject({
      disabled: true,
    });
    expect(config.tools).toEqual([
      {
        functionDeclarations: [
          expect.objectContaining({
            name: TURN_DISPOSITION_TOOL,
            behavior: "BLOCKING",
            // SAFETY: Vitest consumes this JSON-schema matcher only as an expected value.
            parametersJsonSchema: expect.objectContaining({
              properties: {
                disposition: {
                  type: "string",
                  enum: ["advance_skillset", "probe_current_answer", "provide_case_information"],
                },
              },
              required: ["disposition"],
            }) as z.infer<ReturnType<typeof z.json>>,
          }),
        ],
      },
    ]);
    const instruction = z.string().parse(config.systemInstruction);
    expect(instruction).toContain("Topic: Behavior Guidance");
    expect(instruction).toContain("Temperament and cooperation potential");
  });

  it("uses the persisted exchange count to direct every classified turn", () => {
    expect(turnDispositionToolOutput("advance_skillset", 3)).toContain("Ask clinical question 5");
    expect(turnDispositionToolOutput("advance_skillset", 5)).toContain("scored exchange 6 of 6");
    expect(turnDispositionToolOutput("advance_skillset", 5)).toContain("Ask no further question");
    expect(turnDispositionToolOutput("probe_current_answer", 3)).toContain(
      "this turn does not advance it",
    );
    expect(turnDispositionToolOutput("provide_case_information", 3)).toContain(
      "this turn does not advance it",
    );
    expect(turnDispositionToolOutput("advance_skillset", 7, 8)).toContain("scored exchange 8 of 8");
  });

  it("keeps device defaults while accepting configurable combo interviews", () => {
    expect(resolveInterviewConfiguration({ legacyTopicId: "pulp_therapy" })).toEqual({
      topicIds: ["pulp_therapy"],
      questionCount: DEFAULT_INTERVIEW_QUESTION_COUNT,
      difficulty: DEFAULT_INTERVIEW_DIFFICULTY,
    });

    const configuration = resolveInterviewConfiguration({
      topicIds: ["behavior_guidance", "pulp_therapy", "growth_development", "advocacy_education"],
      questionCount: 3,
      difficulty: "hard",
    });

    expect(configuration).toEqual({
      topicIds: ["behavior_guidance", "pulp_therapy", "growth_development", "advocacy_education"],
      questionCount: 4,
      difficulty: "hard",
    });
    assert(configuration);

    const combo = buildInterviewTopic(configuration.topicIds);
    expect(combo.id).toBe("combo");
    expect(combo.label).toContain("Behavior Guidance + Pulp Therapy");
    expect(combo.caseScope).toContain("one coherent pediatric patient scenario");
    expect(combo.competencies.slice(0, 4).map((item) => item.skillset)).toEqual([
      expect.stringContaining("Behavior Guidance:"),
      expect.stringContaining("Pulp Therapy:"),
      expect.stringContaining("Growth & Development:"),
      expect.stringContaining("Advocacy and Education:"),
    ]);
  });

  it("configures a hard combo case for the requested question target", () => {
    const combo = buildInterviewTopic(["behavior_guidance", "pulp_therapy"]);

    const instruction = z
      .string()
      .parse(geminiLiveConfig(combo, { questionCount: 8, difficulty: "hard" }).systemInstruction);

    expect(instruction).toContain("Combo: Behavior Guidance + Pulp Therapy");
    expect(instruction).toContain("8-QUESTION PLAN");
    expect(instruction).toContain("Level: hard");
    expect(instruction).toContain("Count exactly 8 substantive candidate answers");
    expect(
      instruction.match(/^\d+\. .+\[(?:remember|understand_apply|analyze_evaluate)\]$/gm),
    ).toHaveLength(8);
  });

  it("offers the ten requested oral-board study topics", () => {
    expect(PEDIATRIC_TOPICS).toHaveLength(10);
    expect(new Set(PEDIATRIC_TOPICS.map(({ id }) => id)).size).toBe(10);
    expect(PEDIATRIC_TOPICS.map(({ label }) => label)).toEqual([
      "Behavior Guidance",
      "Growth & Development",
      "Oral Facial Injury, Emergency Care & Oral Surgery",
      "Diagnosis, Oral Pathology, Oral Radiology, and Oral Medicine",
      "Prevention & Health Promotion",
      "Dental Caries Diagnosis, Non-Restorative Caries Management and Restorative Treatment",
      "Pulp Therapy",
      "Special Health Care Needs",
      "Advocacy and Education",
      "Elements of Pediatric Dental Practice",
    ]);

    for (const topic of PEDIATRIC_TOPICS) {
      expect(topic.studyMaterial.length).toBeGreaterThan(20);
      expect(topic.caseScope.length).toBeGreaterThan(80);
      expect(topic.competencies).toHaveLength(6);
      expect("starterQuestion" in topic).toBe(false);
    }
  });

  it("grades a full exam, and a short one when the interview ended early", () => {
    const evaluation = sampleReport().evaluation;
    expect(interviewEvaluationSchema.parse(evaluation).exchanges).toHaveLength(6);
    // An interview ended explicitly is still worth grading on whatever the candidate answered.
    expect(
      interviewEvaluationSchema.parse({
        ...evaluation,
        exchanges: evaluation.exchanges.slice(0, 2),
      }).exchanges,
    ).toHaveLength(2);
    expect(() => interviewEvaluationSchema.parse({ ...evaluation, exchanges: [] })).toThrow(
      /Too (?:small|big)/,
    );
    expect(() =>
      interviewEvaluationSchema.parse({
        ...evaluation,
        exchanges: Array.from({ length: 11 }, () => evaluation.exchanges[0]),
      }),
    ).toThrow(/Too (?:small|big)/);
  });

  it("accepts descriptive skillset labels longer than 120 characters", () => {
    const evaluation = structuredClone(sampleReport().evaluation);

    const descriptiveSkillset =
      "Assessment and management across clinical findings, caregiver communication, patient safety, informed consent, follow-up, and escalation planning";

    expect(descriptiveSkillset.length).toBeGreaterThan(120);
    evaluation.scoreSummary[1] = {
      ...evaluation.scoreSummary[0],
      skillset: descriptiveSkillset,
    };
    evaluation.exchanges[1].skillset = descriptiveSkillset;

    const parsed = interviewEvaluationSchema.parse(evaluation);

    expect(parsed.scoreSummary[1].skillset).toBe(descriptiveSkillset);
    expect(parsed.exchanges[1].skillset).toBe(descriptiveSkillset);
  });

  it("pins the response schema to the number of exchanges actually answered", async () => {
    const report = sampleReport();

    const transcript = report.evaluation.exchanges.slice(0, 3).map(({ question, answer }) => ({
      question,
      answer,
    }));

    const shortEvaluation = providerEvaluation(report.evaluation, 3);

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(completion(JSON.stringify(shortEvaluation)));

    const evaluation = await evaluateInterview(
      "test-zerorouter-key",
      pulpTherapyTopic,
      transcript,
      8,
      "hard",
    );

    expect(evaluation.exchanges).toHaveLength(3);
    const requestBody = parseProviderRequest(fetchMock.mock.calls[0][1]?.body);
    // The model must not pad a short interview back up to the configured target.
    expect(requestBody.properties.exchanges).toMatchObject({
      minItems: 3,
      maxItems: 3,
      items: {
        // Repeating the transcript would only spend output tokens on it.
        required: ["id", "skillset", "skill", "feedback", "idealResponse", "rationale", "score"],
        additionalProperties: false,
        properties: {
          id: { enum: ["q1", "q2", "q3"] },
          score: { type: "integer", minimum: 1, maximum: 3 },
          skill: { enum: ["remember", "understand_apply", "analyze_evaluate"] },
        },
      },
    });
    expect(requestBody.system).toContain("This interview ended after 3 of 8 planned questions");
    expect(requestBody.system).toContain("configured difficulty was hard");
    expect(
      z.object({ configuration: z.json() }).parse(JSON.parse(requestBody.user)).configuration,
    ).toEqual({
      questionCount: 8,
      difficulty: "hard",
    });
  });

  it("requests a structured review and preserves the recorded transcript", async () => {
    const report = sampleReport();

    const transcript = report.evaluation.exchanges.map(({ question, answer }) => ({
      question,
      answer,
    }));

    const modelEvaluation = providerEvaluation(report.evaluation);

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(completion(JSON.stringify(modelEvaluation)));

    const evaluation = await evaluateInterview("test-zerorouter-key", pulpTherapyTopic, transcript);

    expect(evaluation.exchanges[0]).toMatchObject(transcript[0]);
    const [requestUrl, requestInit] = fetchMock.mock.calls[0];
    expect(requestUrl instanceof Request ? requestUrl.url : requestUrl.toString()).toBe(
      "https://router.lucasarango.space/v1/chat/completions",
    );
    expect(requestInit?.headers).toMatchObject({
      Authorization: "Bearer test-zerorouter-key",
    });
    expect(requestInit?.headers).not.toHaveProperty("x-zerorouter-omit-trace");
    expect(requestInit?.signal).toBeInstanceOf(AbortSignal);
    const requestBody = parseProviderRequest(requestInit?.body);
    expect(requestBody).toMatchObject({ model: "auto", maxTokens: 16_384 });
    expect(requestBody.properties.exchanges).toMatchObject({
      minItems: 6,
      maxItems: 6,
    });

    const evaluationInput = z
      .object({ topic: z.object({ competencies: z.array(z.json()), blueprintWeight: z.number() }) })
      .parse(JSON.parse(requestBody.user));

    expect(evaluationInput.topic.competencies).toHaveLength(6);
    expect(evaluationInput.topic.blueprintWeight).toBe(8);
  });

  it("rejects evaluator output that invents or drops transcript exchanges", async () => {
    const report = sampleReport();

    const transcript = report.evaluation.exchanges.map(({ question, answer }) => ({
      question,
      answer,
    }));

    const dropped = providerEvaluation(report.evaluation);
    dropped.exchanges.pop();
    mockEvaluation(dropped);
    await expect(
      evaluateInterview("test-zerorouter-key", pulpTherapyTopic, transcript),
    ).rejects.toThrow("expected array to have exactly 6 items");

    // Six rows that grade one answer twice also leave one ungraded.
    const repeated = providerEvaluation(report.evaluation);
    repeated.exchanges[5].id = "q1";
    mockEvaluation(repeated);
    await expect(
      evaluateInterview("test-zerorouter-key", pulpTherapyTopic, transcript),
    ).rejects.toThrow("graded 5 distinct exchanges; expected 6");
  });

  it("files each grade with its own answer and derives one summary from them", async () => {
    const graded = providerEvaluation(sampleReport().evaluation, 3);
    graded.exchanges[0].score = 2;
    graded.exchanges[2].rationale = "Weighed the airway first.";
    graded.exchanges.reverse();
    mockEvaluation(graded);

    const evaluation = await evaluateInterview("test-zerorouter-key", pulpTherapyTopic, [
      { question: "One?", answer: "First." },
      { question: "Two?", answer: "Second." },
      { question: "Three?", answer: "Third." },
    ]);

    expect(evaluation.exchanges.map(({ answer, score }) => [answer, score])).toEqual([
      ["First.", 2],
      ["Second.", 3],
      ["Third.", 3],
    ]);
    expect(evaluation.scoreSummary.map(({ score }) => score)).toEqual([2, 3, 3]);
    expect(evaluation.scoreSummary[2].rationale).toBe("Weighed the airway first.");
  });

  it("never reports a pass alongside a failed answer", async () => {
    const graded = providerEvaluation(sampleReport().evaluation, 1);
    const transcript = [{ question: "One?", answer: "First." }];
    mockEvaluation(graded);
    await expect(
      evaluateInterview("test-zerorouter-key", pulpTherapyTopic, transcript),
    ).resolves.toMatchObject({ outcome: "pass" });

    graded.exchanges[0].score = 1;
    mockEvaluation(graded);
    await expect(
      evaluateInterview("test-zerorouter-key", pulpTherapyTopic, transcript),
    ).resolves.toMatchObject({ outcome: "borderline" });

    mockEvaluation({ ...graded, outcome: "not_yet" });
    await expect(
      evaluateInterview("test-zerorouter-key", pulpTherapyTopic, transcript),
    ).resolves.toMatchObject({ outcome: "not_yet" });
  });

  it("shows the grader the opening case and every turn in spoken order", async () => {
    const fetchMock = mockEvaluation(providerEvaluation(sampleReport().evaluation, 1));

    await evaluateInterview(
      "test-zerorouter-key",
      pulpTherapyTopic,
      [
        {
          question: "He is now febrile. What do you do?",
          answer: "Admit him.",
          followUps: [{ question: "Why?", answer: "He is dehydrated." }],
          caseInformation: [
            { request: "Is he drinking?", response: "No.", afterReplies: 1 },
            { request: "Any allergies?", response: "Penicillin.", afterReplies: 0 },
          ],
        },
      ],
      6,
      "standard",
      "Here is your case. A seven-year-old has a toothache.",
    );

    const request = parseProviderRequest(fetchMock.mock.lastCall?.[1]?.body);

    const input = z
      .object({
        casePresentation: z.string(),
        exchanges: z.array(z.object({ turns: z.array(z.object({ text: z.string() })) })),
      })
      .parse(JSON.parse(request.user));

    expect(input.casePresentation).toBe("Here is your case. A seven-year-old has a toothache.");
    expect(input.exchanges[0].turns.map(({ text }) => text)).toEqual([
      "He is now febrile. What do you do?",
      "Any allergies?",
      "Penicillin.",
      "Admit him.",
      "Why?",
      "Is he drinking?",
      "No.",
      "He is dehydrated.",
    ]);
  });

  it("sends examiner follow-ups to the evaluator and restores them verbatim", async () => {
    const report = sampleReport();

    const transcript = report.evaluation.exchanges.map(({ question, answer }, index) => {
      const exchange: InterviewExchange = { question, answer };

      if (index === 0) {
        exchange.followUps = [
          { question: "What would change that plan?", answer: "A change in cooperation." },
        ];
      }

      return exchange;
    });

    // The model never repeats the transcript; the runtime reattaches it.
    mockEvaluation(providerEvaluation(report.evaluation));

    const evaluation = await evaluateInterview("test-zerorouter-key", pulpTherapyTopic, transcript);

    expect(evaluation.exchanges[0].followUps).toEqual(transcript[0].followUps);
    expect(evaluation.exchanges[1].followUps).toBeUndefined();

    const requestBody = parseProviderRequest(vi.mocked(globalThis.fetch).mock.calls[0][1]?.body);

    const evaluationInput = z
      .object({ exchanges: z.array(z.object({ turns: z.array(z.object({ kind: z.string() })) })) })
      .parse(JSON.parse(requestBody.user));

    expect(evaluationInput.exchanges[0].turns.map(({ kind }) => kind)).toEqual([
      "question",
      "answer",
      "probe",
      "answer",
    ]);
    // Prompted content must be credited but must not score the same as
    // content the candidate volunteered.
    expect(requestBody.system).toContain(
      "content the candidate produced only after a probe is still demonstrated knowledge",
    );
    expect(requestBody.system).toContain("is normally a 2 rather than a 3");
  });

  it("builds a cheat sheet about answering, grounded in what needed probing", async () => {
    const report = sampleReport();
    report.evaluation.exchanges[0].followUps = [
      { question: "What would change that plan?", answer: "A change in cooperation." },
    ];
    const cheatsheet = sampleCheatsheet();

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(completion(JSON.stringify(cheatsheet)));

    const built = await buildInterviewCheatsheet(
      "test-zerorouter-key",
      pulpTherapyTopic,
      report.evaluation,
    );

    expect(built).toEqual(cheatsheet);
    const requestBody = parseProviderRequest(fetchMock.mock.calls[0][1]?.body);

    const input = z
      .object({
        probedExchangeCount: z.number(),
        exchanges: z.array(
          z.object({ probesAsked: z.number(), probeQuestions: z.array(z.string()) }),
        ),
      })
      .parse(JSON.parse(requestBody.user));

    expect(input.probedExchangeCount).toBe(1);
    expect(input.exchanges[0].probesAsked).toBe(1);
    expect(input.exchanges[0].probeQuestions).toEqual(["What would change that plan?"]);
    // The student sits a different case next time, so the aid must be about
    // structure rather than this vignette's clinical content.
    expect(requestBody.system).toContain("not about this vignette's clinical facts");
  });

  it("renders the cheat sheet as its own document and inside the review", () => {
    const report = { ...sampleReport(), cheatsheet: sampleCheatsheet() };
    const cheatsheet = buildCheatsheetMarkdown(report);
    expect(cheatsheet).toContain("## Cheat sheet: how to answer next time");
    expect(cheatsheet).toContain("### The answer spine");
    expect(cheatsheet).toContain("### Phrases to borrow");
    expect(cheatsheet).toContain("Commit to a position");
    expect(cheatsheet).toContain("Study aid only.");
    // The standalone sheet must not drag the transcript along with it.
    expect(cheatsheet).not.toContain("### Question 1");
    expect(buildInterviewMarkdown(report)).toContain("## Cheat sheet: how to answer next time");
  });

  it("renders follow-ups and their grading note in the saved review", () => {
    const report = sampleReport();
    report.evaluation.exchanges[0].followUps = [
      { question: "What would change that plan?", answer: "A change in cooperation." },
    ];
    const markdown = buildInterviewMarkdown(report);
    expect(markdown).toContain("**Examiner follow-up**");
    expect(markdown).toContain("What would change that plan?");
    expect(markdown).toContain("including one examiner follow-up");
    // Examiners also probe complete answers, so a probe alone proves no gap.
    expect(markdown).not.toMatch(/needed/i);
    expect(markdown.match(/^### Question /gm)).toHaveLength(6);
  });

  it("renders feedback and spoken model answers in the saved review", () => {
    const markdown = buildInterviewMarkdown(sampleReport());
    expect(markdown).toContain("# Pediatric Oral Boards Practice Report");
    expect(markdown).toContain("## Examiner summary");
    expect(markdown).toContain("**Examiner feedback**");
    expect(markdown).toContain("**Model answer**");
    expect(markdown).toContain("## Practice scoring anchors");
    expect(markdown).toContain(PRACTICE_SCORE_RUBRIC[3]);
    expect(markdown).toContain("not an official result");
    expect(markdown.match(/^### Question /gm)).toHaveLength(6);
  });

  it("omits the case presentation section for reports without one", () => {
    const markdown = buildInterviewMarkdown({ ...sampleReport(), casePresentation: undefined });
    expect(markdown).not.toContain("## Original case presentation");
    expect(markdown).toContain("## Practice scoring anchors");
  });

  it("stores private JSON and Markdown objects under the report ID", async () => {
    const report = sampleReport();
    const puts: ReportWriteWithOptions[] = [];

    const bucket = {
      put(key: string, value: string, options: R2PutOptions) {
        puts.push({ key, value, options });

        return Promise.resolve(null);
      },
    };

    await expect(storeInterviewReport(bucket, report)).resolves.toEqual({
      jsonKey: "pediatric-oral-boards/reports/report-123.json",
      markdownKey: "pediatric-oral-boards/reports/report-123.md",
    });
    expect(puts.map(({ key }) => key)).toEqual([
      "pediatric-oral-boards/reports/report-123.json",
      "pediatric-oral-boards/reports/report-123.md",
    ]);
    expect(puts[0].options.customMetadata).toMatchObject({
      reportId: "report-123",
      topicId: "pulp_therapy",
      outcome: "pass",
    });
  });

  it("keeps successful deterministic writes in place for an idempotent retry", async () => {
    const report = sampleReport();
    const deleted: string[][] = [];

    const bucket = {
      put(key: string) {
        if (key.endsWith(".md")) {
          return Promise.reject(new Error("R2 unavailable"));
        }

        return Promise.resolve(null);
      },
      delete(keys: string[]) {
        deleted.push(keys);

        return Promise.resolve();
      },
    };

    await expect(storeInterviewReport(bucket, report)).rejects.toThrow("R2 unavailable");
    expect(deleted).toEqual([]);
  });

  it("clones nested exchanges and finalizes one typed report snapshot", async () => {
    const report = sampleReport();
    const topic = buildInterviewTopic(["pulp_therapy"]);

    const transcript = report.evaluation.exchanges.map(({ question, answer, followUps }) => {
      const exchange: InterviewExchange = { question, answer };

      if (followUps) {
        exchange.followUps = followUps;
      }

      return exchange;
    });

    const source = [
      {
        question: "What is your first step?",
        answer: "I would assess the child.",
        followUps: [{ question: "Why?", answer: "To prioritize safety." }],
      },
    ];

    const cloned = cloneInterviewExchanges(source);
    const clonedFollowUps = cloned[0].followUps;
    assert(clonedFollowUps);
    clonedFollowUps[0].answer = "Changed after snapshot.";
    expect(source[0].followUps[0].answer).toBe("To prioritize safety.");

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(completion(JSON.stringify(providerEvaluation(report.evaluation))))
      .mockResolvedValueOnce(completion(JSON.stringify(sampleCheatsheet())));
    const stored: ReportWrite[] = [];

    const bucket = {
      put: vi.fn((key: string, value: string) => {
        stored.push({ key, value });

        return Promise.resolve();
      }),
    };

    const casePresentation =
      "Here is your case. A four-year-old presents with swelling around a restored molar.";

    const finalized = await finalizeInterviewReport(
      {
        apiKey: "test-zerorouter-key",
        reportId: "report-snapshot",
        sessionId: "session-snapshot",
        interviewGeneration: "generation-snapshot",
        topicIds: ["pulp_therapy"],
        topic,
        questionCount: 6,
        difficulty: "standard",
        exchanges: transcript,
        casePresentation,
      },
      bucket,
      retry,
    );

    expect(finalized.evaluation.exchanges).toHaveLength(transcript.length);
    // The result is saved before the optional sheet is requested.
    expect(globalThis.fetch).toHaveBeenCalledOnce();

    const reportKeys = [
      "pediatric-oral-boards/reports/report-snapshot.json",
      "pediatric-oral-boards/reports/report-snapshot.md",
    ];

    expect(stored.map(({ key }) => key)).toEqual(reportKeys);

    const storedJson = z
      .object({ casePresentation: z.string() })
      .parse(JSON.parse(stored.find(({ key }) => key.endsWith(".json"))?.value ?? "{}"));

    expect(storedJson.casePresentation).toBe(casePresentation);
    const storedMarkdown = stored.find(({ key }) => key.endsWith(".md"))?.value ?? "";
    expect(storedMarkdown).toContain("## Original case presentation");
    expect(storedMarkdown).toContain(casePresentation);

    stored.length = 0;
    const generatedAt = finalized.report.generatedAt;
    await addInterviewCheatsheet("test-zerorouter-key", topic, finalized.report, bucket, retry);
    expect(stored.map(({ key }) => key)).toEqual([
      "pediatric-oral-boards/reports/report-snapshot-cheatsheet.md",
      ...reportKeys,
    ]);
    expect(stored[2].value).toContain("## Cheat sheet: how to answer next time");
    expect(stored[2].value).toContain(`Generated ${generatedAt}`);
  });
});

/** The evaluator's reply for the first `count` exchanges of an evaluation. */
function providerEvaluation(
  evaluation: StoredInterviewReport["evaluation"],
  count = evaluation.exchanges.length,
) {
  return {
    outcome: evaluation.outcome,
    examinerSummary: evaluation.examinerSummary,
    exchanges: evaluation.exchanges
      .slice(0, count)
      .map(({ skillset, skill, feedback, idealResponse, score }, index) => ({
        id: `q${index + 1}`,
        skillset,
        skill,
        feedback,
        idealResponse,
        rationale: "Findings were integrated into a defensible diagnosis.",
        score,
      })),
  };
}

function mockEvaluation(evaluation: ReturnType<typeof providerEvaluation>) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(completion(JSON.stringify(evaluation)));
}

function sampleReport(): StoredInterviewReport {
  return {
    schemaVersion: 3,
    reportId: "report-123",
    sessionId: "esp32-12345678",
    generatedAt: "2026-08-12T23:00:00.000Z",
    evaluatorModel: "gemini-3.5-flash-lite",
    configuration: {
      topicIds: ["pulp_therapy"],
      questionCount: 6,
      difficulty: "standard",
    },
    casePresentation:
      "Here is your case. A four-year-old presents with swelling and pain around a treated baby tooth.",
    topic: {
      id: "pulp_therapy",
      label: "Pulp Therapy",
      blueprintWeight: 10,
      blueprintSource:
        "https://www.abpd.org/become-certified/oral-clinical-examination/oce-blueprint",
      studyMaterial: "AAPD Pulp Therapy for Primary and Immature Permanent Teeth",
      objectives: "pulpal diagnosis and treatment choices",
      competencies: [
        {
          skillset: "Pulpal diagnosis",
          cognitiveLevel: "analyze_evaluate",
        },
      ],
    },
    evaluation: {
      outcome: "pass",
      examinerSummary: "The candidate gave a safe and organized response.",
      scoreSummary: [
        {
          skillset: "Pulpal diagnosis",
          skill: "analyze_evaluate",
          score: 3,
          rationale: "Findings were integrated into a defensible diagnosis.",
        },
      ],
      exchanges: Array.from({ length: 6 }, (_, index) => ({
        question: `Question ${index + 1}?`,
        answer: `Candidate answer ${index + 1}.`,
        feedback: "The response was focused; add one relevant contingency.",
        idealResponse: "I would begin with a complete clinical and radiographic assessment.",
        skillset: "Pulpal diagnosis",
        skill: "analyze_evaluate" as const,
        score: 3,
      })),
    },
  };
}

function sampleCheatsheet() {
  return {
    headline: "Commit to a position in your first sentence, then justify it.",
    answerSpine: [
      { move: "Commit", whatToSay: "Name your working diagnosis or chosen action first." },
      { move: "Justify", whatToSay: "Tie it to the findings you were given." },
      { move: "Close", whatToSay: "State follow-up and what would change the plan." },
    ],
    questionPatterns: [
      {
        questionType: "Opening assessment question",
        howToOpen: "State what you would do first and why.",
        mustCover: ["A committed first step", "The reason it comes first"],
        commonPitfall: "You listed options without choosing one.",
      },
    ],
    phrasesToBorrow: [
      { dimension: "Commit to a position", phrase: "My working diagnosis is..." },
      { dimension: "Raise safety unprompted", phrase: "Before I start, I would check..." },
    ],
    drills: [
      "Answer three questions aloud, committing in the first sentence.",
      "Rehearse raising safety before the examiner asks for it.",
    ],
  };
}

describe("Gemini Live turn boundaries", () => {
  it("treats either completion signal as a response completion", () => {
    expect(isResponseComplete({ generationComplete: true })).toBe(true);
    expect(isResponseComplete({ turnComplete: true })).toBe(true);
    expect(isResponseComplete({ generationComplete: false, turnComplete: true })).toBe(true);
    expect(isResponseComplete({})).toBe(false);
    expect(isResponseComplete({ generationComplete: false, turnComplete: false })).toBe(false);
  });
});

describe("opening speech fallback", () => {
  it("speaks the exact text in the examiner's voice as raw device PCM", async () => {
    const pcm = Uint8Array.from([1, 0, 2, 0]);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(pcm));

    await expect(
      synthesizeOpeningSpeech("test-zerorouter-key", " Here is\nyour case. "),
    ).resolves.toEqual({ pcm, sampleRate: 24_000 });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://router.lucasarango.space/v1/audio/speech");
    expect(init?.headers).not.toHaveProperty("x-zerorouter-omit-trace");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(z.string().parse(init?.body))).toEqual({
      model: "gemini-3.1-flash-tts-preview",
      input: "Here is your case.",
      voice: "Charon",
      response_format: "pcm",
    });
  });

  it.each([
    ["a WAV container", pcm16Wav(Uint8Array.from([1, 0])), "unexpectedly returned a WAV"],
    ["half a sample", Uint8Array.from([1]), "invalid PCM16 audio"],
    ["oversized audio", new Uint8Array(2_400_002), "oversized audio"],
  ])("rejects %s", async (_label, audio, message) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(Buffer.from(audio)));
    await expect(synthesizeOpeningSpeech("test-zerorouter-key", "Hello.")).rejects.toThrow(message);
  });
});

describe("Gemini Live token", () => {
  it("exchanges the server key for one short-lived token and its model", async () => {
    const issued = { protocol: "gemini-live", model: "gemini-live-1", token: "auth_tokens/one" };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(issued));

    await expect(createLiveToken("test-zerorouter-key", GEMINI_LIVE_MODEL)).resolves.toEqual(
      issued,
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://router.lucasarango.space/v1/live/tokens");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer test-zerorouter-key" });
    expect(JSON.parse(z.string().parse(init?.body))).toEqual({ model: GEMINI_LIVE_MODEL });
  });

  it("refuses a session for a protocol the examiner does not speak", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ protocol: "openai-realtime", model: "other", token: "ek_one" }),
    );
    await expect(createLiveToken("test-zerorouter-key", GEMINI_LIVE_MODEL)).rejects.toThrow(
      z.ZodError,
    );
  });
});

describe("Gemini Live lifecycle guards", () => {
  it("validates bounded, even-length PCM16 input", () => {
    expect(isValidPcm16Input(new ArrayBuffer(2))).toBe(true);
    expect(isValidPcm16Input(new ArrayBuffer(0))).toBe(false);
    expect(isValidPcm16Input(new ArrayBuffer(3))).toBe(false);
    expect(isValidPcm16Input(new ArrayBuffer(MAX_INPUT_PCM_BYTES))).toBe(true);
    expect(isValidPcm16Input(new ArrayBuffer(MAX_INPUT_PCM_BYTES + 2))).toBe(false);
  });

  it("caps the retry delay when reconnect attempts keep failing", () => {
    expect(liveReconnectDelayMs(1, 350)).toBe(350);
    expect(liveReconnectDelayMs(99, 350)).toBe(1_400);
  });

  it("allows real-time PCM jitter but rejects a one-second audio flood", () => {
    const guard = new PcmInputRateGuard();
    const frameBytes = 4_800;
    const startedAt = 1_000;
    const acceptedFrames = Math.floor(MAX_INPUT_PCM_BYTES_PER_SECOND / frameBytes);

    for (let index = 0; index < acceptedFrames; index += 1) {
      expect(guard.accept(frameBytes, startedAt + index)).toBe(true);
    }

    expect(guard.accept(frameBytes, startedAt + acceptedFrames)).toBe(false);
    expect(guard.accept(frameBytes, startedAt + 1_001)).toBe(true);
  });

  it("bounds incremental transcripts and provider audio before decoding", () => {
    expect(appendBoundedTranscript("abcd", "efgh", 6)).toBe("abcd e");
    expect(appendBoundedTranscript("Here is", "your case.")).toBe("Here is your case.");
    expect(appendBoundedTranscript("Here is your case", ".")).toBe("Here is your case.");
    expect(appendBoundedTranscript("abcdef", "ignored", 6)).toBe("abcdef");
    expect(isBoundedProviderAudio("AA==")).toBe(true);
    expect(isBoundedProviderAudio("")).toBe(false);
    expect(isBoundedProviderAudio("A".repeat(512 * 1024 + 1))).toBe(false);
  });
});

describe("provider error retry boundary", () => {
  it("refuses a provider redirect using a fetch mode Workers support", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) =>
      // Workers reject this mode at runtime; Node accepts it.
      init?.redirect === "error"
        ? Promise.reject(new TypeError("Invalid redirect value"))
        : Promise.resolve(
            new Response(null, { status: 302, headers: { Location: "https://wrong.test" } }),
          ),
    );

    await expect(createLiveToken("test-zerorouter-key", GEMINI_LIVE_MODEL)).rejects.toMatchObject({
      status: 302,
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it.each([
    [400, false],
    [429, true],
    [503, true],
  ] as const)(
    "discards the provider's %s body without changing retry decisions",
    async (status, retryable) => {
      const response = new Response("synthetic provider detail", { status });
      assert(response.body);
      const cancel = vi.spyOn(response.body, "cancel");
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(globalThis, "fetch").mockResolvedValue(response);

      await expect(
        evaluateInterview("test-zerorouter-key", pulpTherapyTopic, [
          { question: "One?", answer: "First." },
        ]),
      ).rejects.toMatchObject({ status, retryable });

      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ event: "provider_http_error", operation: "evaluation", status }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic provider detail");
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("cancels a declared oversized evaluation before parsing it", async () => {
    const response = new Response("{}", { headers: { "Content-Length": "1000001" } });
    assert(response.body);
    const cancel = vi.spyOn(response.body, "cancel");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response);

    await expect(
      evaluateInterview("test-zerorouter-key", pulpTherapyTopic, [
        { question: "One?", answer: "First." },
      ]),
    ).rejects.toThrow("Provider response exceeded 1000000 bytes");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("preserves arbitrary JavaScript rejection values without treating them as provider status", () => {
    for (const rejection of [
      undefined,
      null,
      "synthetic failure",
      42,
      { retryable: false },
      new Error("synthetic"),
    ]) {
      expect(shouldRetryProviderError(rejection)).toBe(true);
    }

    expect(shouldRetryProviderError(new ProviderHttpError("synthetic", 400, false))).toBe(false);
    expect(shouldRetryProviderError(new ProviderHttpError("synthetic", 503, true))).toBe(true);
  });
});

type ReportWrite = { key: string; value: string };

type ReportWriteWithOptions = ReportWrite & { options: R2PutOptions };

function completion(content: string): Response {
  return Response.json({ choices: [{ message: { role: "assistant", content } }] });
}

function parseProviderRequest(body: RequestInit["body"]) {
  const request = z
    .object({
      model: z.string(),
      max_tokens: z.number(),
      messages: z.tuple([
        z.object({ role: z.literal("system"), content: z.string() }),
        z.object({ role: z.literal("user"), content: z.string() }),
      ]),
      response_format: z.object({
        type: z.literal("json_schema"),
        json_schema: z.object({
          schema: z.object({ properties: z.object({ exchanges: z.json().optional() }) }),
        }),
      }),
    })
    .parse(JSON.parse(z.string().parse(body)));

  return {
    model: request.model,
    maxTokens: request.max_tokens,
    system: request.messages[0].content,
    user: request.messages[1].content,
    properties: request.response_format.json_schema.schema.properties,
  };
}
