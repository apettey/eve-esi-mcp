import { test } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sso } from "../auth/sso.js";
import { reloadSsoConfig } from "../config.js";
import { callTool, character, connect, testCtx, withSde } from "./harness.js";

const ALICE = character(90000001, "Alice Alt");
const BOB = character(90000002, "Bob Main", ["esi-skills.read_skills.v1"]);

withSde("characters_list resolves corporation and alliance names", async () => {
  const ctx = testCtx({
    characters: [ALICE, BOB],
    esi: {
      "POST /characters/affiliation": [
        { character_id: ALICE.id, corporation_id: 98000001, alliance_id: 99000001 },
        { character_id: BOB.id, corporation_id: 98000002 },
      ],
      "POST /universe/names": [
        { id: 98000001, name: "Alpha Corp", category: "corporation" },
        { id: 99000001, name: "Alpha Alliance", category: "alliance" },
        { id: 98000002, name: "Bravo Corp", category: "corporation" },
      ],
    },
  });
  const r = await callTool(ctx, "characters_list");
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.active_character, "Alice Alt");
  const alice = r.json.characters.find((c: any) => c.name === "Alice Alt");
  assert.equal(alice.corporation, "Alpha Corp");
  assert.equal(alice.alliance, "Alpha Alliance");
  assert.ok(alice.scopes.includes("skills.read_skills"), "scopes are shortened");
  assert.equal(r.json.characters.find((c: any) => c.name === "Bob Main").alliance, undefined);
});

withSde("characters_list with nobody logged in says how to log in", async () => {
  const r = await callTool(testCtx(), "characters_list");
  assert.equal(r.json.characters, undefined, "empty arrays are dropped by reply()");
  assert.match(r.json.hint, /character_login/);
});

test("character_select accepts a unique part of the name and errors on unknown names", async () => {
  const ctx = testCtx({ characters: [ALICE, BOB] });
  const r = await callTool(ctx, "character_select", { character: "bob" });
  assert.equal(r.json.active_character, "Bob Main");
  assert.equal(ctx.store.activeId, BOB.id);
  const bad = await callTool(ctx, "character_select", { character: "Carol" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /not logged in.*Alice Alt, Bob Main/);
});

test("character_logout revokes the token and moves the active character on", async () => {
  const revoked: number[] = [];
  const ctx = testCtx({
    characters: [ALICE, BOB],
    overrides: { sso: { configured: true, revoke: async (c: { id: number }) => { revoked.push(c.id); } } },
  });
  const r = await callTool(ctx, "character_logout", { character: "Alice Alt" });
  assert.deepEqual(r.json, { removed: "Alice Alt", active_character: "Bob Main" });
  assert.deepEqual(revoked, [ALICE.id]);
});

withSde("a missing scope names the preset that grants it", async () => {
  // Bob only granted skills; the wallet scope is in the standard preset.
  const ctx = testCtx({ characters: [BOB] });
  const r = await callTool(ctx, "wallet", { character: "Bob Main" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Bob Main has not granted the scope "esi-wallet\.read_character_wallet\.v1".*"standard" scope preset/);
});

const CAROL = character(90000003, "Carol Hauler");

test("character_groups creates, edits, lists and deletes groups", async () => {
  const ctx = testCtx({ characters: [ALICE, BOB, CAROL] });
  const conn = await connect(ctx);
  try {
    const created = await conn.call("character_groups", { action: "create", group: "Home POS", characters: ["alice", "Bob Main"], note: "access list" });
    assert.equal(created.isError, false, created.text);
    assert.deepEqual(created.json.created.members, ["Alice Alt", "Bob Main"]);

    const dup = await conn.call("character_groups", { action: "create", group: "home pos" });
    assert.equal(dup.isError, true);
    assert.match(dup.text, /already exists/);

    const added = await conn.call("character_groups", { action: "add", group: "home pos", characters: ["Carol", "Alice Alt"] });
    assert.deepEqual(added.json.added, ["Carol Hauler"]);
    assert.deepEqual(added.json.skipped, ["Alice Alt (already in it)"]);

    const removed = await conn.call("character_groups", { action: "remove", group: "Home POS", characters: ["bob", "Nobody"] });
    assert.deepEqual(removed.json.removed, ["Bob Main"]);
    assert.deepEqual(removed.json.skipped, ["Nobody (not in the group)"]);
    assert.deepEqual(removed.json.now.members, ["Alice Alt", "Carol Hauler"]);

    const renamed = await conn.call("character_groups", { action: "rename", group: "Home POS", new_name: "Haulers" });
    assert.deepEqual(renamed.json, { renamed: "Home POS", to: "Haulers" });

    const list = await conn.call("character_groups");
    assert.equal(list.json.groups[0].group, "Haulers");
    assert.equal(list.json.groups[0].note, "access list");
    assert.deepEqual(list.json.not_in_any_group, ["Bob Main"]);

    const deleted = await conn.call("character_groups", { action: "delete", group: "group:Haulers" });
    assert.deepEqual(deleted.json, { deleted: "Haulers", had_members: ["Alice Alt", "Carol Hauler"] });
    const none = await conn.call("character_groups", { action: "list", group: "Haulers" });
    assert.equal(none.isError, true);
    assert.match(none.text, /No character group "Haulers".*create/);
  } finally {
    await conn.close();
  }
});

test("character_groups create with an unknown character creates nothing", async () => {
  const ctx = testCtx({ characters: [ALICE] });
  const r = await callTool(ctx, "character_groups", { action: "create", group: "Alts", characters: ["Zed"] });
  assert.equal(r.isError, true);
  assert.match(r.text, /"Zed" is not logged in.*Alice Alt/);
  assert.equal(ctx.groups.list().length, 0);
});

test("a group keeps members who log out, and character lists expand groups to logged-in members", async () => {
  const ctx = testCtx({ characters: [ALICE, BOB, CAROL], overrides: { sso: { configured: true, revoke: async () => {} } } });
  await callTool(ctx, "character_groups", { action: "create", group: "Miners", characters: ["Alice Alt", "Carol Hauler"] });
  await callTool(ctx, "character_logout", { character: "Carol Hauler" });

  const list = await callTool(ctx, "character_groups", { group: "miners" });
  assert.deepEqual(list.json.members, ["Alice Alt", "Carol Hauler (not logged in here)"]);

  const picked = await ctx.characters(["Miners", "Bob Main"]);
  assert.deepEqual(picked.characters.map((c) => c.name), ["Alice Alt", "Bob Main"]);
  assert.deepEqual(picked.skipped, ["Carol Hauler (in group Miners, not logged in)"]);
  await assert.rejects(ctx.characters(["group:Nope"]), /No character group "Nope".*Miners/);

  // A logged-out member can still be removed by name.
  const removed = await callTool(ctx, "character_groups", { action: "remove", group: "Miners", characters: ["Carol Hauler"] });
  assert.deepEqual(removed.json.removed, ["Carol Hauler"]);
});

test("an exact character name wins over a group of the same name", async () => {
  const ctx = testCtx({ characters: [ALICE, BOB] });
  ctx.groups.create("Bob Main");
  ctx.groups.update("Bob Main", (g) => { g.members = [{ id: ALICE.id, name: ALICE.name }]; });
  assert.deepEqual((await ctx.characters(["Bob Main"])).characters.map((c) => c.name), ["Bob Main"]);
  assert.deepEqual((await ctx.characters(["group:Bob Main"])).characters.map((c) => c.name), ["Alice Alt"]);
});

withSde("characters_list shows each character's groups", async () => {
  const ctx = testCtx({ characters: [ALICE, BOB], esi: { "POST /characters/affiliation": [], "POST /universe/names": [] } });
  await callTool(ctx, "character_groups", { action: "create", group: "Scouts", characters: ["Alice Alt"] });
  const r = await callTool(ctx, "characters_list");
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.json.characters.find((c: any) => c.name === "Alice Alt").groups, ["Scouts"]);
  assert.equal(r.json.characters.find((c: any) => c.name === "Bob Main").groups, undefined);
});

const SSO_ENV = ["EVE_CLIENT_ID", "EVE_CLIENT_SECRET", "EVE_CALLBACK_URL"];

/** Runs a test with the EVE_* SSO variables set as given (unset otherwise), restoring them afterwards. */
async function withSsoEnv(vars: Record<string, string>, fn: () => Promise<void> | void) {
  const saved = Object.fromEntries(SSO_ENV.map((k) => [k, process.env[k]]));
  for (const k of SSO_ENV) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const k of SSO_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("character_login completes a pending login via callback_url and hot-reloads sso.json", () => withSsoEnv({}, async () => {
  const ctx = testCtx();
  ctx.cfg.callbackUrl = "http://127.0.0.1:0/callback";
  const sso = new Sso(ctx.cfg, ctx.store);
  (ctx as any).sso = sso;

  assert.equal(sso.configured, false);
  writeFileSync(
    join(ctx.cfg.home, "sso.json"),
    JSON.stringify({ clientId: "test-client-id", callbackUrl: "http://127.0.0.1:0/callback" }),
  );
  assert.equal(sso.configured, true);
  assert.equal(ctx.cfg.clientId, "test-client-id");

  (sso as any).meta = async () => ({
    authorization_endpoint: "https://login.eveonline.com/v2/oauth/authorize",
    token_endpoint: "https://login.eveonline.com/v2/oauth/token",
    jwks_uri: "https://login.eveonline.com/oauth/jwks",
    revocation_endpoint: "https://login.eveonline.com/v2/oauth/revoke",
  });
  let verifier = "";
  (sso as any).tokenRequest = async (params: Record<string, string>) => {
    assert.equal(params.grant_type, "authorization_code");
    assert.equal(params.code, "remote-auth-code");
    verifier = params.code_verifier;
    return { access_token: "fake-jwt", expires_in: 1200, refresh_token: "refresh-xyz" };
  };
  (sso as any).characterFromTokens = async () => ALICE;

  const pending = await callTool(ctx, "character_login", { wait_seconds: 0 });
  assert.equal(pending.isError, false, pending.text);
  assert.equal(pending.json.status, "pending");
  const state = new URL(pending.json.login_url).searchParams.get("state");
  assert.ok(state);

  const done = await callTool(ctx, "character_login", {
    callback_url: `http://127.0.0.1:8642/callback?code=remote-auth-code&state=${encodeURIComponent(state)}`,
  });
  assert.equal(done.isError, false, done.text);
  assert.equal(done.json.status, "authorized");
  assert.equal(done.json.character, "Alice Alt");
  assert.ok(verifier.length >= 32);
  assert.equal(ctx.store.get(ALICE.id)?.name, "Alice Alt");
}));

test("sso.json: environment variables win over the file", () =>
  withSsoEnv({ EVE_CLIENT_ID: "env-id", EVE_CALLBACK_URL: "http://localhost:9999/cb" }, () => {
    const ctx = testCtx();
    ctx.cfg.clientId = "env-id";
    ctx.cfg.callbackUrl = "http://localhost:9999/cb";
    writeFileSync(
      join(ctx.cfg.home, "sso.json"),
      JSON.stringify({ clientId: "file-id", clientSecret: "file-secret", callbackUrl: "http://localhost:1/x" }),
    );
    reloadSsoConfig(ctx.cfg);
    assert.equal(ctx.cfg.clientId, "env-id");
    assert.equal(ctx.cfg.callbackUrl, "http://localhost:9999/cb");
    assert.equal(ctx.cfg.clientSecret, "file-secret", "a value the environment doesn't set still comes from the file");
  }));

test("sso.json: edits after the first load are picked up without a restart", () =>
  withSsoEnv({}, () => {
    const ctx = testCtx();
    const sso = new Sso(ctx.cfg, ctx.store);
    const file = join(ctx.cfg.home, "sso.json");
    writeFileSync(file, JSON.stringify({ clientId: "typo-id" }));
    assert.equal(sso.configured, true);
    writeFileSync(file, JSON.stringify({ clientId: "fixed-id", clientSecret: "added-secret" }));
    assert.equal(sso.configured, true);
    assert.equal(ctx.cfg.clientId, "fixed-id");
    assert.equal(ctx.cfg.clientSecret, "added-secret");
  }));

test("sso.json: a file with a wrongly typed field is ignored as a whole", () =>
  withSsoEnv({}, () => {
    const ctx = testCtx();
    const sso = new Sso(ctx.cfg, ctx.store);
    writeFileSync(join(ctx.cfg.home, "sso.json"), JSON.stringify({ clientId: "abc", clientSecret: 123 }));
    assert.equal(sso.configured, false);
    assert.equal(ctx.cfg.clientId, undefined);
    assert.equal(ctx.cfg.clientSecret, undefined);
  }));

/** An Sso with SSO metadata and the token exchange faked; `codes` lists the codes CCP would accept. */
function fakeSso(codes: string[]) {
  const ctx = testCtx();
  ctx.cfg.clientId = "test-client-id";
  ctx.cfg.callbackUrl = "http://127.0.0.1:0/callback";
  const sso = new Sso(ctx.cfg, ctx.store);
  (ctx as any).sso = sso;
  (sso as any).meta = async () => ({
    authorization_endpoint: "https://login.eveonline.com/v2/oauth/authorize",
    token_endpoint: "https://login.eveonline.com/v2/oauth/token",
    jwks_uri: "https://login.eveonline.com/oauth/jwks",
    revocation_endpoint: "https://login.eveonline.com/v2/oauth/revoke",
  });
  const exchanged: string[] = [];
  (sso as any).tokenRequest = async (params: Record<string, string>) => {
    exchanged.push(params.code);
    if (!codes.includes(params.code)) throw new Error("invalid_grant");
    return { access_token: "fake-jwt", expires_in: 1200, refresh_token: "refresh-xyz" };
  };
  (sso as any).characterFromTokens = async () => ALICE;
  const listenerUrl = (query: string) =>
    `http://127.0.0.1:${((sso as any).server.address() as { port: number }).port}/callback?${query}`;
  return { ctx, sso, exchanged, listenerUrl };
}

test("the localhost callback rejects a request without the login's state and keeps the login pending", async () => {
  const { ctx, exchanged, listenerUrl } = fakeSso(["good-code"]);
  const pending = await callTool(ctx, "character_login", { wait_seconds: 0 });
  assert.equal(pending.json.status, "pending", pending.text);
  const state = new URL(pending.json.login_url).searchParams.get("state")!;

  const forged = await fetch(listenerUrl("code=attacker-code"));
  assert.equal(forged.status, 400);
  const wrongState = await fetch(listenerUrl("code=attacker-code&state=not-the-state"));
  assert.equal(wrongState.status, 400);
  assert.deepEqual(exchanged, [], "no code was sent to CCP");

  const real = await fetch(listenerUrl(`code=good-code&state=${encodeURIComponent(state)}`));
  assert.equal(real.status, 200);
  assert.equal(ctx.store.get(ALICE.id)?.name, "Alice Alt");
});

test("character_login callback_url: a wrong pasted code does not cancel the pending login", async () => {
  const { ctx, sso, exchanged } = fakeSso(["good-code"]);
  const pending = await callTool(ctx, "character_login", { wait_seconds: 0 });
  assert.equal(pending.json.status, "pending", pending.text);
  const state = encodeURIComponent(new URL(pending.json.login_url).searchParams.get("state")!);

  const bad = await callTool(ctx, "character_login", { callback_url: `http://localhost:8642/callback?code=bad-code&state=${state}` });
  assert.equal(bad.isError, true);
  assert.equal((sso as any).pending.size, 1, "login still pending after a failed exchange");

  const done = await callTool(ctx, "character_login", { callback_url: `http://localhost:8642/callback?code=good-code&state=${state}` });
  assert.equal(done.isError, false, done.text);
  assert.equal(done.json.status, "authorized");
  assert.deepEqual(exchanged, ["bad-code", "good-code"]);
  assert.equal((sso as any).pending.size, 0);
});

test("character_login callback_url: a code without the login's state is refused and asks for the full URL", async () => {
  const { ctx, sso, exchanged } = fakeSso(["good-code"]);
  const pending = await callTool(ctx, "character_login", { wait_seconds: 0 });
  assert.equal(pending.json.status, "pending", pending.text);

  for (const callback_url of ["good-code", "http://localhost:8642/callback?code=good-code", "code=good-code&state=wrong"]) {
    const r = await callTool(ctx, "character_login", { callback_url });
    assert.equal(r.isError, true, callback_url);
    assert.match(r.text, /full redirect URL|Unknown or expired/, callback_url);
  }
  const bare = await callTool(ctx, "character_login", { callback_url: "good-code" });
  assert.match(bare.text, /full redirect URL/);
  assert.deepEqual(exchanged, [], "no code was sent to CCP");
  assert.equal((sso as any).pending.size, 1);
  (sso as any).server?.close(); // the login is still pending, so the listener is still open
});

test("sso.json: values removed from the file, or the whole file, stop applying without a restart", () =>
  withSsoEnv({}, () => {
    const ctx = testCtx();
    const defaultCallback = ctx.cfg.callbackUrl;
    const sso = new Sso(ctx.cfg, ctx.store);
    const file = join(ctx.cfg.home, "sso.json");
    writeFileSync(file, JSON.stringify({ clientId: "file-id", clientSecret: "old-secret", callbackUrl: "http://localhost:9001/cb" }));
    assert.equal(sso.configured, true);
    assert.equal(ctx.cfg.clientSecret, "old-secret");

    writeFileSync(file, JSON.stringify({ clientId: "file-id" }));
    assert.equal(sso.configured, true);
    assert.equal(ctx.cfg.clientSecret, undefined, "removed secret no longer used");
    assert.equal(ctx.cfg.callbackUrl, defaultCallback, "removed callbackUrl falls back to the default");

    unlinkSync(file);
    assert.equal(sso.configured, false, "deleted file no longer configures login");
    assert.equal(ctx.cfg.clientId, undefined);
  }));

test("sso.json: a byte-order mark (PowerShell 5.1 Set-Content -Encoding utf8) is accepted", () =>
  withSsoEnv({}, () => {
    const ctx = testCtx();
    const sso = new Sso(ctx.cfg, ctx.store);
    writeFileSync(join(ctx.cfg.home, "sso.json"), "\uFEFF" + JSON.stringify({ clientId: "bom-id" }));
    assert.equal(sso.configured, true);
    assert.equal(ctx.cfg.clientId, "bom-id");
  }));

test("the localhost callback ends the login when the user declines on EVE's page", async () => {
  const { ctx, sso, exchanged, listenerUrl } = fakeSso(["good-code"]);
  const pending = await callTool(ctx, "character_login", { wait_seconds: 0 });
  const state = encodeURIComponent(new URL(pending.json.login_url).searchParams.get("state")!);
  const p = [...(sso as any).pending.values()][0];

  const res = await fetch(listenerUrl(`error=access_denied&state=${state}`));
  assert.equal(res.status, 400);
  assert.match(await res.text(), /declined/i);
  await assert.rejects(p.promise, /declined/i);
  assert.equal((sso as any).pending.size, 0);
  assert.deepEqual(exchanged, []);
});

test("the localhost callback's error page doesn't ask to paste a URL", async () => {
  const { ctx, sso, listenerUrl } = fakeSso(["good-code"]);
  await callTool(ctx, "character_login", { wait_seconds: 0 });
  const res = await fetch(listenerUrl("code=x"));
  assert.equal(res.status, 400);
  assert.doesNotMatch(await res.text(), /paste/i);
  (sso as any).server?.close();
});

test("character_login callback_url: an empty value is an error, not a new login", async () => {
  const { ctx, sso } = fakeSso(["good-code"]);
  const r = await callTool(ctx, "character_login", { callback_url: "" });
  assert.equal(r.isError, true);
  assert.match(r.text, /full redirect URL/);
  assert.equal((sso as any).pending.size, 0, "no login started");
});

test("character_login callback_url: a URL pasted in quotes or angle brackets still works", async () => {
  const { ctx, sso } = fakeSso(["good-code"]);
  for (const wrap of [(u: string) => `"${u}"`, (u: string) => `<${u}>`]) {
    const pending = await callTool(ctx, "character_login", { wait_seconds: 0 });
    const state = encodeURIComponent(new URL(pending.json.login_url).searchParams.get("state")!);
    const done = await callTool(ctx, "character_login", {
      callback_url: wrap(`http://localhost:8642/callback?code=good-code&state=${state}`),
    });
    assert.equal(done.isError, false, done.text);
    assert.equal(done.json.status, "authorized");
  }
  assert.equal((sso as any).pending.size, 0);
});

test("a login that times out during the code exchange still completes", async () => {
  const { ctx, sso } = fakeSso(["good-code"]);
  (sso as any).loginTtlMs = 20;
  const realExchange = (sso as any).tokenRequest;
  (sso as any).tokenRequest = async (params: Record<string, string>) => {
    await new Promise((r) => setTimeout(r, 80));
    return realExchange(params);
  };
  const pending = await callTool(ctx, "character_login", { wait_seconds: 0 });
  const state = encodeURIComponent(new URL(pending.json.login_url).searchParams.get("state")!);
  const p = [...(sso as any).pending.values()][0];
  const done = await callTool(ctx, "character_login", { callback_url: `http://localhost:8642/callback?code=good-code&state=${state}` });
  assert.equal(done.isError, false, done.text);
  assert.equal((await p.promise).name, "Alice Alt", "the waiting call sees the character, not 'Login timed out'");
});

test("character_login refuses to start a login on a new callbackUrl while one is pending on the old one", async () => {
  const { ctx, sso } = fakeSso(["good-code"]);
  await callTool(ctx, "character_login", { wait_seconds: 0 });
  ctx.cfg.callbackUrl = "http://127.0.0.1:0/other";
  const r = await callTool(ctx, "character_login", { wait_seconds: 0 });
  assert.equal(r.isError, true);
  assert.match(r.text, /callback URL changed/i);
  (sso as any).server?.close();
});
