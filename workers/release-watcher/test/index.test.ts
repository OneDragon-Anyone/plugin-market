import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { upstreamFingerprint } from "../../../scripts/lib/upstream";

interface Calls {
  index: number;
  graphql: number;
  token: number;
  dispatch: number;
  runs: number;
  state: number;
  /** 锁分支上的上游指纹文件；null 表示还没写过 */
  stateBody: unknown;
  /** 运行状态查询返回的第一条运行，测试里按需改 */
  runStatus: string;
  auth: string;
  methods: string[];
  bodies: string[];
}

let appKeyPem = "";
let pkcs1KeyPem = "";

beforeAll(async () => {
  const { privateKey } = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const pkcs8 = (await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer;
  const bytes = new Uint8Array(pkcs8);
  appKeyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...bytes))}\n-----END PRIVATE KEY-----`;
  const pkcs1 = pkcs8ToPkcs1(bytes);
  pkcs1KeyPem = `-----BEGIN RSA PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs1))}\n-----END RSA PRIVATE KEY-----`;
});

/** 去掉 PKCS#8 外壳得到 PKCS#1，模拟 GitHub 下载的私钥格式 */
function pkcs8ToPkcs1(pkcs8: Uint8Array): Uint8Array {
  const outer = derSlice(pkcs8, 0);
  const version = derSlice(pkcs8, outer.body);
  const algorithm = derSlice(pkcs8, version.body + version.len);
  const octet = derSlice(pkcs8, algorithm.body + algorithm.len);
  return pkcs8.slice(octet.body, octet.body + octet.len);
}

function derSlice(bytes: Uint8Array, offset: number): { body: number; len: number } {
  let pos = offset + 1;
  let len = bytes[pos];
  pos += 1;
  if (len & 0x80) {
    const count = len & 0x7f;
    len = 0;
    for (let i = 0; i < count; i += 1) len = len * 256 + bytes[pos + i];
    pos += count;
  }
  return { body: pos, len };
}

interface ReleaseFixture {
  tag: string;
  assetId?: string;
  updatedAt?: string;
}

function repoFixture(repo: string, releases: ReleaseFixture[]) {
  return {
    databaseId: 1,
    nameWithOwner: repo,
    isPrivate: false,
    isArchived: false,
    isFork: false,
    stargazerCount: 0,
    owner: { login: repo.split("/")[0] },
    releases: {
      nodes: releases.map((release, index) => ({
        databaseId: index + 1,
        tagName: release.tag,
        isDraft: false,
        isPrerelease: false,
        immutable: false,
        createdAt: "2026-01-01T00:00:00Z",
        publishedAt: "2026-01-01T00:00:00Z",
        updatedAt: release.updatedAt ?? "2026-01-01T00:00:00Z",
        tagCommit: { oid: "abc123" },
        releaseAssets: {
          nodes: [{ id: release.assetId ?? "asset-1", name: "plugin.zip", size: 1024, digest: null, downloadCount: 0 }]
        }
      }))
    }
  };
}

/** 构建写进锁分支的指纹：夹具就是两端共用的节点形状，直接按同一口径算 */
async function fingerprintOf(repo: ReturnType<typeof repoFixture>): Promise<string> {
  return upstreamFingerprint(repo);
}

function makeEnv(key = appKeyPem) {
  const store = new Map<string, string>();
  const deleted: string[] = [];
  return {
    STATE: {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        deleted.push(key);
        store.delete(key);
      }
    },
    GH_TOKEN: "test-token",
    GITHUB_APP_ID: "123",
    GITHUB_APP_INSTALLATION_ID: "456",
    GITHUB_APP_PRIVATE_KEY: key,
    INDEX_URL: "https://index.test/plugins.json",
    DATA_REPO: "one/data",
    WORKFLOW: "build-market.yml",
    REF: "master",
    LOCK_REF: "lock",
    store,
    deleted
  };
}

function mockFetch(fixtures: Record<string, unknown>, status = { value: 204 }, redirectTo?: string): Calls {
  const calls: Calls = {
    index: 0,
    graphql: 0,
    token: 0,
    dispatch: 0,
    runs: 0,
    state: 0,
    stateBody: null,
    runStatus: "completed",
    auth: "",
    methods: [],
    bodies: []
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://index.test/plugins.json") {
      calls.index += 1;
      return Response.json(Object.keys(fixtures).map((repo) => ({ repo: `https://github.com/${repo}` })));
    }
    if (url.endsWith("/graphql")) {
      calls.graphql += 1;
      const body = JSON.parse(String(init?.body)) as { variables: Record<string, string> };
      const count = Object.keys(body.variables).length / 2;
      const data: Record<string, unknown> = {};
      for (let i = 0; i < count; i += 1) {
        const repo = `${body.variables[`o${i}`]}/${body.variables[`n${i}`]}`;
        data[`r${i}`] = fixtures[repo] ?? null;
      }
      return Response.json({ data });
    }
    if (url.endsWith("/access_tokens")) {
      calls.token += 1;
      return Response.json({ token: "app-token" }, { status: 201 });
    }
    if (url.endsWith("/dispatches")) {
      calls.dispatch += 1;
      calls.auth = (init?.headers as Record<string, string>).authorization;
      calls.methods.push(init?.method ?? "GET");
      calls.bodies.push(String(init?.body));
      if (init?.redirect !== "manual") throw new Error(`dispatches 必须自己跟跳转，实际 redirect=${init?.redirect}`);
      if (redirectTo && !url.startsWith("https://api.github.com/repositories/")) {
        return new Response(null, { status: 301, headers: { location: redirectTo } });
      }
      return new Response(null, { status: status.value });
    }
    if (url.includes("/actions/workflows/") && url.includes("/runs")) {
      calls.runs += 1;
      if (init?.redirect !== "manual") throw new Error(`查询构建状态必须自己跟跳转，实际 redirect=${init?.redirect}`);
      return Response.json({
        workflow_runs: [{ status: calls.runStatus }]
      });
    }
    if (url.includes("/contents/sources.upstream.json")) {
      calls.state += 1;
      if (calls.stateBody === null) return new Response("not found", { status: 404 });
      return Response.json(calls.stateBody);
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  return calls;
}

async function run(env: ReturnType<typeof makeEnv>): Promise<void> {
  await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
}

function seenKeys(env: ReturnType<typeof makeEnv>): string[] {
  const raw = env.store.get("fingerprints-v1");
  return raw ? Object.keys(JSON.parse(raw)) : [];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("release watcher", () => {
  it("首次运行只建立基线，不触发", async () => {
    const calls = mockFetch({ "a/b": repoFixture("a/b", [{ tag: "v1" }]) });
    const env = makeEnv();
    await run(env);

    expect(calls.dispatch).toBe(0);
    expect(seenKeys(env)).toEqual(["a/b"]);
  });

  it("出现新 release 后稳定一轮再触发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    // 第一轮只记下待确认指纹，给发布后的二次编辑留出一轮
    await run(env);
    expect(calls.dispatch).toBe(0);

    await run(env);
    expect(calls.dispatch).toBe(1);
  });

  it("已有构建在排队或运行时不派发，结束后再补", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);
    expect(calls.dispatch).toBe(0);

    // 指纹已经稳定，但工作流正在跑：这一轮不派发，待确认指纹留着
    calls.runStatus = "in_progress";
    await run(env);
    expect(calls.dispatch).toBe(0);
    expect(env.store.has("pending-fingerprints-v1")).toBe(true);

    // 排队中的运行同样会抓到这批 release
    calls.runStatus = "queued";
    await run(env);
    expect(calls.dispatch).toBe(0);

    calls.runStatus = "completed";
    await run(env);
    expect(calls.dispatch).toBe(1);
    expect(env.store.has("pending-fingerprints-v1")).toBe(false);
  });

  it("构建跑完时已经覆盖这次变化，就不再派发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);
    expect(env.store.has("pending-fingerprints-v1")).toBe(true);

    // 锁分支上没有指纹文件：构建还没写过，照常派发
    await run(env);
    expect(calls.dispatch).toBe(1);
    expect(env.store.has("pending-fingerprints-v1")).toBe(false);
  });

  it("锁分支指纹版本不符时照常派发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    const changed = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    fixtures["a/b"] = changed;
    await run(env);

    calls.stateBody = {
      version: 99,
      fingerprints: { "a/b": await fingerprintOf(changed) }
    };
    await run(env);
    expect(calls.dispatch).toBe(1);
  });

  it("构建写下的指纹已覆盖这次变化时不再派发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    const changed = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    fixtures["a/b"] = changed;
    await run(env);
    expect(env.store.has("pending-fingerprints-v1")).toBe(true);

    // 那次构建在变化之后才取数，锁分支上写的已经是当前指纹
    calls.stateBody = {
      version: 1,
      fingerprints: { "a/b": await fingerprintOf(changed) }
    };
    await run(env);
    expect(calls.dispatch).toBe(0);
    expect(env.store.has("pending-fingerprints-v1")).toBe(false);
  });

  it("锁分支指纹与当前上游不一致时照常派发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);

    // 写指纹的那次构建读到的还是旧状态
    calls.stateBody = {
      version: 1,
      fingerprints: { "a/b": await fingerprintOf(repoFixture("a/b", [{ tag: "v1" }])) }
    };
    await run(env);
    expect(calls.dispatch).toBe(1);
  });

  it("锁分支只覆盖部分变化时照常派发", async () => {
    const fixtures: Record<string, unknown> = {
      "a/b": repoFixture("a/b", [{ tag: "v1" }]),
      "c/d": repoFixture("c/d", [{ tag: "v1" }])
    };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    const changedB = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    const changedD = repoFixture("c/d", [{ tag: "v2" }, { tag: "v1" }]);
    fixtures["a/b"] = changedB;
    fixtures["c/d"] = changedD;
    await run(env);

    // 只写下了其中一个仓库的指纹，不能当成整批变化都已取到
    calls.stateBody = {
      version: 1,
      fingerprints: { "a/b": await fingerprintOf(changedB) }
    };
    await run(env);
    expect(calls.dispatch).toBe(1);
  });

  it("发布后的二次编辑合并成一次构建", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    // 作者发布 v2
    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);
    expect(calls.dispatch).toBe(0);

    // 几十秒后又编辑了 release 说明，指纹再变
    fixtures["a/b"] = repoFixture("a/b", [
      { tag: "v2", updatedAt: "2026-01-02T00:00:00Z" },
      { tag: "v1" }
    ]);
    await run(env);
    expect(calls.dispatch).toBe(0);

    // 指纹稳定下来，只为最终状态构建一次
    await run(env);
    expect(calls.dispatch).toBe(1);

    await run(env);
    expect(calls.dispatch).toBe(1);
  });

  it("待确认期间变化自己消失就不派发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);
    expect(env.store.has("pending-fingerprints-v1")).toBe(true);

    // 又改回去，等于什么都没发生
    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v1" }]);
    await run(env);
    expect(calls.dispatch).toBe(0);
    expect(env.store.has("pending-fingerprints-v1")).toBe(false);
  });

  it("用 App 安装令牌派发，不落到 PAT 身份", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);
    // 待确认那一轮不派发，也不换令牌
    expect(calls.token).toBe(0);
    await run(env);
    expect(calls.dispatch).toBe(1);
    expect(calls.token).toBe(1);
    expect(calls.auth).toBe("bearer app-token");
  });

  it("GitHub 下载的 PKCS#1 私钥也能直接用", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv(pkcs1KeyPem);
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);
    await run(env);
    expect(calls.dispatch).toBe(1);
    expect(calls.auth).toBe("bearer app-token");
  });

  it("上游数据没变时连续运行不触发", async () => {
    const calls = mockFetch({ "a/b": repoFixture("a/b", [{ tag: "v1" }]) });
    const env = makeEnv();
    await run(env);
    await run(env);

    expect(calls.dispatch).toBe(0);
  });

  it("没有待确认变化时不删 KV", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    mockFetch(fixtures);
    const env = makeEnv();
    await run(env);
    await run(env);

    expect(env.deleted).toEqual([]);
  });

  it("同 tag 换了附件也触发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1", assetId: "old" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v1", assetId: "new" }]);
    await run(env);
    await run(env);
    expect(calls.dispatch).toBe(1);
  });

  it("release 说明或标记被编辑也触发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v1", updatedAt: "2026-01-02T00:00:00Z" }]);
    await run(env);
    await run(env);
    expect(calls.dispatch).toBe(1);
  });

  it("删掉 release 也触发", async () => {
    const fixtures: Record<string, unknown> = {
      "a/b": repoFixture("a/b", [{ tag: "v2", assetId: "b" }, { tag: "v1", assetId: "a" }])
    };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v1", assetId: "a" }]);
    await run(env);
    await run(env);
    expect(calls.dispatch).toBe(1);
  });

  it("只改 star 或下载数不触发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    const fixture = fixtures["a/b"] as ReturnType<typeof repoFixture>;
    fixture.stargazerCount = 999;
    fixture.releases.nodes[0].releaseAssets.nodes[0].downloadCount = 999;
    await run(env);
    expect(calls.dispatch).toBe(0);
  });

  it("新收录的仓库只登记指纹，不重复触发", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures);
    const env = makeEnv();
    await run(env);

    fixtures["c/d"] = repoFixture("c/d", [{ tag: "v9" }]);
    await run(env);
    expect(calls.dispatch).toBe(0);
    expect(seenKeys(env).sort()).toEqual(["a/b", "c/d"]);
  });

  it("触发失败时不记账，下一轮还能重试", async () => {
    const status = { value: 204 };
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures, status);
    const env = makeEnv();
    await run(env);
    const before = env.store.get("fingerprints-v1");

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    // 先进入待确认，再让派发失败
    await run(env);
    status.value = 500;
    await expect(run(env)).rejects.toThrow("触发构建失败");
    expect(env.store.get("fingerprints-v1")).toBe(before);
    // 待确认指纹还在，下一分钟同一份指纹会重试
    expect(env.store.has("pending-fingerprints-v1")).toBe(true);

    status.value = 204;
    await run(env);
    expect(calls.dispatch).toBe(2);
  });

  it("数据仓改名后按 301 指到的新地址重发 POST", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures, { value: 204 }, "https://api.github.com/repositories/42/actions/workflows/build-market.yml/dispatches");
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);
    await run(env);
    expect(calls.dispatch).toBe(2);
    expect(calls.auth).toBe("bearer app-token");
    expect(calls.methods).toEqual(["POST", "POST"]);
    expect(calls.bodies).toEqual([JSON.stringify({ ref: "master" }), JSON.stringify({ ref: "master" })]);
  });

  it("跳转到 API 以外的主机时拒绝，不把令牌带出去", async () => {
    const fixtures: Record<string, unknown> = { "a/b": repoFixture("a/b", [{ tag: "v1" }]) };
    const calls = mockFetch(fixtures, { value: 204 }, "https://evil.test/steal");
    const env = makeEnv();
    await run(env);

    fixtures["a/b"] = repoFixture("a/b", [{ tag: "v2" }, { tag: "v1" }]);
    await run(env);
    await expect(run(env)).rejects.toThrow("非预期主机");
    expect(calls.dispatch).toBe(1);
  });
});
