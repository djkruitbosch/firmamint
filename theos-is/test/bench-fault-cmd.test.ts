// FM-42 review: a failed or timed-out fault command maps to a safe `bench:` line (SIMULATED / PROTOTYPE).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FAULT_CMD_TIMEOUT_MS, faultCmdError, restoreLine } from "../src/bench-run.js";

const FAULT_SH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "devnet", "avalanche-fault.sh");
const linux = process.platform === "linux";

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

describe("restoreLine", () => {
  it("reads exit 3 (no saved fault state) as nothing to restore, not as a failed restore", () => {
    expect(restoreLine("F5", faultCmdError({ status: 3 }, "F5", "up")))
      .toBe("bench: F5: nothing to restore after the run stopped early (no saved fault state: never stopped, or its nodes were already restarted)");
  });
  it("names any other failure as not restored", () => {
    expect(restoreLine("F5b", faultCmdError({ code: "ETIMEDOUT" }, "F5b", "up")))
      .toBe("bench: F5b not restored after the run stopped early (fault command F5b up timed out after 120 s)");
    expect(restoreLine("F5", faultCmdError({ status: 1 }, "F5", "up"))).toBe("bench: F5 not restored after the run stopped early (fault command F5 up failed (exit 1))");
    expect(restoreLine("$(x)", new Error("/home/x"))).toBe("bench: fault not restored after the run stopped early (error)");
  });
});

// FM-42 review 2026-11-30 03:10: a restarted node must not keep the runner's stdout pipe open. A stand-in "node"
// (bash that writes its pid, then sleeps 30 s) is started the way avalanche-fault.sh restarts a validator, under
// execFileSync with a pipe on stdout, as the runner calls it. SIMULATED / PROTOTYPE.
describe.skipIf(!linux)("avalanche-fault.sh restart leaves no process on the caller's stdout", () => {
  const withNode = (run: (work: string, sd: string, pidFile: string) => void): void => {
    const work = mkdtempSync(join(tmpdir(), "fm42-restart-"));
    const pidFile = join(work, "node.pid");
    const sd = join(work, ".fault-F5");
    execFileSync("mkdir", ["-p", sd]);
    writeFileSync(join(sd, "9650.cmdline"), ["bash", "-c", `echo $$ >${pidFile}; exec sleep 30`, ""].join("\0"));
    writeFileSync(join(sd, "9650.cwd"), work);
    try {
      run(work, sd, pidFile);
    } finally {
      for (let i = 0; i < 50; i++) {
        try { process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL"); break; } catch { execFileSync("sleep", ["0.1"]); }
      }
      rmSync(work, { recursive: true, force: true });
    }
  };

  it("restart_saved (via __restart) returns at once and the node keeps running", () => {
    withNode((work, sd, pidFile) => {
      const t0 = Date.now();
      const out = execFileSync("bash", [FAULT_SH, "__restart", sd, "9650"], {
        encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, AVA_WORK: work },
      });
      expect(Date.now() - t0).toBeLessThan(4000);
      expect(out.trim()).toBe("restarted 9650");
      let pid = "";
      for (let i = 0; i < 50 && !pid; i++) {
        try { pid = readFileSync(pidFile, "utf8").trim(); } catch { execFileSync("sleep", ["0.1"]); }
      }
      expect(() => process.kill(Number(pid), 0)).not.toThrow();
    });
  });

  it("the old form (redirect inside, no exec) holds the pipe: the check above would catch it", () => {
    withNode((work, sd) => {
      const old = `mapfile -d '' args <"$1/9650.cmdline"; (cd "$(cat "$1/9650.cwd")" && setsid env "\${args[@]}" </dev/null >>"$2/restart.log" 2>&1 &)`;
      const e = thrown(() => execFileSync("bash", ["-c", old, "x", sd, work], { timeout: 2000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] }));
      expect((e as { code?: string }).code).toBe("ETIMEDOUT");
    });
  });
});
