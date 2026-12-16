import type * as Access from "@/lib/access";
import { principal } from "@/lib/access";

vi.mock("@/lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof Access>()),
  principal: vi.fn(() => Promise.resolve("operator")),
}));

import { beforeEach, describe, expect, it, vi } from "vitest";

import { createReportDownloadHandler, type ReportDownloadEnv } from "@/lib/report-download-handler";

type RouteEnvironment = { env: ReportDownloadEnv };

const getCloudflareContext = vi.fn<() => Promise<RouteEnvironment>>();

const downloadReport = createReportDownloadHandler(async () => (await getCloudflareContext()).env);

const REPORT_ID = "01234567-89ab-4cde-8123-0123456789ab";

beforeEach(() => {
  getCloudflareContext.mockReset();
});

describe("report library downloads", () => {
  it("returns a curated artifact to an authorized user", async () => {
    const get = vi.fn().mockResolvedValue({
      body: new Response("# Public report").body,
    });

    getCloudflareContext.mockResolvedValue({
      env: {
        OPERATOR_SUBS: "operator",
        INTERVIEW_REPORTS: { get },
        REPORT_LIBRARY_ENABLED: "true",
      },
    });

    const response = await downloadReport(
      new Request(`https://oral.example/api/report-library/${REPORT_ID}?kind=report`),
      { params: Promise.resolve({ reportId: REPORT_ID }) },
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("# Public report");
    expect(response.headers.get("Content-Type")).toContain("text/markdown");
    expect(response.headers.get("Content-Disposition")).toContain(`${REPORT_ID}.md`);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(get).toHaveBeenCalledWith(`pediatric-oral-boards/public-reports/${REPORT_ID}.md`);
  });

  it("redacts private session metadata from an enabled public JSON download", async () => {
    const body = JSON.stringify({
      reportId: REPORT_ID,
      sessionId: "web-0123456789abcdef0123456789abcdef",
      evaluation: { outcome: "pass" },
    });

    const get = vi.fn().mockResolvedValue({
      size: body.length,
      text: () => Promise.resolve(body),
    });

    getCloudflareContext.mockResolvedValue({
      env: {
        OPERATOR_SUBS: "operator",
        INTERVIEW_REPORTS: { get },
        REPORT_LIBRARY_ENABLED: "true",
      },
    });

    const response = await downloadReport(
      new Request(`https://oral.example/api/report-library/${REPORT_ID}?kind=json`),
      { params: Promise.resolve({ reportId: REPORT_ID }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      reportId: REPORT_ID,
      evaluation: { outcome: "pass" },
    });
    expect(get).toHaveBeenCalledWith(`pediatric-oral-boards/public-reports/${REPORT_ID}.json`);
  });

  it("returns not found for a missing public artifact", async () => {
    const get = vi.fn().mockResolvedValue(null);
    getCloudflareContext.mockResolvedValue({
      env: {
        OPERATOR_SUBS: "operator",
        INTERVIEW_REPORTS: { get },
        REPORT_LIBRARY_ENABLED: "true",
      },
    });

    const response = await downloadReport(
      new Request(`https://oral.example/api/report-library/${REPORT_ID}?kind=json`),
      { params: Promise.resolve({ reportId: REPORT_ID }) },
    );

    expect(response.status).toBe(404);
    expect(get).toHaveBeenCalledWith(`pediatric-oral-boards/public-reports/${REPORT_ID}.json`);
  });

  it("does not read the bucket while public reports are disabled", async () => {
    const get = vi.fn();
    getCloudflareContext.mockResolvedValue({
      env: {
        OPERATOR_SUBS: "operator",
        INTERVIEW_REPORTS: { get },
        REPORT_LIBRARY_ENABLED: "false",
      },
    });

    const response = await downloadReport(
      new Request(`https://oral.example/api/report-library/${REPORT_ID}?kind=report`),
      { params: Promise.resolve({ reportId: REPORT_ID }) },
    );

    expect(response.status).toBe(404);
    expect(get).not.toHaveBeenCalled();
  });
});

it.each([401, 403, 503] as const)("rejects library access before R2 (%i)", async (status) => {
  vi.mocked(principal).mockResolvedValueOnce(status);
  expect(
    (
      await downloadReport(
        new Request(`https://oral.example/api/report-library/${REPORT_ID}?kind=json`),
        { params: Promise.resolve({ reportId: REPORT_ID }) },
      )
    ).status,
  ).toBe(status);
  expect(getCloudflareContext).not.toHaveBeenCalled();
});

vi.mock("next/headers", () => ({ headers: () => new Headers() }));

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => getCloudflareContext() }));

it.each([401, 403, 503] as const)(
  "keeps both library pages away from storage on denial (%i)",
  async (status) => {
    const { default: index } = await import("@/app/reports/page");
    const { default: detail } = await import("@/app/reports/[reportId]/page");
    vi.mocked(principal).mockResolvedValueOnce(status).mockResolvedValueOnce(status);
    await index();
    await detail({
      params: Promise.resolve({ reportId: REPORT_ID }),
      searchParams: Promise.resolve({}),
    });
    expect(getCloudflareContext).not.toHaveBeenCalled();
  },
);

it("denies ordinary interviewers on all curated routes", async () => {
  const get = vi.fn();
  getCloudflareContext.mockResolvedValue({
    env: { OPERATOR_SUBS: "admin", INTERVIEW_REPORTS: { get }, REPORT_LIBRARY_ENABLED: "true" },
  });
  const { default: index } = await import("@/app/reports/page");
  const { default: detail } = await import("@/app/reports/[reportId]/page");
  expect(await index()).toMatchObject({ props: { status: 403 } });
  expect(
    await detail({
      params: Promise.resolve({ reportId: REPORT_ID }),
      searchParams: Promise.resolve({}),
    }),
  ).toMatchObject({ props: { status: 403 } });
  expect(
    (
      await downloadReport(
        new Request(`https://oral.example/api/report-library/${REPORT_ID}?kind=json`),
        { params: Promise.resolve({ reportId: REPORT_ID }) },
      )
    ).status,
  ).toBe(403);
  expect(get).not.toHaveBeenCalled();
});
