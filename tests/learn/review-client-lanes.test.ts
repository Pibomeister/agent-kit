import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientLanesFile, DEFAULT_CLIENT_LANES, loadConfig, parseClientLanes } from "../../src/learn/core/config.ts";
import { run } from "../../src/learn/core/proc.ts";
import { clientLaneOf, laneMatches, remoteNames } from "../../src/learn/review/client-lanes.ts";
import { gitRepo, scratch } from "./helpers.ts";

describe("client lanes", () => {
  test("a lane matches whole words or a run of them, in any case", () => {
    expect(laneMatches("regulis", "Regulis")).toBe(true);
    expect(laneMatches("regulis", "regulis-api")).toBe(true);
    expect(laneMatches("regulis", "web_regulis.v2")).toBe(true);
    expect(laneMatches("regulis", "regulisation")).toBe(false);
    expect(laneMatches("good-word", "acme-good-word-site")).toBe(true);
    expect(laneMatches("good-word", "good-acme-word")).toBe(false);
    expect(laneMatches("", "anything")).toBe(false);
  });

  test("a lane matches across case and letter-digit boundaries, and a joined name still matches", () => {
    expect(laneMatches("abaco", "AbacoBackend")).toBe(true);
    expect(laneMatches("abaco", "ABACOBackend")).toBe(true);
    expect(laneMatches("regulis", "RegulisApi")).toBe(true);
    expect(laneMatches("casco", "cascoWeb")).toBe(true);
    expect(laneMatches("regulis", "regulis2")).toBe(true);
    expect(laneMatches("regulis", "Regulisation")).toBe(false);
    expect(laneMatches("goodword", "GoodWord")).toBe(true);
    expect(laneMatches("good-word", "GoodWord")).toBe(true);
    expect(laneMatches("goodword", "acme-goodword-site")).toBe(true);
    expect(laneMatches("goodword", "good-word")).toBe(true);
    expect(laneMatches("goodword", "acme-Good_Word-site")).toBe(true);
    expect(laneMatches("goodword", "good-word-labs")).toBe(true);
    expect(laneMatches("goodword", "good-acme-word")).toBe(false);
    expect(laneMatches("abaco", "abacobackend")).toBe(false);
    const repo = gitRepo(join(scratch(), "AbacoBackend"));
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, repo, null)).toBe("abaco");
  });

  test("a remote's names are its host, without user or port, and its path segments", () => {
    expect(remoteNames("git@github.com:Casco-Labs/app.git")).toEqual(["github.com", "Casco-Labs", "app"]);
    expect(remoteNames("https://github.com/abaco/site")).toEqual(["github.com", "abaco", "site"]);
    expect(remoteNames("ssh://git@host.test:22/team/repo.git/")).toEqual(["host.test", "team", "repo"]);
    expect(remoteNames("/srv/git/shop.git")).toEqual(["srv", "git", "shop"]);
    expect(remoteNames("https://regulis.test/x/y")).toEqual(["regulis.test", "x", "y"]);
    expect(remoteNames("https://ci:token@gitlab.abaco.mx:8443/dev/backend")).toEqual([
      "gitlab.abaco.mx",
      "dev",
      "backend",
    ]);
    const hosted = gitRepo(join(scratch(), "backend"));
    run(["git", "-C", hosted, "remote", "add", "origin", "git@gitlab.abaco.mx:dev/backend.git"]);
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, hosted, "backend")).toBe("abaco");
    run(["git", "-C", hosted, "remote", "set-url", "origin", "git@github.com:dev/backend.git"]);
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, hosted, "backend")).toBeNull();
  });

  test("a repository is a client lane by directory, project or remote name; git is read only when needed", () => {
    const base = scratch();
    const plain = gitRepo(join(base, "shop"));
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, plain, "shop")).toBeNull();
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, plain, "abaco-web")).toBe("abaco");
    run(["git", "-C", plain, "remote", "add", "upstream", "https://github.com/goodword/shop.git"]);
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, plain, "shop")).toBe("goodword");
    expect(clientLaneOf([], plain, "abaco")).toBeNull();
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, join(base, "casco"), null)).toBe("casco");
  });

  test("the default four always stand; the runtime file and the variable only add lanes", () => {
    expect(parseClientLanes(undefined)).toEqual([]);
    expect(parseClientLanes(" \n# nothing here\n")).toEqual([]);
    expect(parseClientLanes("Acme, beta:gamma\ndelta # client")).toEqual(["acme", "beta", "gamma", "delta"]);

    const configDir = scratch();
    const env = { CLAUDE_CONFIG_DIR: configDir };
    expect(loadConfig(env).clientLanes).toEqual([...DEFAULT_CLIENT_LANES]);
    const runtimeDir = loadConfig(env).runtimeDir;
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(clientLanesFile(runtimeDir), "acme\n");
    expect(loadConfig(env).clientLanes).toEqual(["regulis", "abaco", "goodword", "casco", "acme"]);
    expect(loadConfig({ ...env, AK_LEARN_CLIENT_LANES: "beta" }).clientLanes).toEqual([
      "regulis",
      "abaco",
      "goodword",
      "casco",
      "acme",
      "beta",
    ]);
    expect(loadConfig({ ...env, AK_LEARN_CLIENT_LANES: "" }).clientLanes).toEqual([
      "regulis",
      "abaco",
      "goodword",
      "casco",
      "acme",
    ]);
    writeFileSync(clientLanesFile(runtimeDir), "none\n");
    expect(loadConfig({ ...env, AK_LEARN_CLIENT_LANES: "none" }).clientLanes).toEqual(
      expect.arrayContaining(["regulis", "abaco", "goodword", "casco"]),
    );
  });
});
