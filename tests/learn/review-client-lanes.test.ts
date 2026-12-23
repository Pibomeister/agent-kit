import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientLanesFile, DEFAULT_CLIENT_LANES, loadConfig, parseClientLanes } from "../../src/learn/core/config.ts";
import { run } from "../../src/learn/core/proc.ts";
import { clientLaneOf, laneMatches, remoteNames } from "../../src/learn/review/client-lanes.ts";
import { gitRepo, scratch } from "./helpers.ts";

const SAMPLE_LANES = ["contoso", "acme", "northwind", "fabrikam"] as const;

describe("client lanes", () => {
  test("a lane matches whole words or a run of them, in any case", () => {
    expect(laneMatches("contoso", "Contoso")).toBe(true);
    expect(laneMatches("contoso", "contoso-api")).toBe(true);
    expect(laneMatches("contoso", "web_contoso.v2")).toBe(true);
    expect(laneMatches("contoso", "contosonation")).toBe(false);
    expect(laneMatches("north-wind", "beta-north-wind-site")).toBe(true);
    expect(laneMatches("north-wind", "north-beta-wind")).toBe(false);
    expect(laneMatches("", "anything")).toBe(false);
  });

  test("a lane matches across case and letter-digit boundaries, and a joined name still matches", () => {
    expect(laneMatches("acme", "AcmeBackend")).toBe(true);
    expect(laneMatches("acme", "ACMEBackend")).toBe(true);
    expect(laneMatches("contoso", "ContosoApi")).toBe(true);
    expect(laneMatches("fabrikam", "fabrikamWeb")).toBe(true);
    expect(laneMatches("contoso", "contoso2")).toBe(true);
    expect(laneMatches("contoso", "Contosonation")).toBe(false);
    expect(laneMatches("northwind", "NorthWind")).toBe(true);
    expect(laneMatches("north-wind", "NorthWind")).toBe(true);
    expect(laneMatches("northwind", "beta-northwind-site")).toBe(true);
    expect(laneMatches("northwind", "north-wind")).toBe(true);
    expect(laneMatches("northwind", "beta-North_Wind-site")).toBe(true);
    expect(laneMatches("northwind", "north-wind-labs")).toBe(true);
    expect(laneMatches("northwind", "north-beta-wind")).toBe(false);
    expect(laneMatches("acme", "acmebackend")).toBe(false);
    const repo = gitRepo(join(scratch(), "AcmeBackend"));
    expect(clientLaneOf(SAMPLE_LANES, repo, null)).toBe("acme");
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, repo, null)).toBeNull();
  });

  test("a remote's names are its host, without user or port, and its path segments", () => {
    expect(remoteNames("git@github.com:Fabrikam-Labs/app.git")).toEqual(["github.com", "Fabrikam-Labs", "app"]);
    expect(remoteNames("https://github.com/acme/site")).toEqual(["github.com", "acme", "site"]);
    expect(remoteNames("ssh://git@host.test:22/team/repo.git/")).toEqual(["host.test", "team", "repo"]);
    expect(remoteNames("/srv/git/shop.git")).toEqual(["srv", "git", "shop"]);
    expect(remoteNames("https://contoso.test/x/y")).toEqual(["contoso.test", "x", "y"]);
    expect(remoteNames("https://ci:token@git.acme.example:8443/dev/backend")).toEqual([
      "git.acme.example",
      "dev",
      "backend",
    ]);
    const hosted = gitRepo(join(scratch(), "backend"));
    run(["git", "-C", hosted, "remote", "add", "origin", "git@git.acme.example:dev/backend.git"]);
    expect(clientLaneOf(SAMPLE_LANES, hosted, "backend")).toBe("acme");
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, hosted, "backend")).toBeNull();
    run(["git", "-C", hosted, "remote", "set-url", "origin", "git@github.com:dev/backend.git"]);
    expect(clientLaneOf(SAMPLE_LANES, hosted, "backend")).toBeNull();
  });

  test("a repository is a client lane by directory, project or remote name; git is read only when needed", () => {
    const base = scratch();
    const plain = gitRepo(join(base, "shop"));
    expect(clientLaneOf(SAMPLE_LANES, plain, "shop")).toBeNull();
    expect(clientLaneOf(SAMPLE_LANES, plain, "acme-web")).toBe("acme");
    run(["git", "-C", plain, "remote", "add", "upstream", "https://github.com/northwind/shop.git"]);
    expect(clientLaneOf(SAMPLE_LANES, plain, "shop")).toBe("northwind");
    expect(clientLaneOf([], plain, "acme")).toBeNull();
    expect(clientLaneOf(DEFAULT_CLIENT_LANES, plain, "shop")).toBeNull();
    expect(clientLaneOf(SAMPLE_LANES, join(base, "fabrikam"), null)).toBe("fabrikam");
  });

  test("default lanes are empty; the runtime file and the variable configure lanes additively", () => {
    expect(DEFAULT_CLIENT_LANES).toEqual([]);
    expect(parseClientLanes(undefined)).toEqual([]);
    expect(parseClientLanes(" \n# nothing here\n")).toEqual([]);
    expect(parseClientLanes("Acme, beta:gamma\ndelta # client")).toEqual(["acme", "beta", "gamma", "delta"]);

    const configDir = scratch();
    const env = { CLAUDE_CONFIG_DIR: configDir };
    expect(loadConfig(env).clientLanes).toEqual([]);
    expect(loadConfig({ ...env, AK_LEARN_CLIENT_LANES: "contoso, northwind" }).clientLanes).toEqual([
      "contoso",
      "northwind",
    ]);

    const runtimeDir = loadConfig(env).runtimeDir;
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(clientLanesFile(runtimeDir), "acme\n");
    expect(loadConfig(env).clientLanes).toEqual(["acme"]);
    expect(loadConfig({ ...env, AK_LEARN_CLIENT_LANES: "beta" }).clientLanes).toEqual(["acme", "beta"]);
    expect(loadConfig({ ...env, AK_LEARN_CLIENT_LANES: "" }).clientLanes).toEqual(["acme"]);
    expect(loadConfig({ ...env, AK_LEARN_CLIENT_LANES: "none" }).clientLanes).toEqual(["acme", "none"]);
  });
});
