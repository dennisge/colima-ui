import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { limaApi, type LimaInstance } from "../lib/api";
import LinuxVMs from "./LinuxVMs.svelte";

vi.mock("../lib/api", () => ({
  limaApi: {
    create: vi.fn(),
    list: vi.fn(),
    shell: vi.fn(),
    start: vi.fn(),
    templates: vi.fn(),
  },
}));

vi.mock("../lib/globalToast", () => ({ globalToast: vi.fn() }));

const vm: LimaInstance = {
  name: "alpine-test",
  status: "Stopped",
  arch: "aarch64",
  cpus: "4",
  memory: "8 GiB",
  disk: "24 GiB",
  dir: "/tmp/lima/alpine-test",
};

function deferredStart() {
  let complete!: (message: string) => void;
  const pending = new Promise<string>((resolve) => { complete = resolve; });
  return { pending, complete };
}

describe("Linux VM shell", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(limaApi.list).mockResolvedValue([]);
    vi.mocked(limaApi.templates).mockResolvedValue("ubuntu\nalpine");
  });

  it("runs ordinary commands with the selected guest directory and keeps it after a failed cd", async () => {
    vi.mocked(limaApi.list).mockResolvedValue([{ ...vm, status: "Running" }]);
    vi.mocked(limaApi.shell)
      .mockResolvedValueOnce("/\n")
      .mockResolvedValueOnce("tmp\n")
      .mockResolvedValueOnce("/tmp\n")
      .mockRejectedValueOnce(new Error("No such directory"))
      .mockResolvedValueOnce("/tmp\n")
      .mockResolvedValueOnce("/\n")
      .mockResolvedValueOnce("/home/guest\n")
      .mockResolvedValueOnce("/home/guest\n");
    render(LinuxVMs);
    await fireEvent.click(await screen.findByText(vm.name));
    const input = screen.getByRole("textbox");
    const button = screen.getByRole("button", { name: "Run" });

    for (const command of ["pwd", "ls", "cd /tmp", "cd missing", "pwd", "cd ..", "cd"]) {
      await fireEvent.input(input, { target: { value: command } });
      await fireEvent.click(button);
      await waitFor(() => expect(button).toBeEnabled());
    }

    expect(vi.mocked(limaApi.shell).mock.calls).toEqual([
      [vm.name, "pwd", "/"],
      [vm.name, "ls", "/"],
      [vm.name, "pwd -P", "/tmp"],
      [vm.name, "pwd -P", "/tmp/missing"],
      [vm.name, "pwd", "/tmp"],
      [vm.name, "pwd -P", "/tmp/.."],
      [vm.name, "printenv HOME", "/"],
      [vm.name, "pwd -P", "/home/guest"],
    ]);
    expect(input).toHaveAttribute("placeholder", `${vm.name}:/home/guest$ Enter command...`);
    expect(screen.getByText(/No such directory/)).toBeTruthy();
  });

  it("accepts a quoted guest directory when a successful probe also emits a warning", async () => {
    vi.mocked(limaApi.list).mockResolvedValue([{ ...vm, status: "Running" }]);
    vi.mocked(limaApi.shell)
      .mockResolvedValueOnce("/tmp/guest files\nlimactl: warning: optional host agent is unavailable\n")
      .mockResolvedValueOnce("command output\nlimactl: warning: optional host agent is unavailable\n");
    render(LinuxVMs);
    await fireEvent.click(await screen.findByText(vm.name));
    const input = screen.getByRole("textbox");
    const button = screen.getByRole("button", { name: "Run" });

    await fireEvent.input(input, { target: { value: 'cd "/tmp/guest files"' } });
    await fireEvent.click(button);
    await waitFor(() => expect(input).toHaveAttribute(
      "placeholder",
      `${vm.name}:/tmp/guest files$ Enter command...`,
    ));

    await fireEvent.input(input, { target: { value: "pwd" } });
    await fireEvent.click(button);
    await waitFor(() => expect(screen.getByText(/command output/)).toBeTruthy());

    expect(vi.mocked(limaApi.shell).mock.calls).toEqual([
      [vm.name, "pwd -P", "/tmp/guest files"],
      [vm.name, "pwd", "/tmp/guest files"],
    ]);
    expect(screen.getByText(/optional host agent is unavailable/)).toBeTruthy();
  });

  it("ignores a command result from a closed shell and prevents duplicate submissions", async () => {
    const shell = deferredStart();
    vi.mocked(limaApi.list).mockResolvedValue([{ ...vm, status: "Running" }]);
    vi.mocked(limaApi.shell).mockReturnValue(shell.pending);
    render(LinuxVMs);
    await fireEvent.click(await screen.findByText(vm.name));

    const input = screen.getByRole("textbox");
    await fireEvent.input(input, { target: { value: "cd /tmp" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
    await fireEvent.input(input, { target: { value: "pwd" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(limaApi.shell).toHaveBeenCalledExactlyOnceWith(vm.name, "pwd -P", "/tmp");

    await fireEvent.click(screen.getByRole("button", { name: "Close details" }));
    await fireEvent.click(screen.getByText(vm.name));
    shell.complete("/tmp\n");
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveAttribute(
      "placeholder", `${vm.name}:/$ Enter command...`,
    ));
    expect(screen.getByRole("textbox")).toHaveValue("");
  });
});
