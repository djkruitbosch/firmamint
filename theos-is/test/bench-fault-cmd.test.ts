// FM-42 review: a failed or timed-out fault command maps to a safe `bench:` line (SIMULATED / PROTOTYPE).
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FAULT_CMD_TIMEOUT_MS, faultCmdError } from "../src/bench-run.js";

const thrown = (f: () => unknown): unknown => {
  try { f(); } catch (e) { return e; }
  throw new Error("did not throw");
};

describe("faultCmdError", () => {
  it("maps an execFileSync timeout to a bench: line with the cap", () => {
    const e = thrown(() => execFileSync("bash", ["-c", "sleep 5"], { timeout: 1000, killSignal: "SIGKILL", stdio: "ignore" }));
    const m = faultCmdError(e, "F5", "up", 1000).message;
    expect(m).toBe("bench: fault command F5 up timed out after 1 s");
    expect(faultCmdError({ code: "ETIMEDOUT" }, "F5b", "down").message)
      .toBe(`bench: fault command F5b down timed out after ${FAULT_CMD_TIMEOUT_MS / 1000} s`);
  });

  it("maps a non-zero exit and a signal, and never passes the command's output on", () => {
    const e = thrown(() => execFileSync("bash", ["-c", "echo secret-ish; exit 3"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
    const m = faultCmdError(e, "F5", "down").message;
    expect(m).toBe("bench: fault command F5 down failed (exit 3)");
    expect(m).not.toContain("secret-ish");
    expect(faultCmdError({ status: null, signal: "SIGTERM" }, "F5", "up").message).toBe("bench: fault command F5 up stopped by SIGTERM");
    expect(faultCmdError(new Error("/home/x/path"), "F5", "up").message).toBe("bench: fault command F5 up failed");
  });

  it("does not echo an unexpected fault name", () => {
    expect(faultCmdError({ code: "ETIMEDOUT" }, "$(x)", "up").message).toBe("bench: fault command fault up timed out after 120 s");
  });
});
