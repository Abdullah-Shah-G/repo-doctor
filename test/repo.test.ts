import { describe, expect, it } from "vitest";
import { parseRepoRef, repoUrl } from "../src/repo.js";

describe("parseRepoRef", () => {
  it("accepts owner/name", () => {
    expect(parseRepoRef("Abdullah-Shah-G/recall")).toEqual({
      owner: "Abdullah-Shah-G",
      name: "recall",
    });
  });

  it("accepts a full GitHub URL, a .git suffix and extra path segments", () => {
    expect(parseRepoRef("https://github.com/owner/name.git/tree/main")).toEqual({
      owner: "owner",
      name: "name",
    });
    expect(parseRepoRef("https://github.com/owner/name/")).toEqual({
      owner: "owner",
      name: "name",
    });
    expect(parseRepoRef("https://www.github.com/owner/name?tab=readme")).toEqual({
      owner: "owner",
      name: "name",
    });
  });

  it("accepts a bare github.com host", () => {
    expect(parseRepoRef("github.com/owner/name")).toEqual({
      owner: "owner",
      name: "name",
    });
  });

  it("trims whitespace", () => {
    expect(parseRepoRef("  owner/name  ")).toEqual({ owner: "owner", name: "name" });
  });

  it("rejects an empty input", () => {
    expect(() => parseRepoRef("   ")).toThrow(/Give me a repository/);
  });

  it("rejects a host that only looks like GitHub", () => {
    expect(() => parseRepoRef("https://github.com.evil.test/owner/name")).toThrow(
      /Only github\.com/,
    );
    expect(() => parseRepoRef("https://gitlab.com/owner/name")).toThrow(
      /Only github\.com/,
    );
  });

  it("rejects a URL without a repository", () => {
    expect(() => parseRepoRef("https://github.com/owner")).toThrow(
      /does not name a repository/,
    );
    expect(() => parseRepoRef("https://github.com/")).toThrow(
      /does not name a repository/,
    );
  });

  it("rejects bare text without a slash", () => {
    expect(() => parseRepoRef("recall")).toThrow(/Expected owner\/name/);
  });

  it("rejects a segment with characters GitHub does not allow", () => {
    expect(() => parseRepoRef("owner/na me")).toThrow(/Expected owner\/name|not a valid/);
  });

  it("rejects a malformed URL", () => {
    expect(() => parseRepoRef("https://")).toThrow(/not a URL/);
  });

  it("builds the canonical URL", () => {
    expect(repoUrl({ owner: "a", name: "b" })).toBe("https://github.com/a/b");
  });
});
