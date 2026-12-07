import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiGet, setPersonAccessPrompt } from "../../src/lib/api";

const reasonRequired = { error: { code: "person_access_reason_required", message: "state a reason" } };

function stubBrowser(): void {
  vi.stubGlobal("location", {
    pathname: "/o/acme/people",
    search: "",
    origin: "https://gitai.test",
    assign: vi.fn(),
  });
}

/** Answers the listed responses in order, one per call. */
function stubFetch(answers: { status: number; body: unknown }[]): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(() => {
    const next = answers.shift();
    if (next === undefined) {
      throw new Error("unexpected extra request");
    }
    return Promise.resolve(
      new Response(JSON.stringify(next.body), {
        status: next.status,
        headers: { "content-type": "application/json" },
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("person access prompt (PRV2)", () => {
  beforeEach(() => {
    stubBrowser();
  });
  afterEach(() => {
    setPersonAccessPrompt(null);
    vi.unstubAllGlobals();
  });

  it("asks for the reason on 403 person_access_reason_required and retries once when it is given", async () => {
    const fetchMock = stubFetch([
      { status: 403, body: reasonRequired },
      { status: 200, body: { rows: [1] } },
    ]);
    const prompt = vi.fn(() => Promise.resolve(true));
    setPersonAccessPrompt(prompt);
    await expect(apiGet("/v1/coverage?scope=person")).resolves.toEqual({ rows: [1] });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws the 403 when the person cancels", async () => {
    stubFetch([{ status: 403, body: reasonRequired }]);
    setPersonAccessPrompt(() => Promise.resolve(false));
    await expect(apiGet("/v1/coverage?scope=person")).rejects.toMatchObject({
      status: 403,
      code: "person_access_reason_required",
    });
  });

  it("does not retry twice when the retry is refused again", async () => {
    const fetchMock = stubFetch([
      { status: 403, body: reasonRequired },
      { status: 403, body: reasonRequired },
    ]);
    const prompt = vi.fn(() => Promise.resolve(true));
    setPersonAccessPrompt(prompt);
    await expect(apiGet("/v1/coverage?scope=person")).rejects.toMatchObject({
      code: "person_access_reason_required",
    });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("leaves every other error alone, and works without a registered prompt", async () => {
    stubFetch([{ status: 403, body: { error: { code: "per_person_disabled", message: "off" } } }]);
    const prompt = vi.fn(() => Promise.resolve(true));
    setPersonAccessPrompt(prompt);
    await expect(apiGet("/v1/coverage?scope=person")).rejects.toMatchObject({ code: "per_person_disabled" });
    expect(prompt).not.toHaveBeenCalled();
    setPersonAccessPrompt(null);
    stubFetch([{ status: 403, body: reasonRequired }]);
    await expect(apiGet("/v1/coverage?scope=person")).rejects.toMatchObject({
      code: "person_access_reason_required",
    });
  });
});
