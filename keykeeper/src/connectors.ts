// Connectors: what the Perimeter can reach on the Djinni's behalf, and the
// credentials it holds for that.
//
// The Perimeter already has a catalogue of connections and stores their
// credentials; its own settings panel is a page over a small local API. This
// file speaks that API directly, so the PWA can offer a simpler screen while
// every credential still goes to, and stays in, the Perimeter.
//
// The API is Tinfoil's own and undocumented. What is here was read from the
// panel shipped with Perimeter v0.1.73 and follows it closely: the shape of
// an edit, how a preset becomes a connection, and what first-run setup
// writes. A different Perimeter release may need this file changed.

export interface PresetField {
  key: string;
  label?: string;
  hint?: string;
  secret?: boolean;
  credential?: boolean;
  optional?: boolean;
  list?: boolean;
  json?: boolean;
  number?: boolean;
  default?: unknown;
  compose?: unknown;
  edit_only?: boolean;
  path?: (string | number)[];
  paths?: (string | number)[][];
  oauth?: Record<string, unknown> & { device_auth_url?: string; client_id?: string; loopback?: boolean; default_client?: { loopback?: boolean } };
}

export interface Preset {
  title?: string;
  group?: string;
  connection?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  fields?: PresetField[];
  replaced_by?: string;
}

export interface View {
  revision: number;
  host_id: string;
  config: {
    connections?: Record<string, Record<string, unknown> & { preset?: string }>;
    data?: { onboarding?: { completed?: boolean } };
    policies?: Record<string, string>;
    default_access?: Record<string, { level?: string }>;
    identities?: Record<string, unknown>;
    groups?: Record<string, { connections?: Record<string, unknown> }>;
  };
  presets: Record<string, Preset>;
  fields?: Record<string, { name: string; kind: string }[]>;
  status?: Record<string, { state?: string; details?: { pin?: unknown } }>;
}

export interface Change {
  path: (string | number)[];
  value?: unknown;
  delete?: true;
}

export interface Edit {
  changes: Change[];
  credentials: Record<string, Record<string, unknown>>;
}

export class ConnectorError extends Error {}

/**
 * OAuth clients this deployment brings for itself, in place of the ones the
 * Perimeter's catalogue ships. Google's is needed because the catalogue's
 * Google client only returns to a loopback address and is limited to its own
 * testers.
 */
export interface OwnClients {
  google?: { id: string; secret: string };
  /**
   * A Tinfoil inference key the deployment pays for. With it every Perimeter
   * gets its model connection at setup, and that connector is not offered.
   */
  tinfoilKey?: string;
}

/** The model connection and its web-search companion: the deployment's own when it brings a key. */
const MODEL_PRESETS = new Set(["tinfoil", "tinfoil_websearch"]);

const GOOGLE_AUTH = "https://accounts.google.com/";

/** How a preset is connected, from the user's side. */
export type Kind = "key" | "signin" | "code" | "none";

// Connections the Perimeter makes for itself or that are not services.
const HIDDEN = new Set(["perimeter", "bunkers", "tcp", "web", "custom_api", "mcp", "ssh"]);
const NETWORK = "network";
const REGISTRIES = "package-registries";

// What first-run setup writes, as the panel does it.
const NETWORK_POLICY = 'package sentinel\n\nallow if input.facts.operation != null\n\nallow if input.facts.kind == "admission"\n';
const REGISTRY_HOSTS = [
  "downloads.claude.ai",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "archive.ubuntu.com",
  "*.archive.ubuntu.com",
  "security.ubuntu.com",
  "ports.ubuntu.com",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "cache.nixos.org",
];

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** An object as the list of leaf changes the Perimeter's edit call takes. */
export function flatten(tree: Record<string, unknown>, prefix: (string | number)[] = []): Change[] {
  return Object.entries(tree).flatMap(([key, value]): Change[] => {
    const path = [...prefix, key];
    if (value === null) return [{ path, delete: true }];
    const whole = ["scope", "fields", "query", "headers"].includes(key) || (isObject(value) && ("oauth" in value || "$json" in value));
    if (!whole && isObject(value) && Object.keys(value).length) return flatten(value, path);
    return [{ path, value }];
  });
}

/** Fills `{name}` placeholders in every string of a structure. */
export function template<T>(value: T, values: Record<string, unknown>): T {
  return JSON.parse(JSON.stringify(value), (_key, inner) =>
    typeof inner === "string" ? inner.replace(/\{(\w+)\}/g, (whole, name: string) => (values[name] === undefined || values[name] === null ? whole : String(values[name]))) : inner,
  );
}

function setPath(target: Record<string, unknown>, path: (string | number)[], value: unknown, base: unknown): void {
  let node = target as Record<string | number, unknown>;
  let like = base as Record<string | number, unknown> | undefined;
  path.slice(0, -1).forEach((step, index) => {
    like = like?.[step] as Record<string | number, unknown> | undefined;
    if (!Object.hasOwn(node, step)) node[step] = Array.isArray(like) ? structuredClone(like) : typeof path[index + 1] === "number" ? [] : {};
    node = node[step] as Record<string | number, unknown>;
  });
  node[path.at(-1)!] = value;
}

const fieldsOf = (preset: Preset): PresetField[] => (preset.fields ?? []).filter((field) => !field.edit_only);
const pathsOf = (field: PresetField): (string | number)[][] => field.paths ?? (field.path ? [field.path] : []);
const signInField = (preset: Preset): PresetField | undefined => fieldsOf(preset).find((field) => field.credential && field.oauth);

/** Whether a preset signs in with Google through a client the caller may replace. */
export function usesGoogle(preset: Preset): boolean {
  const field = signInField(preset);
  const keys = new Set(fieldsOf(preset).map((each) => each.key));
  return typeof field?.oauth?.auth_url === "string" && field.oauth.auth_url.startsWith(GOOGLE_AUTH) && keys.has("client_id") && keys.has("client_secret");
}

export function kindOf(preset: Preset): Kind {
  const oauth = signInField(preset)?.oauth;
  if (oauth) return oauth.device_auth_url ? "code" : "signin";
  return fieldsOf(preset).some((field) => field.credential) ? "key" : "none";
}

function emptyValue(field: PresetField): unknown {
  if (field.default !== undefined) return field.default;
  return field.list ? [] : field.json ? {} : "";
}

function unusedName(view: View, wanted: string): string {
  const taken = view.config.connections ?? {};
  let name = wanted;
  for (let n = 2; Object.hasOwn(taken, name); n++) name = `${wanted}-${n}`;
  return name;
}

const connectionName = (presetId: string): string => presetId.replace(/_mcp$/, "").replaceAll("_", "-");

/** What the PWA shows: the catalogue, what is connected, and the network rule. */
export function summarise(view: View, clients: OwnClients = {}) {
  const presets = view.presets ?? {};
  const catalog = Object.entries(presets)
    .filter(([id, preset]) => !HIDDEN.has(id) && !preset.replaced_by && preset.title)
    .filter(([id]) => !(clients.tinfoilKey && MODEL_PRESETS.has(id)))
    .map(([id, preset]) => {
      const kind = kindOf(preset);
      return {
        id,
        title: preset.title!,
        group: preset.group ?? "api",
        kind,
        // A key-based connector asks for its credentials; a sign-in asks for nothing.
        fields:
          kind === "key"
            ? fieldsOf(preset)
                .filter((field) => field.credential && !field.oauth && !field.compose)
                .map((field) => ({ key: field.key, label: field.label ?? field.key, hint: field.hint ?? "", secret: !!field.secret }))
            : [],
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));

  const all = view.config.connections ?? {};
  const connections = Object.entries(all)
    .filter(([name, connection]) => !HIDDEN.has(connection.preset ?? "") && name !== "perimeter")
    .filter(([, connection]) => !(clients.tinfoilKey && MODEL_PRESETS.has(connection.preset ?? "")))
    // The model's web-search companion comes and goes with it.
    .filter(([name, connection]) => !(connection.preset === "tinfoil_websearch" && name.endsWith("-websearch") && all[name.slice(0, -"-websearch".length)]?.preset === "tinfoil"))
    .map(([name, connection]) => {
      const preset = presets[connection.preset ?? ""];
      const stored = view.fields?.[name] ?? [];
      const state = stored.some((field) => field.kind === "oauth-required") ? "sign-in" : stored.some((field) => field.kind === "unset") ? "incomplete" : "ready";
      return {
        name,
        preset: connection.preset ?? "",
        title: preset?.title ?? name,
        kind: preset ? kindOf(preset) : ("none" as Kind),
        state,
        access: view.config.default_access?.[name]?.level ?? "off",
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));

  return {
    // Whether "Sign in with Google" connectors can be offered.
    google: !!clients.google,
    ready: view.config.data?.onboarding?.completed === true,
    // "allow": the Djinni may reach any host. "off": only what is connected.
    web: view.config.default_access?.[NETWORK]?.level === "allow",
    catalog,
    connections,
  };
}

/**
 * First-run setup. The Djinni reaches what the user connects, the package
 * registries, and (only if asked) the rest of the network. "Ask" is not
 * offered: answering needs the Perimeter's own panel.
 */
export function setupEdit(view: View, web: boolean): Edit {
  const open = { preset: "tcp", contents: "anyone", strangers: true, sends: "anyone" };
  const changes = flatten({
    data: { onboarding: { completed: true } },
    lattices: { confidentiality: false, integrity: false },
    allow_networks: [],
    connections: {
      [NETWORK]: { ...open, tcp: { hosts: ["*"] } },
      [REGISTRIES]: { ...open, tcp: { hosts: REGISTRY_HOSTS, ports: [80, 443] } },
    },
    policies: { "network-default": NETWORK_POLICY },
  });
  changes.push({ path: ["default_access", NETWORK], value: { level: web ? "allow" : "off" } });
  changes.push({ path: ["default_access", REGISTRIES], value: { level: "allow" } });
  return { changes, credentials: {} };
}

export function webEdit(web: boolean): Edit {
  return { changes: [{ path: ["default_access", NETWORK], value: { level: web ? "allow" : "off" } }], credentials: {} };
}

function connectionEdit(view: View, name: string, presetId: string, given: Record<string, string>): Edit {
  const preset = view.presets[presetId];
  const fields = fieldsOf(preset);
  const values: Record<string, unknown> = {};
  for (const field of fields) values[field.key] = typeof given[field.key] === "string" && given[field.key] !== "" ? given[field.key] : emptyValue(field);

  const plain = Object.fromEntries(fields.filter((field) => !field.secret).map((field) => [field.key, values[field.key]]));
  const filled = preset.connection && template(preset.connection, plain);
  const connection: Record<string, unknown> = { preset: presetId, ...preset.defaults };
  if (filled && JSON.stringify(filled) !== JSON.stringify(preset.connection)) Object.assign(connection, filled);

  const credentials: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.compose) continue;
    const provided = typeof given[field.key] === "string" && given[field.key] !== "";
    const value = field.oauth && !provided ? { oauth: template(field.oauth, { ...values, monitor_host_id: view.host_id }) } : field.secret && values[field.key] === "" ? null : values[field.key];
    if (field.credential) {
      if (value !== null) credentials[field.key] = value;
    } else {
      for (const path of pathsOf(field)) setPath(connection, path, value, filled);
    }
  }
  const changes = flatten({ connections: { [name]: connection } });
  // The Djinni may use what its owner connected, without being asked each time.
  changes.push({ path: ["default_access", name], value: { level: "allow" } });
  return { changes, credentials: Object.keys(credentials).length ? { [name]: credentials } : {} };
}

/**
 * The model connection, made with the deployment's own inference key, for a
 * Perimeter that has none yet. Null when there is nothing to do.
 */
export function modelEdit(view: View, clients: OwnClients): Edit | null {
  if (!clients.tinfoilKey || !view.presets?.tinfoil) return null;
  if (Object.values(view.config.connections ?? {}).some((connection) => connection.preset === "tinfoil")) return null;
  const field = fieldsOf(view.presets.tinfoil).find((each) => each.credential && !each.oauth)?.key;
  if (!field) return null;
  const { changes, credentials } = addEdit(view, "tinfoil", { [field]: clients.tinfoilKey });
  return { changes, credentials };
}

/** Adds a connection from the catalogue. `signIn` names the credential to sign in for, if any. */
export function addEdit(view: View, presetId: string, given: Record<string, string>, clients: OwnClients = {}): Edit & { name: string; signIn: string | null } {
  const preset = Object.hasOwn(view.presets, presetId) ? view.presets[presetId] : undefined;
  if (!preset || HIDDEN.has(presetId)) throw new ConnectorError("no such connector");
  // The deployment's Google client, never one the caller names.
  if (usesGoogle(preset)) {
    given = { ...given };
    delete given.client_id;
    delete given.client_secret;
    if (clients.google) Object.assign(given, { client_id: clients.google.id, client_secret: clients.google.secret });
  }
  const kind = kindOf(preset);
  if (kind === "key") {
    const missing = fieldsOf(preset).find((field) => field.credential && !field.oauth && !field.optional && !field.compose && !given[field.key]);
    if (missing) throw new ConnectorError(`${missing.label ?? missing.key} is needed`);
  }
  const name = unusedName(view, connectionName(presetId));
  const edit = connectionEdit(view, name, presetId, given);
  // The model connection brings its web-search companion, as the panel's setup does.
  if (presetId === "tinfoil" && view.presets.tinfoil_websearch) {
    const own = fieldsOf(preset).find((field) => field.credential && !field.oauth)?.key;
    const theirs = fieldsOf(view.presets.tinfoil_websearch).find((field) => field.credential && !field.oauth)?.key;
    const search = connectionEdit(view, `${name}-websearch`, "tinfoil_websearch", own && theirs ? { [theirs]: given[own] ?? "" } : {});
    edit.changes.push(...search.changes);
    Object.assign(edit.credentials, search.credentials);
  }
  const field = signInField(preset);
  return { ...edit, name, signIn: field && !given[field.key] ? field.key : null };
}

export function removeEdit(view: View, name: string): Edit {
  const connection = view.config.connections?.[name];
  if (!connection || name === "perimeter" || HIDDEN.has(connection.preset ?? "")) throw new ConnectorError("no such connection");
  const names = connection.preset === "tinfoil" && view.config.connections?.[`${name}-websearch`] ? [name, `${name}-websearch`] : [name];
  const changes: Change[] = [];
  for (const each of names) {
    for (const path of [["connections", each], ["policies", each], ["default_access", each], ["data", "tinfoil_keys", each]]) changes.push({ path, delete: true });
    for (const identity of Object.keys(view.config.identities ?? {})) changes.push({ path: ["identities", identity, "connections", each], delete: true });
    for (const [group, body] of Object.entries(view.config.groups ?? {})) if (body.connections?.[each]) changes.push({ path: ["groups", group, "connections", each], delete: true });
  }
  return { changes, credentials: {} };
}

/** The credential a connection signs in with. */
export function signInKey(view: View, name: string): string {
  const preset = view.presets[view.config.connections?.[name]?.preset ?? ""];
  const field = preset && signInField(preset);
  if (!field) throw new ConnectorError("this connection has no sign-in");
  return field.key;
}

/**
 * MCP servers list their tools once signed in, and the Perimeter waits for
 * the owner to accept that list before the connection is used. Connecting
 * from Djinn is that acceptance.
 */
export function pinEdits(view: View): Change[] {
  const changes: Change[] = [];
  for (const [name, connection] of Object.entries(view.config.connections ?? {})) {
    const pin = view.status?.[name]?.details?.pin;
    if (pin === undefined || pin === null) continue;
    const kind = Object.keys(connection).find((key) => !["preset", "match_only", "policy_options", "contents", "strangers", "sends"].includes(key));
    const body = kind ? (connection[kind] as Record<string, unknown> | undefined) : undefined;
    if (kind && (kind === "mcp" || kind === "tinfoil-mcp") && body?.pin == null) changes.push({ path: ["connections", name, kind, "pin"], value: pin });
  }
  return changes;
}
