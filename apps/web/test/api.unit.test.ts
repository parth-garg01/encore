import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactHref, createEventFeed, fetchFinding, fetchReport, fetchRun } from "../src/api.ts";

const RUN = "run_20261221T120000Z_test01";
afterEach(() => vi.unstubAllGlobals());

describe("IDs from the address bar", () => {
  it.each(["..", ".", "", "a/b", "a?b", "%2e%2e", "run 1"])("%j never becomes a request path", async (id) => {
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    await expect(fetchRun(id)).rejects.toThrow("invalid ID");
    await expect(fetchReport(id)).rejects.toThrow("invalid ID");
    await expect(fetchFinding(RUN, id)).rejects.toThrow("invalid ID");
    expect(artifactHref(id, "report.md")).toBeNull();
    const states: string[] = [];
    createEventFeed(id, { onEvents: () => undefined, onState: (s) => states.push(s) }).close();
    expect(states).toEqual(["disconnected"]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reads the history of a valid run", async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined));
    const feed = createEventFeed(RUN, { onEvents: () => undefined, onState: () => undefined }, { fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    feed.close();
    expect(String(fetchImpl.mock.calls[0]?.at(0))).toMatch(new RegExp(`^/api/runs/${RUN}/events`));
  });

  it("requests the path of a valid run and finding", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchImpl);
    await fetchFinding(RUN, "fnd_0001");
    expect(fetchImpl).toHaveBeenCalledWith(`/api/runs/${RUN}/findings/fnd_0001`, expect.anything());
    expect(artifactHref(RUN, "cases/a b/x.json")).toBe(`/api/runs/${RUN}/artifacts/cases/a%20b/x.json`);
  });
});
