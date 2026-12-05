import { describe, it, expect } from "@jest/globals";
import * as path from "path";

// Import runner module directly from scripts
const runnerPath = path.resolve(__dirname, "../../../scripts/recover_quarantined_play");
const { parseArgs } = require(runnerPath);

describe("Phase 2.18.2C.3.12: Quarantine Recovery Runner CLI Argument & Safety Validation", () => {
  const validBaseArgs = [
    "--playId", "play_user1_sess1",
    "--operatorUid", "op_sec_admin",
    "--expectedRepairedCounter", "5",
    "--projectId", "myartifact-555e3",
  ];

  it("1. Parses completely valid arguments and defaults to DRY-RUN mode", () => {
    const opts = parseArgs(validBaseArgs);
    expect(opts.playId).toBe("play_user1_sess1");
    expect(opts.operatorUid).toBe("op_sec_admin");
    expect(opts.expectedRepairedCounter).toBe(5);
    expect(opts.projectId).toBe("myartifact-555e3");
    expect(opts.isLive).toBe(false);
    expect(opts.isDryRun).toBe(true);
    expect(opts.recoveryNotes).toBe("Operator authorized quarantine recovery");
  });

  it("2. Explicit --live flag activates live recovery mode", () => {
    const opts = parseArgs([...validBaseArgs, "--live"]);
    expect(opts.isLive).toBe(true);
    expect(opts.isDryRun).toBe(false);
  });

  it("3. Explicit --dry-run forces dry-run mode even if --live is passed", () => {
    const opts = parseArgs([...validBaseArgs, "--live", "--dry-run"]);
    expect(opts.isLive).toBe(false);
    expect(opts.isDryRun).toBe(true);
  });

  it("4. Rejects execution if --playId is missing", () => {
    const args = [
      "--operatorUid", "op_sec_admin",
      "--expectedRepairedCounter", "5",
      "--projectId", "myartifact-555e3",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --playId <string> is required. Missing or empty play ID."
    );
  });

  it("5. Rejects execution if --playId is empty whitespace", () => {
    const args = [
      "--playId", "   ",
      "--operatorUid", "op_sec_admin",
      "--expectedRepairedCounter", "5",
      "--projectId", "myartifact-555e3",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --playId <string> is required. Missing or empty play ID."
    );
  });

  it("6. Rejects execution if --operatorUid is missing", () => {
    const args = [
      "--playId", "play_user1_sess1",
      "--expectedRepairedCounter", "5",
      "--projectId", "myartifact-555e3",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --operatorUid <string> is required to establish operator auditability."
    );
  });

  it("7. Rejects execution if --operatorUid is empty whitespace", () => {
    const args = [
      "--playId", "play_user1_sess1",
      "--operatorUid", "  ",
      "--expectedRepairedCounter", "5",
      "--projectId", "myartifact-555e3",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --operatorUid <string> is required to establish operator auditability."
    );
  });

  it("8. Rejects execution if --expectedRepairedCounter is missing", () => {
    const args = [
      "--playId", "play_user1_sess1",
      "--operatorUid", "op_sec_admin",
      "--projectId", "myartifact-555e3",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --expectedRepairedCounter <integer> is required."
    );
  });

  it("9. Rejects negative --expectedRepairedCounter", () => {
    const args = [
      "--playId", "play_user1_sess1",
      "--operatorUid", "op_sec_admin",
      "--expectedRepairedCounter", "-1",
      "--projectId", "myartifact-555e3",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --expectedRepairedCounter must be a non-negative safe integer (>= 0). Received: '-1'."
    );
  });

  it("10. Rejects fractional / float --expectedRepairedCounter", () => {
    const args = [
      "--playId", "play_user1_sess1",
      "--operatorUid", "op_sec_admin",
      "--expectedRepairedCounter", "3.14",
      "--projectId", "myartifact-555e3",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --expectedRepairedCounter must be a non-negative safe integer (>= 0). Received: '3.14'."
    );
  });

  it("11. Rejects non-numeric --expectedRepairedCounter", () => {
    const args = [
      "--playId", "play_user1_sess1",
      "--operatorUid", "op_sec_admin",
      "--expectedRepairedCounter", "not-a-number",
      "--projectId", "myartifact-555e3",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --expectedRepairedCounter must be a non-negative safe integer (>= 0). Received: 'not-a-number'."
    );
  });

  it("12. Accepts 0 as a valid --expectedRepairedCounter", () => {
    const args = [
      "--playId", "play_user1_sess1",
      "--operatorUid", "op_sec_admin",
      "--expectedRepairedCounter", "0",
      "--projectId", "myartifact-555e3",
    ];
    const opts = parseArgs(args);
    expect(opts.expectedRepairedCounter).toBe(0);
  });

  it("13. Rejects execution if --projectId is missing (never silently default)", () => {
    const args = [
      "--playId", "play_user1_sess1",
      "--operatorUid", "op_sec_admin",
      "--expectedRepairedCounter", "5",
    ];
    expect(() => parseArgs(args)).toThrow(
      "[RUNNER_ARG_ERROR] --projectId <string> is required. Unintended or implicit environment selection is strictly prohibited."
    );
  });

  it("14. Supports aliases --operator and --project", () => {
    const args = [
      "--play-id", "play_user1_sess1",
      "--operator", "op_sec_admin",
      "--expected-repaired-counter", "12",
      "--project", "test-project-123",
      "--notes", "Manual verification of counter after reset",
      "--nowMs", "1764000000000",
    ];
    const opts = parseArgs(args);
    expect(opts.playId).toBe("play_user1_sess1");
    expect(opts.operatorUid).toBe("op_sec_admin");
    expect(opts.expectedRepairedCounter).toBe(12);
    expect(opts.projectId).toBe("test-project-123");
    expect(opts.recoveryNotes).toBe("Manual verification of counter after reset");
    expect(opts.nowMs).toBe(1764000000000);
  });

  it("15. Supports --flag=value format", () => {
    const args = [
      "--playId=play_user1_sess1",
      "--operatorUid=op_sec_admin",
      "--expectedRepairedCounter=42",
      "--projectId=myartifact-555e3",
      "--notes=Test recovery via equals format",
    ];
    const opts = parseArgs(args);
    expect(opts.playId).toBe("play_user1_sess1");
    expect(opts.operatorUid).toBe("op_sec_admin");
    expect(opts.expectedRepairedCounter).toBe(42);
    expect(opts.projectId).toBe("myartifact-555e3");
    expect(opts.recoveryNotes).toBe("Test recovery via equals format");
  });

  it("16. Preserves valid but unintended project ID without silently defaulting to production", () => {
    const unintendedId = "unintended-eval-project-888";
    const args = [
      "--playId", "play_user1_sess1",
      "--operatorUid", "op_sec_admin",
      "--expectedRepairedCounter", "5",
      "--projectId", unintendedId,
    ];
    const opts = parseArgs(args);
    expect(opts.projectId).toBe(unintendedId);
    expect(opts.projectId).not.toBe("myartifact-555e3");
  });
});
