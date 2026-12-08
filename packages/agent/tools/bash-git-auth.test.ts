import { describe, expect, test } from "bun:test";
import { needsGitAuth, wrapCommandWithGitAskPass } from "./bash";

describe("bash automatic ephemeral GIT_ASKPASS auth", () => {
  test("detects git network operations that require authentication", () => {
    expect(needsGitAuth("git push origin main")).toBe(true);
    expect(needsGitAuth("git clone https://github.com/org/repo.git")).toBe(
      true,
    );
    expect(needsGitAuth("git fetch --all")).toBe(true);
    expect(needsGitAuth("git pull --rebase")).toBe(true);
    expect(needsGitAuth("git ls-remote origin")).toBe(true);
    expect(needsGitAuth("git submodule update --init")).toBe(true);
    expect(needsGitAuth("cd repo && git push -u origin feat/subq")).toBe(true);
  });

  test("ignores local non-network git and shell commands", () => {
    expect(needsGitAuth("git status --short")).toBe(false);
    expect(needsGitAuth("git diff HEAD")).toBe(false);
    expect(needsGitAuth("git commit -m 'msg'")).toBe(false);
    expect(needsGitAuth("bun test")).toBe(false);
  });

  test("wraps command with ephemeral 0700 GIT_ASKPASS and cleanup trap without plaintext token in command", () => {
    const token = "gho_secret_token_12345";
    const wrapped = wrapCommandWithGitAskPass("git push origin main", token);
    expect(wrapped).toContain("umask 077");
    expect(wrapped).toContain("chmod 700");
    expect(wrapped).toContain("trap 'rm -f \"$ASKPASS_SCRIPT\"' EXIT INT TERM");
    expect(wrapped).toContain("export GIT_TERMINAL_PROMPT=0");
    expect(wrapped).toContain('export GIT_ASKPASS="$ASKPASS_SCRIPT"');
    expect(wrapped).toContain("git push origin main");
    // Raw token never appears literally in the script (base64-encoded for askpass)
    expect(wrapped).not.toContain(token);
  });
});
