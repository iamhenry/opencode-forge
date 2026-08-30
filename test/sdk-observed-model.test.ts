import { describe, test, expect } from "bun:test";
import { SdkSessionRunner } from "../src/sdk.ts";

/** Fake SDK client returning session.messages in a given wire shape. */
function fakeClient(messages: unknown[] | string) {
  return { session: { messages: async () => ({ data: messages }) } };
}

describe("SdkSessionRunner.observedModel (live V1 wire shape)", () => {
  test("live 1.18.x shape: info.role === 'assistant' with providerID/modelID", async () => {
    const runner = new SdkSessionRunner(
      fakeClient([
        { info: { id: "msg_u", role: "user" }, parts: [{ type: "text", text: "hi" }] },
        { info: { id: "msg_a", role: "assistant", providerID: "ollama-cloud", modelID: "nemotron-3-ultra" }, parts: [{ type: "text", text: "OK" }] },
      ]) as any,
      "/tmp",
    );
    expect(await runner.observedModel("s1")).toEqual({ providerID: "ollama-cloud", modelID: "nemotron-3-ultra" });
  });

  test("non-assistant messages are ignored (user/tool/unknown roles)", async () => {
    const runner = new SdkSessionRunner(
      fakeClient([
        { info: { role: "user" }, parts: [] },
        { info: { role: "tool", providerID: "should", modelID: "not-leak" }, parts: [] },
        { info: {}, parts: [] },
      ]) as any,
      "/tmp",
    );
    expect(await runner.observedModel("s1")).toBeNull();
  });

  test("drift fallback: legacy info.type === 'assistant' still recognized", async () => {
    const runner = new SdkSessionRunner(
      fakeClient([{ info: { type: "assistant", providerID: "p", modelID: "m" }, parts: [] }]) as any,
      "/tmp",
    );
    expect(await runner.observedModel("s1")).toEqual({ providerID: "p", modelID: "m" });
  });

  test("last assistant message wins", async () => {
    const runner = new SdkSessionRunner(
      fakeClient([
        { info: { role: "assistant", providerID: "p1", modelID: "m1" }, parts: [] },
        { info: { role: "user" }, parts: [] },
        { info: { role: "assistant", providerID: "p2", modelID: "m2" }, parts: [] },
      ]) as any,
      "/tmp",
    );
    expect(await runner.observedModel("s1")).toEqual({ providerID: "p2", modelID: "m2" });
  });

  test("SDK failure => null (pipeline fail-closes on distinctness)", async () => {
    const runner = new SdkSessionRunner(
      { session: { messages: async () => ({ error: { _tag: "InternalServerError" } }) } } as any,
      "/tmp",
    );
    expect(await runner.observedModel("s1")).toBeNull();
  });

  test("malformed payload (non-array) => null", async () => {
    const runner = new SdkSessionRunner(fakeClient("nonsense") as any, "/tmp");
    expect(await runner.observedModel("s1")).toBeNull();
  });
});
