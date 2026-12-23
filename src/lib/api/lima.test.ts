import { beforeEach, describe, expect, it, vi } from "vitest";
import { limaApi } from "./lima";
import * as gapClient from "./gapClient";

vi.mock("./gapClient", () => ({
  gapOp: vi.fn(),
}));

describe("limaApi.shell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(gapClient.gapOp).mockResolvedValue("");
  });

  it("routes an optional guest workdir through GAP without shell interpolation", async () => {
    await limaApi.shell("alpine-test", "pwd -P", "/tmp/guest files");

    expect(gapClient.gapOp).toHaveBeenCalledWith("mutation", "limaShell", {
      name: "alpine-test",
      command: "pwd -P",
      workdir: "/tmp/guest files",
    });
  });

  it("omits workdir for backward-compatible shell calls", async () => {
    await limaApi.shell("alpine-test", "uname -a");

    expect(gapClient.gapOp).toHaveBeenCalledWith("mutation", "limaShell", {
      name: "alpine-test",
      command: "uname -a",
    });
  });
});
