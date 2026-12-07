import assert from "node:assert/strict";
import { test } from "node:test";
import { addEdit, ConnectorError, flatten, pinEdits, removeEdit, setupEdit, summarise, template, type View } from "../src/connectors.ts";

const view = (): View => ({
  revision: 4,
  host_id: "host-1",
  config: {
    connections: { perimeter: { preset: "perimeter" }, network: { preset: "tcp" } },
    data: { onboarding: { completed: true } },
    default_access: { network: { level: "off" } },
    identities: { "device-1": {} },
  },
  presets: {
    perimeter: {},
    tcp: { title: "TCP", group: "generic" },
    notion: {
      title: "Notion",
      group: "api",
      connection: { http: { slots: [{ origin: "https://api.notion.com", value: "token" }] } },
      defaults: { contents: "team", sends: "anyone", strangers: true },
      fields: [{ key: "token", label: "Token", credential: true, secret: true }],
    },
    github: {
      title: "GitHub",
      group: "api",
      defaults: { contents: "team" },
      fields: [
        { key: "GITHUB_TOKEN", credential: true, secret: true, oauth: { client_id: "abc", device_auth_url: "https://github.com/login/device/code" } },
        { key: "private", list: true, path: ["policy_options", "private"] },
      ],
    },
    gmail: {
      title: "Gmail",
      group: "api",
      defaults: {},
      fields: [
        { key: "client_id", paths: [] },
        { key: "token", credential: true, secret: true, oauth: { client_id: "{client_id}", resource: "{monitor_host_id}", default_client: { loopback: true } } },
      ],
    },
  },
  fields: { notion: [{ name: "token", kind: "static" }] },
});

test("flatten gives leaf changes and keeps credential grants whole", () => {
  assert.deepEqual(flatten({ a: { b: 1, c: { d: [1, 2] } }, e: null, f: { oauth: { x: 1 } } }), [
    { path: ["a", "b"], value: 1 },
    { path: ["a", "c", "d"], value: [1, 2] },
    { path: ["e"], delete: true },
    { path: ["f"], value: { oauth: { x: 1 } } },
  ]);
});

test("template fills what it knows and leaves the rest", () => {
  assert.deepEqual(template({ a: "{x}/{y}", b: [1, "{x}"] }, { x: "one" }), { a: "one/{y}", b: [1, "one"] });
});

test("a key connector stores its credential and lets the Djinni use it", () => {
  const edit = addEdit(view(), "notion", { token: "secret" });
  assert.equal(edit.name, "notion");
  assert.equal(edit.signIn, null);
  assert.deepEqual(edit.credentials, { notion: { token: "secret" } });
  assert.deepEqual(edit.changes.at(-1), { path: ["default_access", "notion"], value: { level: "allow" } });
  assert.ok(edit.changes.some((c) => c.path.join(".") === "connections.notion.preset" && c.value === "notion"));
  assert.throws(() => addEdit(view(), "notion", {}), ConnectorError);
});

test("a sign-in connector asks the Perimeter for a grant", () => {
  const edit = addEdit(view(), "github", {});
  assert.equal(edit.signIn, "GITHUB_TOKEN");
  assert.deepEqual(edit.credentials.github, { GITHUB_TOKEN: { oauth: { client_id: "abc", device_auth_url: "https://github.com/login/device/code" } } });
  assert.ok(edit.changes.some((c) => c.path.join(".") === "connections.github.policy_options.private"));
  const gmail = addEdit(view(), "gmail", {});
  assert.deepEqual(gmail.credentials.gmail, { token: { oauth: { client_id: "", resource: "host-1", default_client: { loopback: true } } } });
});

test("names do not collide, and unknown or internal presets are refused", () => {
  const v = view();
  v.config.connections!.notion = { preset: "notion" };
  assert.equal(addEdit(v, "notion", { token: "x" }).name, "notion-2");
  assert.throws(() => addEdit(v, "nope", {}), ConnectorError);
  assert.throws(() => addEdit(v, "tcp", {}), ConnectorError);
  assert.throws(() => addEdit(v, "__proto__", {}), ConnectorError);
});

test("the summary hides the Perimeter's own connections and reports state", () => {
  const v = view();
  v.config.connections!.notion = { preset: "notion" };
  v.config.connections!.github = { preset: "github" };
  v.fields!.github = [{ name: "GITHUB_TOKEN", kind: "oauth-required" }];
  v.config.default_access!.notion = { level: "allow" };
  const s = summarise(v);
  assert.deepEqual(s.catalog.map((c) => [c.id, c.kind]), [["github", "code"], ["gmail", "signin"], ["notion", "key"]]);
  assert.deepEqual(s.connections.map((c) => [c.name, c.state]), [["github", "sign-in"], ["notion", "ready"]]);
  assert.equal(s.web, false);
  assert.equal(s.ready, true);
});

test("setup closes the network unless asked, and removal clears every trace", () => {
  const closed = setupEdit(view(), false).changes;
  assert.ok(closed.some((c) => c.path.join(".") === "default_access.network" && (c.value as { level: string }).level === "off"));
  assert.ok(closed.some((c) => c.path.join(".") === "data.onboarding.completed" && c.value === true));
  const v = view();
  v.config.connections!.notion = { preset: "notion" };
  const paths = removeEdit(v, "notion").changes.map((c) => c.path.join("."));
  assert.ok(paths.includes("connections.notion") && paths.includes("default_access.notion") && paths.includes("identities.device-1.connections.notion"));
  assert.throws(() => removeEdit(v, "network"), ConnectorError);
  assert.throws(() => removeEdit(v, "perimeter"), ConnectorError);
});

test("an MCP server's tool list is accepted once it is known", () => {
  const v = view();
  v.config.connections!.linear = { preset: "linear_mcp", mcp: { url: "https://mcp.linear.app/mcp" } };
  v.status = { linear: { details: { pin: "sha256:abc" } } };
  assert.deepEqual(pinEdits(v), [{ path: ["connections", "linear", "mcp", "pin"], value: "sha256:abc" }]);
  (v.config.connections!.linear.mcp as Record<string, unknown>).pin = "sha256:abc";
  assert.deepEqual(pinEdits(v), []);
});

test("Google connectors use the deployment's own client, never one the caller names", () => {
  const v = view();
  v.presets.gmail.fields = [
    { key: "client_id", paths: [] },
    { key: "client_secret", paths: [], secret: true },
    { key: "token", credential: true, secret: true, oauth: { auth_url: "https://accounts.google.com/o/oauth2/v2/auth", client_id: "{client_id}", client_secret: "{client_secret}", default_client: { loopback: true } } },
  ];
  const own = { google: { id: "ours.apps.googleusercontent.com", secret: "ours-secret" } };
  const grant = (edit: ReturnType<typeof addEdit>) => (edit.credentials.gmail.token as { oauth: Record<string, unknown> }).oauth;
  const mine = grant(addEdit(v, "gmail", { client_id: "theirs", client_secret: "theirs" }, own));
  assert.equal(mine.client_id, "ours.apps.googleusercontent.com");
  assert.equal(mine.client_secret, "ours-secret");
  const none = grant(addEdit(v, "gmail", { client_id: "theirs", client_secret: "theirs" }));
  assert.equal(none.client_id, "");
  assert.equal(summarise(v, own).google, true);
  assert.equal(summarise(v).google, false);
  // The secret goes to the Perimeter as a credential, not into the connection's settings.
  assert.ok(!JSON.stringify(addEdit(v, "gmail", {}, own).changes).includes("ours-secret"));
});

// --- The deployment's own model key, and the agent's first prompt ------------

test("a deployment that brings a model key connects it and does not offer it", async () => {
  const { modelEdit, summarise } = await import("../src/connectors.ts");
  const { finalAnswer, firstMeeting, placeholderNames } = await import("../../agent/runner.ts");
  assert.equal(finalAnswer("│ goals.md\n│ @@ -0,0 +1 @@\n│ +Monitor Gmail\n\nI'll watch your inbox.\n\nNothing else yet.\nsession_id: abc\n"), "I'll watch your inbox.\n\nNothing else yet.");
  const view = {
    revision: "r1",
    host_id: "h",
    config: { connections: {}, default_access: {}, data: { onboarding: { completed: true } } },
    presets: {
      tinfoil: { title: "Tinfoil", fields: [{ key: "api_key", credential: true, secret: true }] },
      github: { title: "GitHub", fields: [{ key: "token", credential: true, secret: true }] },
    },
    fields: {},
    status: {},
  } as never;
  assert.equal(modelEdit(view, {}), null, "no key, nothing to add");
  const edit = modelEdit(view, { tinfoilKey: "k-123" })!;
  assert.deepEqual(edit.credentials, { tinfoil: { api_key: "k-123" } });
  assert.ok(edit.changes.some((change) => change.path.join(".") === "default_access.tinfoil"));
  assert.deepEqual(summarise(view, { tinfoilKey: "k-123" }).catalog.map((entry) => entry.id), ["github"]);
  assert.deepEqual(summarise(view, {}).catalog.map((entry) => entry.id), ["github", "tinfoil"]);
  const connected = { ...(view as object), config: { connections: { tinfoil: { preset: "tinfoil" } }, default_access: {} } } as never;
  assert.equal(modelEdit(connected, { tinfoilKey: "k-123" }), null, "already connected");
  assert.deepEqual(summarise(connected, { tinfoilKey: "k-123" }).connections, []);

  assert.deepEqual(
    placeholderNames('export GIT_CONFIG_KEY_3="x"\nexport MONITOR_CREDENTIAL_TINFOIL_TINFOIL_API_KEY=y\ntoken=z\nexport MONITOR_CREDENTIAL_GMAIL_ACCESS_TOKEN=q\nexport MONITOR_CREDENTIAL_LINEAR_TOKEN=q\n'),
    ["MONITOR_CREDENTIAL_GMAIL_ACCESS_TOKEN", "MONITOR_CREDENTIAL_LINEAR_TOKEN"],
  );
  const prompt = firstMeeting(JSON.stringify({ name: "Alex", user: "Sam", help: "watch\nmy inbox" }), ["GMAIL_ACCESS_TOKEN"]);
  assert.match(prompt, /named you "Alex"/);
  assert.match(prompt, /Their name is "Sam"/);
  assert.match(prompt, /"watch my inbox"/);
  assert.match(prompt, /GMAIL_ACCESS_TOKEN/);
  assert.doesNotMatch(prompt, /GitHub/);
  assert.match(firstMeeting("", []), /None of their accounts are connected/);
  assert.match(firstMeeting("not json", null), /could not check/);
});
