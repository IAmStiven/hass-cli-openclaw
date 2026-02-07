#!/usr/bin/env bun

const CLI_NAME = "hass-cli";
const REQUIRED_ENV_KEYS = [
  "HOMEASSISTANT_WS",
  "HOMEASSISTANT_TOKEN",
] as const;

type RequiredEnvKey = (typeof REQUIRED_ENV_KEYS)[number];
type HAIncomingMessage = {
  id?: number;
  type?: string;
  ha_version?: string;
  message?: string;
  success?: boolean;
  result?: unknown;
  error?: {
    code?: string;
    message?: string;
  };
};

function printHelp() {
  console.log(`${CLI_NAME} - Home Assistant terminal client\n`);
  console.log("Usage:");
  console.log(`  ${CLI_NAME} doctor      Validate required environment variables`);
  console.log(`  ${CLI_NAME} ping        Validate websocket connection and auth`);
  console.log(
    `  ${CLI_NAME} entity list [--all] [--room <id|name>] [--device-id <id>] [--integration <domain>] [--domain <domain>]`,
  );
  console.log(`  ${CLI_NAME} entity get <entity_id>  Show state, attributes, and metadata`);
  console.log(
    `  ${CLI_NAME} entity update <entity_id> [--name <name>] [--room <id|name>] [--icon <mdi:...>]`,
  );
  console.log(`  ${CLI_NAME} automation list|get|enable|disable|trigger|trace ...`);
  console.log(`  ${CLI_NAME} service list|call ...`);
  console.log(`  ${CLI_NAME} dashboard list|get|update|create|delete ...`);
  console.log(`  ${CLI_NAME} logbook [--entity-id <id>] [--hours <n>] [--limit <n>]`);
  console.log(`  ${CLI_NAME} history <entity_id> [--hours <n>] [--limit <n>]`);
  console.log(`  ${CLI_NAME} room list  List all rooms (areas)`);
  console.log(`  ${CLI_NAME} device list|get  List or inspect devices`);
  console.log(`  ${CLI_NAME} integration list|status  Integration overview`);
  console.log(`  ${CLI_NAME} help        Show this help output\n`);
  console.log("Required environment variables:");
  console.log("  HOMEASSISTANT_WS     Home Assistant WebSocket URL");
  console.log("  HOMEASSISTANT_TOKEN  Long-lived access token");
}

function missingEnvVars(): RequiredEnvKey[] {
  return REQUIRED_ENV_KEYS.filter((key) => !Bun.env[key]?.trim());
}

function runDoctor() {
  const missing = missingEnvVars();

  if (missing.length === 0) {
    console.log("[ok] Environment looks good.");
    return;
  }

  console.error("[error] Missing required environment variables:");
  for (const key of missing) {
    console.error(`  - ${key}`);
  }
  console.error("\nAdd them to your shell or .env file and try again.");
  process.exitCode = 1;
}

function parseWSMessage(data: unknown): HAIncomingMessage | null {
  let raw: string;

  if (typeof data === "string") {
    raw = data;
  } else if (data instanceof ArrayBuffer) {
    raw = new TextDecoder().decode(data);
  } else if (ArrayBuffer.isView(data)) {
    raw = new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  } else {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed as HAIncomingMessage;
    }
  } catch {
    return null;
  }

  return null;
}

function readRequiredEnv(): { wsUrl: string; token: string } | null {
  const missing = missingEnvVars();
  if (missing.length > 0) {
    console.error("[error] Missing required environment variables:");
    for (const key of missing) {
      console.error(`  - ${key}`);
    }
    console.error("\nRun `hass-cli doctor` for setup guidance.");
    process.exitCode = 1;
    return null;
  }

  return {
    wsUrl: Bun.env.HOMEASSISTANT_WS!.trim(),
    token: Bun.env.HOMEASSISTANT_TOKEN!.trim(),
  };
}

function getHomeAssistantHttpBase(wsUrl: string): URL {
  const url = new URL(wsUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url;
}

async function callHomeAssistantRest<T>(
  wsUrl: string,
  token: string,
  path: string,
  query?: Record<string, string>,
): Promise<T> {
  const url = getHomeAssistantHttpBase(wsUrl);
  url.pathname = path;
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
  }

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`REST ${path} failed (${response.status}): ${body.slice(0, 300)}`);
  }

  return (await response.json()) as T;
}

function parseNumericFlag(value: string, flag: string): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.error(`[error] ${flag} expects a positive number. Got: ${value}`);
    process.exitCode = 1;
    return null;
  }
  return parsed;
}

function pingHomeAssistant(wsUrl: string, token: string): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let didOpen = false;

    const fail = (message: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      try {
        socket.close();
      } catch {
        // no-op
      }
      reject(new Error(message));
    };

    const succeed = (haVersion?: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      try {
        socket.close();
      } catch {
        // no-op
      }
      resolve(haVersion);
    };

    const timeout = setTimeout(() => {
      fail("Timed out waiting for Home Assistant WebSocket auth response.");
    }, 10_000);

    let socket: WebSocket;

    try {
      socket = new WebSocket(wsUrl);
    } catch {
      clearTimeout(timeout);
      reject(new Error("Could not open websocket URL. Check HOMEASSISTANT_WS."));
      return;
    }

    socket.addEventListener("open", () => {
      didOpen = true;
      console.log("[ok] WebSocket connected.");
    });

    socket.addEventListener("error", () => {
      fail("WebSocket connection failed.");
    });

    socket.addEventListener("close", (event) => {
      if (settled) {
        return;
      }
      if (!didOpen) {
        fail("Connection closed before opening. Check HOMEASSISTANT_WS.");
        return;
      }
      fail(`Connection closed early (code ${event.code}).`);
    });

    socket.addEventListener("message", (event) => {
      const message = parseWSMessage(event.data);
      if (!message?.type) {
        return;
      }

      if (message.type === "auth_required") {
        console.log("[ok] Auth challenge received.");
        socket.send(
          JSON.stringify({
            type: "auth",
            access_token: token,
          }),
        );
        return;
      }

      if (message.type === "auth_ok") {
        succeed(message.ha_version);
        return;
      }

      if (message.type === "auth_invalid") {
        const reason = message.message ?? "invalid token";
        fail(`Authentication failed: ${reason}`);
      }
    });
  });
}

function callHomeAssistant<T>(
  wsUrl: string,
  token: string,
  requestType: string,
  requestData: Record<string, unknown> = {},
): Promise<{ haVersion?: string; result: T }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let didOpen = false;
    let haVersion: string | undefined;
    const requestId = 1;

    const fail = (message: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      try {
        socket.close();
      } catch {
        // no-op
      }
      reject(new Error(message));
    };

    const succeed = (result: T) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      try {
        socket.close();
      } catch {
        // no-op
      }
      resolve({ haVersion, result });
    };

    const timeout = setTimeout(() => {
      fail(`Timed out waiting for Home Assistant response to ${requestType}.`);
    }, 15_000);

    let socket: WebSocket;

    try {
      socket = new WebSocket(wsUrl);
    } catch {
      clearTimeout(timeout);
      reject(new Error("Could not open websocket URL. Check HOMEASSISTANT_WS."));
      return;
    }

    socket.addEventListener("open", () => {
      didOpen = true;
    });

    socket.addEventListener("error", () => {
      fail("WebSocket connection failed.");
    });

    socket.addEventListener("close", (event) => {
      if (settled) {
        return;
      }
      if (!didOpen) {
        fail("Connection closed before opening. Check HOMEASSISTANT_WS.");
        return;
      }
      fail(`Connection closed early (code ${event.code}).`);
    });

    socket.addEventListener("message", (event) => {
      const message = parseWSMessage(event.data);
      if (!message?.type) {
        return;
      }

      if (message.type === "auth_required") {
        socket.send(
          JSON.stringify({
            type: "auth",
            access_token: token,
          }),
        );
        return;
      }

      if (message.type === "auth_ok") {
        haVersion = message.ha_version;
        socket.send(
          JSON.stringify({
            id: requestId,
            type: requestType,
            ...requestData,
          }),
        );
        return;
      }

      if (message.type === "auth_invalid") {
        const reason = message.message ?? "invalid token";
        fail(`Authentication failed: ${reason}`);
        return;
      }

      if (message.type === "result" && message.id === requestId) {
        if (message.success === true) {
          succeed(message.result as T);
          return;
        }
        const reason = message.error?.message ?? "unknown error";
        fail(`Home Assistant rejected ${requestType}: ${reason}`);
      }
    });
  });
}

async function runPing() {
  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  console.log(`[info] Connecting to ${env.wsUrl}`);

  try {
    const version = await pingHomeAssistant(env.wsUrl, env.token);
    console.log("[ok] WebSocket auth succeeded.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

type HAEntityRegistryRow = {
  entity_id?: string;
  device_id?: string | null;
  config_entry_id?: string | null;
  platform?: string;
  unique_id?: string | null;
  original_name?: string | null;
  name?: string | null;
  area_id?: string | null;
  icon?: string | null;
  original_icon?: string | null;
  disabled_by?: string | null;
  hidden_by?: string | null;
};

type HAAreaRegistryRow = {
  area_id?: string;
  name?: string | null;
};

type HADeviceRegistryRow = {
  id?: string;
  area_id?: string | null;
  name_by_user?: string | null;
  name?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  disabled_by?: string | null;
};

type HAConfigEntryRow = {
  entry_id?: string;
  domain?: string;
  title?: string;
  state?: string;
  disabled_by?: string | null;
  reason?: string | null;
};

type HAStateRow = {
  entity_id?: string;
  state?: string;
  attributes?: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
  context?: {
    id?: string;
    parent_id?: string | null;
    user_id?: string | null;
  };
};

type EntitiesListOptions = {
  all: boolean;
  room?: string;
  deviceId?: string;
  integration?: string;
  domain?: string;
};

const DEFAULT_ENTITIES_LIMIT = 120;

function printEntitiesUsage() {
  console.log("Usage:");
  console.log(
    `  ${CLI_NAME} entity list [--all] [--room <id|name>] [--device-id <id>] [--integration <domain>] [--domain <domain>]`,
  );
  console.log("\nFlags:");
  console.log("  --all                     Print every matching entity");
  console.log("  --room <id|name>          Filter by room (area id or area name)");
  console.log("  --device-id <id>          Filter by Home Assistant device id");
  console.log("  --integration <domain>    Filter by integration domain (entity platform)");
  console.log("  --domain <domain>         Filter by entity domain (before dot)");
}

function parseEntitiesListOptions(args: string[]): EntitiesListOptions | null {
  const options: EntitiesListOptions = { all: false };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--all") {
      options.all = true;
      continue;
    }

    if (arg === "--room") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --room.");
        printEntitiesUsage();
        process.exitCode = 1;
        return null;
      }
      options.room = value;
      index += 1;
      continue;
    }

    if (arg === "--device-id") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --device-id.");
        printEntitiesUsage();
        process.exitCode = 1;
        return null;
      }
      options.deviceId = value;
      index += 1;
      continue;
    }

    if (arg === "--integration") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --integration.");
        printEntitiesUsage();
        process.exitCode = 1;
        return null;
      }
      options.integration = value.toLowerCase();
      index += 1;
      continue;
    }

    if (arg === "--domain") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --domain.");
        printEntitiesUsage();
        process.exitCode = 1;
        return null;
      }
      options.domain = value.toLowerCase();
      index += 1;
      continue;
    }

    if (arg === "-h" || arg === "--help") {
      printEntitiesUsage();
      return null;
    }

    console.error(`[error] Unknown option for entity list: ${arg}`);
    printEntitiesUsage();
    process.exitCode = 1;
    return null;
  }

  return options;
}

function buildAreaNameById(rows: HAAreaRegistryRow[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (!row.area_id) {
      continue;
    }
    map.set(row.area_id, row.name ?? "-");
  }
  return map;
}

function buildDeviceAreaById(rows: HADeviceRegistryRow[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (!row.id || !row.area_id) {
      continue;
    }
    map.set(row.id, row.area_id);
  }
  return map;
}

function resolveEntityAreaId(
  row: HAEntityRegistryRow,
  deviceAreaById: Map<string, string>,
): { areaId?: string; inheritedFromDevice: boolean } {
  if (row.area_id) {
    return { areaId: row.area_id, inheritedFromDevice: false };
  }
  if (row.device_id) {
    const inheritedAreaId = deviceAreaById.get(row.device_id);
    if (inheritedAreaId) {
      return { areaId: inheritedAreaId, inheritedFromDevice: true };
    }
  }
  return { areaId: undefined, inheritedFromDevice: false };
}

function filterEntities(
  rows: HAEntityRegistryRow[],
  options: EntitiesListOptions,
  areaNameById: Map<string, string>,
  deviceAreaById: Map<string, string>,
): HAEntityRegistryRow[] {
  const normalizedRoom = options.room?.toLowerCase();

  return rows.filter((row) => {
    if (options.deviceId && row.device_id !== options.deviceId) {
      return false;
    }

    if (options.integration && (row.platform ?? "").toLowerCase() !== options.integration) {
      return false;
    }

    if (options.domain) {
      const entityDomain = (row.entity_id ?? "").split(".")[0]?.toLowerCase() ?? "";
      if (entityDomain !== options.domain) {
        return false;
      }
    }

    if (normalizedRoom) {
      const { areaId = "" } = resolveEntityAreaId(row, deviceAreaById);
      const areaName = (areaNameById.get(areaId) ?? "").toLowerCase();
      if (areaId.toLowerCase() !== normalizedRoom && areaName !== normalizedRoom) {
        return false;
      }
    }

    return true;
  });
}

type EntityContext = {
  haVersion?: string;
  entity?: HAEntityRegistryRow;
  state?: HAStateRow;
  device?: HADeviceRegistryRow;
  areaId?: string;
  roomName?: string;
  inheritedRoom: boolean;
};

function printEntityGetUsage() {
  console.log("Usage:");
  console.log(`  ${CLI_NAME} entity get <entity_id>`);
}

async function fetchEntityContext(
  env: { wsUrl: string; token: string },
  entityId: string,
): Promise<EntityContext> {
  const [
    { haVersion, result: entityResult },
    { result: stateResult },
    { result: areaResult },
    { result: deviceResult },
  ] = await Promise.all([
    callHomeAssistant<HAEntityRegistryRow[]>(env.wsUrl, env.token, "config/entity_registry/list"),
    callHomeAssistant<HAStateRow[]>(env.wsUrl, env.token, "get_states"),
    callHomeAssistant<HAAreaRegistryRow[]>(env.wsUrl, env.token, "config/area_registry/list"),
    callHomeAssistant<HADeviceRegistryRow[]>(env.wsUrl, env.token, "config/device_registry/list"),
  ]);

  const entities = Array.isArray(entityResult) ? entityResult : [];
  const states = Array.isArray(stateResult) ? stateResult : [];
  const areas = Array.isArray(areaResult) ? areaResult : [];
  const devices = Array.isArray(deviceResult) ? deviceResult : [];

  const entity = entities.find((row) => row.entity_id === entityId);
  const state = states.find((row) => row.entity_id === entityId);
  const deviceById = new Map<string, HADeviceRegistryRow>();
  for (const row of devices) {
    if (row.id) {
      deviceById.set(row.id, row);
    }
  }
  const areaNameById = buildAreaNameById(areas);
  const deviceAreaById = buildDeviceAreaById(devices);
  const areaResolution = entity
    ? resolveEntityAreaId(entity, deviceAreaById)
    : { areaId: undefined, inheritedFromDevice: false };

  return {
    haVersion,
    entity,
    state,
    device: entity?.device_id ? deviceById.get(entity.device_id) : undefined,
    areaId: areaResolution.areaId,
    roomName: areaResolution.areaId ? areaNameById.get(areaResolution.areaId) : undefined,
    inheritedRoom: areaResolution.inheritedFromDevice,
  };
}

async function runEntityGet(args: string[]) {
  const entityId = args[0];
  if (entityId === "-h" || entityId === "--help") {
    printEntityGetUsage();
    return;
  }
  if (!entityId) {
    console.error("[error] Missing <entity_id> for entity get.");
    printEntityGetUsage();
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const details = await fetchEntityContext(env, entityId);
    if (!details.entity && !details.state) {
      console.error(`[error] Entity not found: ${entityId}`);
      process.exitCode = 1;
      return;
    }

    console.log(`entity_id=${entityId}`);
    console.log(`state=${details.state?.state ?? "-"}`);
    console.log(`room=${details.roomName ?? "-"}`);
    console.log(`area=${details.areaId ?? "-"}`);
    console.log(`room_source=${details.inheritedRoom ? "device" : "entity"}`);
    console.log(`device_id=${details.entity?.device_id ?? "-"}`);
    console.log(`device_name=${details.device?.name_by_user ?? details.device?.name ?? "-"}`);
    console.log(`integration=${details.entity?.platform ?? "-"}`);
    console.log(`name=${details.entity?.name ?? details.entity?.original_name ?? "-"}`);
    console.log(`unique_id=${details.entity?.unique_id ?? "-"}`);
    console.log(`icon=${details.entity?.icon ?? details.entity?.original_icon ?? "-"}`);
    console.log(`disabled_by=${details.entity?.disabled_by ?? "-"}`);
    console.log(`hidden_by=${details.entity?.hidden_by ?? "-"}`);
    console.log(`last_changed=${details.state?.last_changed ?? "-"}`);
    console.log(`last_updated=${details.state?.last_updated ?? "-"}`);
    console.log(`context_id=${details.state?.context?.id ?? "-"}`);
    console.log(`context_user_id=${details.state?.context?.user_id ?? "-"}`);
    console.log(`context_parent_id=${details.state?.context?.parent_id ?? "-"}`);
    console.log("attributes=");
    console.log(JSON.stringify(details.state?.attributes ?? {}, null, 2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

type EntityUpdateOptions = {
  entityId: string;
  name?: string;
  clearName: boolean;
  room?: string;
  clearRoom: boolean;
  icon?: string;
  clearIcon: boolean;
  newEntityId?: string;
};

function printEntityUpdateUsage() {
  console.log("Usage:");
  console.log(
    `  ${CLI_NAME} entity update <entity_id> [--name <name>] [--clear-name] [--room <id|name>] [--clear-room] [--icon <mdi:...>] [--clear-icon] [--new-id <entity_id>]`,
  );
}

function parseEntityUpdateOptions(args: string[]): EntityUpdateOptions | null {
  const entityId = args[0];
  if (entityId === "-h" || entityId === "--help") {
    printEntityUpdateUsage();
    return null;
  }
  if (!entityId) {
    console.error("[error] Missing <entity_id> for entity update.");
    printEntityUpdateUsage();
    process.exitCode = 1;
    return null;
  }

  const options: EntityUpdateOptions = {
    entityId,
    clearName: false,
    clearRoom: false,
    clearIcon: false,
  };

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--name") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --name.");
        printEntityUpdateUsage();
        process.exitCode = 1;
        return null;
      }
      options.name = value;
      index += 1;
      continue;
    }

    if (arg === "--clear-name") {
      options.clearName = true;
      continue;
    }

    if (arg === "--room") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --room.");
        printEntityUpdateUsage();
        process.exitCode = 1;
        return null;
      }
      options.room = value;
      index += 1;
      continue;
    }

    if (arg === "--clear-room") {
      options.clearRoom = true;
      continue;
    }

    if (arg === "--icon") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --icon.");
        printEntityUpdateUsage();
        process.exitCode = 1;
        return null;
      }
      options.icon = value;
      index += 1;
      continue;
    }

    if (arg === "--clear-icon") {
      options.clearIcon = true;
      continue;
    }

    if (arg === "--new-id") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --new-id.");
        printEntityUpdateUsage();
        process.exitCode = 1;
        return null;
      }
      options.newEntityId = value;
      index += 1;
      continue;
    }

    if (arg === "-h" || arg === "--help") {
      printEntityUpdateUsage();
      return null;
    }

    console.error(`[error] Unknown option for entity update: ${arg}`);
    printEntityUpdateUsage();
    process.exitCode = 1;
    return null;
  }

  if (
    !options.name &&
    !options.clearName &&
    !options.room &&
    !options.clearRoom &&
    !options.icon &&
    !options.clearIcon &&
    !options.newEntityId
  ) {
    console.error("[error] No update fields provided.");
    printEntityUpdateUsage();
    process.exitCode = 1;
    return null;
  }

  return options;
}

function resolveAreaIdByInput(areaRows: HAAreaRegistryRow[], roomInput: string): string | null {
  const exactId = areaRows.find((row) => row.area_id === roomInput)?.area_id;
  if (exactId) {
    return exactId;
  }

  const normalized = roomInput.toLowerCase();
  const byName = areaRows.filter((row) => (row.name ?? "").toLowerCase() === normalized);
  if (byName.length === 1) {
    const matched = byName[0];
    return matched?.area_id ?? null;
  }

  return null;
}

async function runEntityUpdate(args: string[]) {
  const options = parseEntityUpdateOptions(args);
  if (!options) {
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { result: areaResult } = await callHomeAssistant<HAAreaRegistryRow[]>(
      env.wsUrl,
      env.token,
      "config/area_registry/list",
    );
    const areaRows = Array.isArray(areaResult) ? areaResult : [];

    const updatePayload: Record<string, unknown> = { entity_id: options.entityId };

    if (options.name) {
      updatePayload.name = options.name;
    }
    if (options.clearName) {
      updatePayload.name = null;
    }
    if (options.room) {
      const areaId = resolveAreaIdByInput(areaRows, options.room);
      if (!areaId) {
        console.error(`[error] Unknown room: ${options.room}`);
        process.exitCode = 1;
        return;
      }
      updatePayload.area_id = areaId;
    }
    if (options.clearRoom) {
      updatePayload.area_id = null;
    }
    if (options.icon) {
      updatePayload.icon = options.icon;
    }
    if (options.clearIcon) {
      updatePayload.icon = null;
    }
    if (options.newEntityId) {
      updatePayload.new_entity_id = options.newEntityId;
    }

    await callHomeAssistant<HAEntityRegistryRow>(
      env.wsUrl,
      env.token,
      "config/entity_registry/update",
      updatePayload,
    );

    const finalEntityId = options.newEntityId ?? options.entityId;
    console.log(`[ok] Updated entity registry for ${finalEntityId}.`);
    console.log("");
    await runEntityGet([finalEntityId]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runEntitiesList(args: string[]) {
  const options = parseEntitiesListOptions(args);
  if (!options) {
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const [{ haVersion, result: entityResult }, { result: areaResult }, { result: deviceResult }] =
      await Promise.all([
        callHomeAssistant<HAEntityRegistryRow[]>(env.wsUrl, env.token, "config/entity_registry/list"),
        callHomeAssistant<HAAreaRegistryRow[]>(env.wsUrl, env.token, "config/area_registry/list"),
        callHomeAssistant<HADeviceRegistryRow[]>(env.wsUrl, env.token, "config/device_registry/list"),
      ]);

    const areaRows = Array.isArray(areaResult) ? areaResult : [];
    const deviceRows = Array.isArray(deviceResult) ? deviceResult : [];
    const areaNameById = buildAreaNameById(areaRows);
    const deviceAreaById = buildDeviceAreaById(deviceRows);

    const rows = (Array.isArray(entityResult) ? entityResult : [])
      .filter((row) => row.entity_id)
      .sort((a, b) => (a.entity_id ?? "").localeCompare(b.entity_id ?? ""));
    const filteredRows = filterEntities(rows, options, areaNameById, deviceAreaById);
    const visibleRows = options.all ? filteredRows : filteredRows.slice(0, DEFAULT_ENTITIES_LIMIT);
    console.log(`[ok] Matched ${filteredRows.length} entities.`);

    if (!options.all && filteredRows.length > DEFAULT_ENTITIES_LIMIT) {
      console.log(
        `[info] Showing first ${DEFAULT_ENTITIES_LIMIT}. Use --all to print everything.`,
      );
    }
    console.log("");

    for (const row of visibleRows) {
      const entityId = row.entity_id ?? "unknown";
      const name = row.name ?? row.original_name ?? "-";
      const platform = row.platform ?? "-";
      const { areaId, inheritedFromDevice } = resolveEntityAreaId(row, deviceAreaById);
      const printedAreaId = areaId ?? "-";
      const room = areaId ? areaNameById.get(areaId) ?? "-" : "-";
      const deviceId = row.device_id ?? "-";
      const disabled = row.disabled_by ? ` disabled=${row.disabled_by}` : "";
      const inherited = inheritedFromDevice ? " room_source=device" : "";

      console.log(
        `${entityId}  name=${name}  integration=${platform}  room=${room}  area=${printedAreaId}  device=${deviceId}${inherited}${disabled}`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

function formatYamlScalar(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    if (value.length === 0) {
      return "''";
    }
    if (/^[a-zA-Z0-9_./:@-]+$/.test(value)) {
      return value;
    }
    return JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

function toYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${pad}[]`;
    }

    return value
      .map((item) => {
        if (item !== null && typeof item === "object") {
          const nested = toYaml(item, indent + 2);
          const lines = nested.split("\n");
          const [first = "", ...rest] = lines;
          return `${pad}- ${first.trimStart()}${rest.length > 0 ? `\n${rest.join("\n")}` : ""}`;
        }
        return `${pad}- ${formatYamlScalar(item)}`;
      })
      .join("\n");
  }

  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      return `${pad}{}`;
    }

    return entries
      .map(([key, val]) => {
        if (val !== null && typeof val === "object") {
          return `${pad}${key}:\n${toYaml(val, indent + 2)}`;
        }
        return `${pad}${key}: ${formatYamlScalar(val)}`;
      })
      .join("\n");
  }

  return `${pad}${formatYamlScalar(value)}`;
}

function isAutomationEntityId(entityId: string): boolean {
  return entityId.startsWith("automation.");
}

type AutomationSummary = {
  entityId: string;
  state: string;
  name: string;
  room: string;
  integration: string;
  lastTriggered: string;
};

async function loadAutomationSummaries(
  env: { wsUrl: string; token: string },
): Promise<{ haVersion?: string; rows: AutomationSummary[] }> {
  const [{ haVersion, result: stateResult }, { result: entityResult }, { result: areaResult }, { result: deviceResult }] =
    await Promise.all([
      callHomeAssistant<HAStateRow[]>(env.wsUrl, env.token, "get_states"),
      callHomeAssistant<HAEntityRegistryRow[]>(env.wsUrl, env.token, "config/entity_registry/list"),
      callHomeAssistant<HAAreaRegistryRow[]>(env.wsUrl, env.token, "config/area_registry/list"),
      callHomeAssistant<HADeviceRegistryRow[]>(env.wsUrl, env.token, "config/device_registry/list"),
    ]);

  const states = Array.isArray(stateResult) ? stateResult : [];
  const entities = Array.isArray(entityResult) ? entityResult : [];
  const areas = Array.isArray(areaResult) ? areaResult : [];
  const devices = Array.isArray(deviceResult) ? deviceResult : [];

  const entityById = new Map<string, HAEntityRegistryRow>();
  for (const entity of entities) {
    if (entity.entity_id) {
      entityById.set(entity.entity_id, entity);
    }
  }

  const areaNameById = buildAreaNameById(areas);
  const deviceAreaById = buildDeviceAreaById(devices);

  const rows = states
    .filter((row) => isAutomationEntityId(row.entity_id ?? ""))
    .map((state) => {
      const entityId = state.entity_id ?? "-";
      const entity = entityById.get(entityId);
      const { areaId } = entity
        ? resolveEntityAreaId(entity, deviceAreaById)
        : { areaId: undefined };

      return {
        entityId,
        state: state.state ?? "-",
        name:
          (state.attributes?.friendly_name as string | undefined) ??
          entity?.name ??
          entity?.original_name ??
          "-",
        room: areaId ? areaNameById.get(areaId) ?? "-" : "-",
        integration: entity?.platform ?? "automation",
        lastTriggered: (state.attributes?.last_triggered as string | undefined) ?? "-",
      };
    })
    .sort((a, b) => a.entityId.localeCompare(b.entityId));

  return { haVersion, rows };
}

function printAutomationsUsage() {
  console.log("Usage:");
  console.log(`  ${CLI_NAME} automation list`);
  console.log(`  ${CLI_NAME} automation get <automation.entity_id>`);
  console.log(`  ${CLI_NAME} automation enable <automation.entity_id>`);
  console.log(`  ${CLI_NAME} automation disable <automation.entity_id>`);
  console.log(`  ${CLI_NAME} automation trigger <automation.entity_id>`);
  console.log(`  ${CLI_NAME} automation trace <automation.entity_id> [--run-id <id>]`);
}

async function runAutomationsList() {
  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, rows } = await loadAutomationSummaries(env);
    console.log(`[ok] Loaded ${rows.length} automations.\n`);
    for (const row of rows) {
      console.log(
        `${row.entityId}  enabled=${row.state}  room=${row.room}  integration=${row.integration}  last_triggered=${row.lastTriggered}  name=${row.name}`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runAutomationGet(args: string[]) {
  const entityId = args[0];
  if (!entityId || entityId === "-h" || entityId === "--help") {
    printAutomationsUsage();
    if (!entityId || entityId.startsWith("-")) {
      return;
    }
  }

  if (!entityId || !isAutomationEntityId(entityId)) {
    console.error("[error] Provide an automation entity id like automation.my_rule.");
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, result } = await callHomeAssistant<{ config?: unknown }>(
      env.wsUrl,
      env.token,
      "automation/config",
      { entity_id: entityId },
    );
    console.log(`[ok] Automation config for ${entityId}.`);
    console.log("");
    console.log(toYaml(result?.config ?? {}));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runAutomationService(entityId: string, service: "turn_on" | "turn_off" | "trigger") {
  if (!entityId || !isAutomationEntityId(entityId)) {
    console.error("[error] Provide an automation entity id like automation.my_rule.");
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    await callHomeAssistant(
      env.wsUrl,
      env.token,
      "call_service",
      {
        domain: "automation",
        service,
        target: {
          entity_id: [entityId],
        },
      },
    );

    if (service === "trigger") {
      console.log(`[ok] Triggered ${entityId}.`);
      console.log("[info] Manual trigger uses no trigger id and no trigger data context.");
      return;
    }

    const action = service === "turn_on" ? "enabled" : "disabled";
    console.log(`[ok] ${action} ${entityId}.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runAutomationTrace(args: string[]) {
  const entityId = args[0];
  if (!entityId || entityId === "-h" || entityId === "--help") {
    printAutomationsUsage();
    return;
  }
  if (!isAutomationEntityId(entityId)) {
    console.error("[error] Provide an automation entity id like automation.my_rule.");
    process.exitCode = 1;
    return;
  }

  let requestedRunId: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--run-id") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --run-id.");
        process.exitCode = 1;
        return;
      }
      requestedRunId = value;
      index += 1;
      continue;
    }
    console.error(`[error] Unknown option for automation trace: ${arg}`);
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { result: automationConfig } = await callHomeAssistant<{ config?: { id?: string } }>(
      env.wsUrl,
      env.token,
      "automation/config",
      { entity_id: entityId },
    );

    const itemId = automationConfig?.config?.id;
    if (!itemId) {
      console.error(`[error] Could not resolve trace item id for ${entityId}.`);
      process.exitCode = 1;
      return;
    }

    const { result: runs } = await callHomeAssistant<
      Array<{ run_id?: string; state?: string; trigger?: string; timestamp?: { start?: string; finish?: string } }>
    >(env.wsUrl, env.token, "trace/list", {
      domain: "automation",
      item_id: itemId,
    });

    const runList = Array.isArray(runs) ? runs : [];
    if (runList.length === 0) {
      console.log(`[ok] No traces found for ${entityId}.`);
      return;
    }

    const runId = requestedRunId ?? runList[0]?.run_id;
    if (!runId) {
      console.error("[error] Trace run id is missing.");
      process.exitCode = 1;
      return;
    }

    const { result: trace } = await callHomeAssistant<Record<string, unknown>>(
      env.wsUrl,
      env.token,
      "trace/get",
      {
        domain: "automation",
        item_id: itemId,
        run_id: runId,
      },
    );

    console.log(`[ok] Trace for ${entityId} run_id=${runId}.`);
    console.log("");
    console.log(JSON.stringify(trace, null, 2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

function printServiceUsage() {
  console.log("Usage:");
  console.log(`  ${CLI_NAME} service list [--domain <domain>]`);
  console.log(
    `  ${CLI_NAME} service call <domain> <service> [--data <json>] [--entity-id <id>] [--device-id <id>] [--area-id <id>]`,
  );
}

async function runServiceList(args: string[]) {
  let domainFilter: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--domain") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --domain.");
        process.exitCode = 1;
        return;
      }
      domainFilter = value.toLowerCase();
      index += 1;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      printServiceUsage();
      return;
    }
    console.error(`[error] Unknown option for service list: ${arg}`);
    printServiceUsage();
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, result } = await callHomeAssistant<
      Record<string, Record<string, { name?: string; description?: string }>>
    >(env.wsUrl, env.token, "get_services");

    const domains = Object.entries(result ?? {})
      .filter(([domain]) => !domainFilter || domain === domainFilter)
      .sort((a, b) => a[0].localeCompare(b[0]));
    console.log(`[ok] Loaded ${domains.length} service domains.\n`);

    for (const [domain, services] of domains) {
      const names = Object.keys(services ?? {}).sort((a, b) => a.localeCompare(b));
      for (const service of names) {
        const description = services?.[service]?.description ?? services?.[service]?.name ?? "-";
        console.log(`${domain}.${service}  description=${description}`);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runServiceCall(args: string[]) {
  const domain = args[0];
  const service = args[1];
  if (!domain || !service || domain.startsWith("-") || service.startsWith("-")) {
    printServiceUsage();
    process.exitCode = 1;
    return;
  }

  let serviceData: Record<string, unknown> = {};
  let entityId: string | undefined;
  let deviceId: string | undefined;
  let areaId: string | undefined;

  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--data") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --data.");
        process.exitCode = 1;
        return;
      }
      try {
        const parsed = JSON.parse(value);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("must be a JSON object");
        }
        serviceData = parsed as Record<string, unknown>;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[error] Invalid --data JSON: ${message}`);
        process.exitCode = 1;
        return;
      }
      index += 1;
      continue;
    }
    if (arg === "--entity-id") {
      entityId = args[index + 1];
      if (!entityId) {
        console.error("[error] Missing value for --entity-id.");
        process.exitCode = 1;
        return;
      }
      index += 1;
      continue;
    }
    if (arg === "--device-id") {
      deviceId = args[index + 1];
      if (!deviceId) {
        console.error("[error] Missing value for --device-id.");
        process.exitCode = 1;
        return;
      }
      index += 1;
      continue;
    }
    if (arg === "--area-id") {
      areaId = args[index + 1];
      if (!areaId) {
        console.error("[error] Missing value for --area-id.");
        process.exitCode = 1;
        return;
      }
      index += 1;
      continue;
    }
    console.error(`[error] Unknown option for service call: ${arg}`);
    printServiceUsage();
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const target: Record<string, unknown> = {};
    if (entityId) {
      target.entity_id = [entityId];
    }
    if (deviceId) {
      target.device_id = [deviceId];
    }
    if (areaId) {
      target.area_id = [areaId];
    }

    await callHomeAssistant(
      env.wsUrl,
      env.token,
      "call_service",
      {
        domain,
        service,
        service_data: serviceData,
        ...(Object.keys(target).length > 0 ? { target } : {}),
      },
    );

    console.log(`[ok] Called service ${domain}.${service}.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

type HALovelaceView = {
  title?: string;
  path?: string;
  icon?: string;
  [key: string]: unknown;
};

type HALovelaceConfig = {
  views?: HALovelaceView[];
  [key: string]: unknown;
};

type HALovelaceDashboardRow = {
  id?: string;
  url_path?: string;
  title?: string;
  icon?: string;
  mode?: string;
  require_admin?: boolean;
  show_in_sidebar?: boolean;
};

function printViewUsage() {
  console.log("Usage:");
  console.log(`  ${CLI_NAME} view list [--dashboard <url_path>|--url-path <url_path>]`);
  console.log(`  ${CLI_NAME} view get <index|path|title> [--dashboard <url_path>|--url-path <url_path>]`);
  console.log(
    `  ${CLI_NAME} view update <index|path|title> [--dashboard <url_path>|--url-path <url_path>] [--title <title>] [--path <path>] [--icon <mdi:...>] [--clear-icon] [--json <json>]`,
  );
  console.log(
    `  ${CLI_NAME} view create [--dashboard <url_path>|--url-path <url_path>] --title <title> [--path <path>] [--icon <mdi:...>] [--index <n>] [--json <json>]`,
  );
  console.log(
    `  ${CLI_NAME} view delete <index|path|title> [--dashboard <url_path>|--url-path <url_path>] --yes`,
  );
}

function slugifyViewPath(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `view-${Date.now()}`;
}

async function loadViewConfig(
  env: { wsUrl: string; token: string },
  dashboardUrlPath?: string,
): Promise<{ haVersion?: string; config: HALovelaceConfig }> {
  const requestData = dashboardUrlPath
    ? { url_path: dashboardUrlPath, force: false }
    : { force: false };
  const { haVersion, result } = await callHomeAssistant<HALovelaceConfig>(
    env.wsUrl,
    env.token,
    "lovelace/config",
    requestData,
  );

  return {
    haVersion,
    config: result ?? {},
  };
}

function parseViewCommonArgs(args: string[]): { dashboard?: string; remaining: string[] } | null {
  const remaining: string[] = [];
  let dashboard: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      continue;
    }
    if (arg === "--dashboard" || arg === "--url-path") {
      const value = args[index + 1];
      if (!value) {
        console.error(`[error] Missing value for ${arg}.`);
        process.exitCode = 1;
        return null;
      }
      dashboard = value;
      index += 1;
      continue;
    }
    remaining.push(arg);
  }

  return { dashboard, remaining };
}

async function loadDashboardList(
  env: { wsUrl: string; token: string },
): Promise<{ haVersion?: string; rows: HALovelaceDashboardRow[] }> {
  const { haVersion, result } = await callHomeAssistant<HALovelaceDashboardRow[]>(
    env.wsUrl,
    env.token,
    "lovelace/dashboards/list",
  );

  return {
    haVersion,
    rows: Array.isArray(result) ? result : [],
  };
}

async function runDashboardList() {
  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, rows } = await loadDashboardList(env);
    console.log(`[ok] Loaded ${rows.length} dashboards.\n`);
    for (const row of rows) {
      console.log(
        `${row.url_path ?? "-"}  title=${row.title ?? "-"}  mode=${row.mode ?? "-"}  icon=${row.icon ?? "-"}`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

function printDashboardUsage() {
  console.log("Usage:");
  console.log(`  ${CLI_NAME} dashboard list`);
  console.log(`  ${CLI_NAME} dashboard get <url_path>`);
  console.log(
    `  ${CLI_NAME} dashboard update <url_path> [--title <title>] [--icon <mdi:...>] [--json <json>]`,
  );
  console.log(
    `  ${CLI_NAME} dashboard create <url_path> --title <title> [--icon <mdi:...>] [--require-admin] [--hide-sidebar]`,
  );
  console.log(`  ${CLI_NAME} dashboard delete <url_path|dashboard_id> --yes`);
}

async function runDashboardGet(args: string[]) {
  const urlPath = args[0];
  if (!urlPath || urlPath === "-h" || urlPath === "--help") {
    printDashboardUsage();
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, config } = await loadViewConfig(env, urlPath);
    console.log("");
    console.log(toYaml(config));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runDashboardUpdate(args: string[]) {
  const urlPath = args[0];
  if (!urlPath || urlPath === "-h" || urlPath === "--help") {
    printDashboardUsage();
    return;
  }

  let title: string | undefined;
  let icon: string | undefined;
  let jsonPatch: Record<string, unknown> = {};

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      continue;
    }

    if (arg === "--title") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --title.");
        process.exitCode = 1;
        return;
      }
      title = value;
      index += 1;
      continue;
    }

    if (arg === "--icon") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --icon.");
        process.exitCode = 1;
        return;
      }
      icon = value;
      index += 1;
      continue;
    }

    if (arg === "--json") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --json.");
        process.exitCode = 1;
        return;
      }

      try {
        const parsed = JSON.parse(value);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("must be a JSON object");
        }
        jsonPatch = parsed as Record<string, unknown>;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[error] Invalid --json payload: ${message}`);
        process.exitCode = 1;
        return;
      }
      index += 1;
      continue;
    }

    console.error(`[error] Unknown option for dashboard update: ${arg}`);
    printDashboardUsage();
    process.exitCode = 1;
    return;
  }

  if (!title && !icon && Object.keys(jsonPatch).length === 0) {
    console.error("[error] No dashboard updates specified.");
    printDashboardUsage();
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { config } = await loadViewConfig(env, urlPath);
    const updatedConfig: HALovelaceConfig = {
      ...config,
      ...jsonPatch,
      ...(title ? { title } : {}),
      ...(icon ? { icon } : {}),
    };

    await callHomeAssistant<null>(env.wsUrl, env.token, "lovelace/config/save", {
      url_path: urlPath,
      config: updatedConfig,
    });

    console.log(`[ok] Updated dashboard ${urlPath}.`);
    console.log("");
    console.log(toYaml(updatedConfig));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runDashboardCreate(args: string[]) {
  const urlPath = args[0];
  if (!urlPath || urlPath === "-h" || urlPath === "--help") {
    printDashboardUsage();
    return;
  }

  let title: string | undefined;
  let icon: string | undefined;
  let requireAdmin = false;
  let showInSidebar = true;

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      continue;
    }

    if (arg === "--title") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --title.");
        process.exitCode = 1;
        return;
      }
      title = value;
      index += 1;
      continue;
    }

    if (arg === "--icon") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --icon.");
        process.exitCode = 1;
        return;
      }
      icon = value;
      index += 1;
      continue;
    }

    if (arg === "--require-admin") {
      requireAdmin = true;
      continue;
    }

    if (arg === "--hide-sidebar") {
      showInSidebar = false;
      continue;
    }

    console.error(`[error] Unknown option for dashboard create: ${arg}`);
    printDashboardUsage();
    process.exitCode = 1;
    return;
  }

  if (!title) {
    console.error("[error] dashboard create requires --title.");
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { rows } = await loadDashboardList(env);
    if (rows.some((row) => row.url_path === urlPath)) {
      console.error(`[error] Dashboard already exists: ${urlPath}`);
      process.exitCode = 1;
      return;
    }

    const { result } = await callHomeAssistant<HALovelaceDashboardRow>(
      env.wsUrl,
      env.token,
      "lovelace/dashboards/create",
      {
        url_path: urlPath,
        title,
        ...(icon ? { icon } : {}),
        require_admin: requireAdmin,
        show_in_sidebar: showInSidebar,
      },
    );

    console.log(`[ok] Created dashboard ${urlPath}.`);
    console.log("");
    console.log(toYaml(result ?? {}));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runDashboardDelete(args: string[]) {
  const dashboardRef = args[0];
  if (!dashboardRef || dashboardRef === "-h" || dashboardRef === "--help") {
    printDashboardUsage();
    return;
  }

  let confirmDelete = false;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--yes") {
      confirmDelete = true;
      continue;
    }
    console.error(`[error] Unknown option for dashboard delete: ${arg}`);
    printDashboardUsage();
    process.exitCode = 1;
    return;
  }

  if (!confirmDelete) {
    console.error("[error] dashboard delete requires --yes to confirm deletion.");
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { rows } = await loadDashboardList(env);
    const dashboard =
      rows.find((row) => row.id === dashboardRef) ?? rows.find((row) => row.url_path === dashboardRef);
    if (!dashboard?.id) {
      console.error(`[error] Dashboard not found: ${dashboardRef}`);
      process.exitCode = 1;
      return;
    }

    await callHomeAssistant<null>(env.wsUrl, env.token, "lovelace/dashboards/delete", {
      dashboard_id: dashboard.id,
    });

    console.log(`[ok] Deleted dashboard ${dashboard.url_path ?? dashboard.id}.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

function resolveViewIndex(views: HALovelaceView[], viewRef: string): number {
  const asNumber = Number(viewRef);
  if (Number.isInteger(asNumber) && asNumber >= 0 && asNumber < views.length) {
    return asNumber;
  }

  const byPath = views.findIndex((view) => (view.path ?? "") === viewRef);
  if (byPath >= 0) {
    return byPath;
  }

  const byTitle = views.findIndex((view) => (view.title ?? "") === viewRef);
  if (byTitle >= 0) {
    return byTitle;
  }

  return -1;
}

async function runViewList(args: string[]) {
  if (args.includes("-h") || args.includes("--help")) {
    printViewUsage();
    return;
  }

  const parsed = parseViewCommonArgs(args);
  if (!parsed) {
    return;
  }
  if (parsed.remaining.length > 0) {
    console.error(`[error] Unknown option for view list: ${parsed.remaining[0]}`);
    printViewUsage();
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, config } = await loadViewConfig(env, parsed.dashboard);
    const views = Array.isArray(config.views) ? config.views : [];
    console.log(
      `[ok] Loaded ${views.length} views${parsed.dashboard ? ` for dashboard=${parsed.dashboard}` : ""}.\n`,
    );

    views.forEach((view, index) => {
      console.log(
        `${index}  path=${view.path ?? "-"}  title=${view.title ?? "-"}  icon=${view.icon ?? "-"}`,
      );
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runViewGet(args: string[]) {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    printViewUsage();
    return;
  }

  const parsed = parseViewCommonArgs(args.slice(1));
  if (!parsed) {
    return;
  }
  if (parsed.remaining.length > 0) {
    console.error(`[error] Unknown option for view get: ${parsed.remaining[0]}`);
    printViewUsage();
    process.exitCode = 1;
    return;
  }

  const viewRef = args[0]!;
  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, config } = await loadViewConfig(env, parsed.dashboard);
    const views = Array.isArray(config.views) ? config.views : [];
    const index = resolveViewIndex(views, viewRef);
    if (index < 0) {
      console.error(`[error] View not found: ${viewRef}`);
      process.exitCode = 1;
      return;
    }
    console.log(`[ok] View ${index}${parsed.dashboard ? ` dashboard=${parsed.dashboard}` : ""}.`);
    console.log("");
    console.log(toYaml(views[index]));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runViewUpdate(args: string[]) {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    printViewUsage();
    return;
  }

  const viewRef = args[0]!;
  const parsed = parseViewCommonArgs(args.slice(1));
  if (!parsed) {
    return;
  }

  let title: string | undefined;
  let path: string | undefined;
  let icon: string | undefined;
  let clearIcon = false;
  let jsonPatch: Record<string, unknown> = {};

  for (let index = 0; index < parsed.remaining.length; index += 1) {
    const arg = parsed.remaining[index];
    if (arg === "--title") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --title.");
        process.exitCode = 1;
        return;
      }
      title = value;
      index += 1;
      continue;
    }
    if (arg === "--path") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --path.");
        process.exitCode = 1;
        return;
      }
      path = value;
      index += 1;
      continue;
    }
    if (arg === "--icon") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --icon.");
        process.exitCode = 1;
        return;
      }
      icon = value;
      index += 1;
      continue;
    }
    if (arg === "--clear-icon") {
      clearIcon = true;
      continue;
    }
    if (arg === "--json") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --json.");
        process.exitCode = 1;
        return;
      }
      try {
        const parsedJson = JSON.parse(value);
        if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
          throw new Error("must be a JSON object");
        }
        jsonPatch = parsedJson as Record<string, unknown>;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[error] Invalid --json payload: ${message}`);
        process.exitCode = 1;
        return;
      }
      index += 1;
      continue;
    }

    console.error(`[error] Unknown option for view update: ${arg}`);
    printViewUsage();
    process.exitCode = 1;
    return;
  }

  if (!title && !path && !icon && !clearIcon && Object.keys(jsonPatch).length === 0) {
    console.error("[error] No view updates specified.");
    printViewUsage();
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { config } = await loadViewConfig(env, parsed.dashboard);
    const views = Array.isArray(config.views) ? config.views : [];
    const index = resolveViewIndex(views, viewRef);
    if (index < 0) {
      console.error(`[error] View not found: ${viewRef}`);
      process.exitCode = 1;
      return;
    }

    const current = views[index] ?? {};
    const updated: HALovelaceView = {
      ...current,
      ...jsonPatch,
      ...(title ? { title } : {}),
      ...(path ? { path } : {}),
      ...(icon ? { icon } : {}),
    };
    if (clearIcon) {
      delete updated.icon;
    }

    views[index] = updated;
    const requestData = parsed.dashboard ? { url_path: parsed.dashboard } : {};
    await callHomeAssistant<null>(env.wsUrl, env.token, "lovelace/config/save", {
      ...requestData,
      config: {
        ...config,
        views,
      },
    });

    console.log(`[ok] Updated view ${index}${parsed.dashboard ? ` dashboard=${parsed.dashboard}` : ""}.`);
    console.log("");
    console.log(toYaml(updated));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runViewCreate(args: string[]) {
  if (args.includes("-h") || args.includes("--help")) {
    printViewUsage();
    return;
  }

  const parsed = parseViewCommonArgs(args);
  if (!parsed) {
    return;
  }

  let title: string | undefined;
  let path: string | undefined;
  let icon: string | undefined;
  let insertIndex: number | undefined;
  let jsonPatch: Record<string, unknown> = {};

  for (let index = 0; index < parsed.remaining.length; index += 1) {
    const arg = parsed.remaining[index];
    if (!arg) {
      continue;
    }

    if (arg === "--title") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --title.");
        process.exitCode = 1;
        return;
      }
      title = value;
      index += 1;
      continue;
    }
    if (arg === "--path") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --path.");
        process.exitCode = 1;
        return;
      }
      path = value;
      index += 1;
      continue;
    }
    if (arg === "--icon") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --icon.");
        process.exitCode = 1;
        return;
      }
      icon = value;
      index += 1;
      continue;
    }
    if (arg === "--index") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --index.");
        process.exitCode = 1;
        return;
      }
      const parsedNumber = Number(value);
      if (!Number.isInteger(parsedNumber) || parsedNumber < 0) {
        console.error(`[error] --index expects a non-negative integer. Got: ${value}`);
        process.exitCode = 1;
        return;
      }
      insertIndex = parsedNumber;
      index += 1;
      continue;
    }
    if (arg === "--json") {
      const value = parsed.remaining[index + 1];
      if (!value) {
        console.error("[error] Missing value for --json.");
        process.exitCode = 1;
        return;
      }
      try {
        const parsedJson = JSON.parse(value);
        if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
          throw new Error("must be a JSON object");
        }
        jsonPatch = parsedJson as Record<string, unknown>;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[error] Invalid --json payload: ${message}`);
        process.exitCode = 1;
        return;
      }
      index += 1;
      continue;
    }

    console.error(`[error] Unknown option for view create: ${arg}`);
    printViewUsage();
    process.exitCode = 1;
    return;
  }

  const jsonTitle = typeof jsonPatch.title === "string" ? jsonPatch.title : undefined;
  const jsonPath = typeof jsonPatch.path === "string" ? jsonPatch.path : undefined;
  const finalTitle = title ?? jsonTitle;
  const finalPath = path ?? jsonPath ?? (finalTitle ? slugifyViewPath(finalTitle) : undefined);

  if (!finalTitle) {
    console.error("[error] view create requires --title or --json with title.");
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { config } = await loadViewConfig(env, parsed.dashboard);
    const views = Array.isArray(config.views) ? [...config.views] : [];

    if (finalPath && views.some((view) => view.path === finalPath)) {
      console.error(`[error] View path already exists: ${finalPath}`);
      process.exitCode = 1;
      return;
    }

    const createdView: HALovelaceView = {
      ...jsonPatch,
      title: finalTitle,
      ...(finalPath ? { path: finalPath } : {}),
      ...(icon ? { icon } : {}),
    };

    const targetIndex =
      insertIndex !== undefined ? Math.min(insertIndex, views.length) : views.length;
    views.splice(targetIndex, 0, createdView);

    const requestData = parsed.dashboard ? { url_path: parsed.dashboard } : {};
    await callHomeAssistant<null>(env.wsUrl, env.token, "lovelace/config/save", {
      ...requestData,
      config: {
        ...config,
        views,
      },
    });

    console.log(
      `[ok] Created view at index ${targetIndex}${parsed.dashboard ? ` dashboard=${parsed.dashboard}` : ""}.`,
    );
    console.log("");
    console.log(toYaml(createdView));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runViewDelete(args: string[]) {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    printViewUsage();
    return;
  }

  const viewRef = args[0]!;
  const parsed = parseViewCommonArgs(args.slice(1));
  if (!parsed) {
    return;
  }

  let confirmDelete = false;
  for (const arg of parsed.remaining) {
    if (arg === "--yes") {
      confirmDelete = true;
      continue;
    }
    console.error(`[error] Unknown option for view delete: ${arg}`);
    printViewUsage();
    process.exitCode = 1;
    return;
  }

  if (!confirmDelete) {
    console.error("[error] view delete requires --yes to confirm deletion.");
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { config } = await loadViewConfig(env, parsed.dashboard);
    const views = Array.isArray(config.views) ? [...config.views] : [];
    const index = resolveViewIndex(views, viewRef);
    if (index < 0) {
      console.error(`[error] View not found: ${viewRef}`);
      process.exitCode = 1;
      return;
    }

    const [deleted] = views.splice(index, 1);
    const requestData = parsed.dashboard ? { url_path: parsed.dashboard } : {};
    await callHomeAssistant<null>(env.wsUrl, env.token, "lovelace/config/save", {
      ...requestData,
      config: {
        ...config,
        views,
      },
    });

    console.log(`[ok] Deleted view ${index}${parsed.dashboard ? ` dashboard=${parsed.dashboard}` : ""}.`);
    console.log("");
    console.log(toYaml(deleted ?? {}));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

type LogbookRow = {
  when?: string;
  name?: string;
  entity_id?: string;
  message?: string;
  state?: string;
};

function printLogbookUsage() {
  console.log("Usage:");
  console.log(`  ${CLI_NAME} logbook [--entity-id <id>] [--hours <n>] [--limit <n>]`);
}

async function runLogbook(args: string[]) {
  let entityId: string | undefined;
  let hours = 24;
  let limit = 50;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--entity-id") {
      entityId = args[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--hours") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --hours.");
        process.exitCode = 1;
        return;
      }
      const parsed = parseNumericFlag(value, "--hours");
      if (!parsed) {
        return;
      }
      hours = parsed;
      index += 1;
      continue;
    }
    if (arg === "--limit") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --limit.");
        process.exitCode = 1;
        return;
      }
      const parsed = parseNumericFlag(value, "--limit");
      if (!parsed) {
        return;
      }
      limit = parsed;
      index += 1;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      printLogbookUsage();
      return;
    }
    console.error(`[error] Unknown option for logbook: ${arg}`);
    printLogbookUsage();
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  const since = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const path = `/api/logbook/${encodeURIComponent(since)}`;
  const query: Record<string, string> = {};
  if (entityId) {
    query.entity = entityId;
  }

  try {
    const rows = await callHomeAssistantRest<LogbookRow[]>(env.wsUrl, env.token, path, query);
    const visible = rows.slice(0, limit);
    console.log(`[ok] Loaded ${rows.length} logbook events (showing ${visible.length}).\n`);
    for (const row of visible) {
      const when = row.when ?? "-";
      const name = row.name ?? "-";
      const id = row.entity_id ?? "-";
      const message = row.message ?? row.state ?? "-";
      console.log(`${when}  ${id}  name=${name}  message=${message}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

function printHistoryUsage() {
  console.log("Usage:");
  console.log(`  ${CLI_NAME} history <entity_id> [--hours <n>] [--limit <n>]`);
}

type HAHistoryState = {
  entity_id?: string;
  state?: string;
  last_changed?: string;
  last_updated?: string;
};

async function runHistory(args: string[]) {
  const entityId = args[0];
  if (!entityId || entityId === "-h" || entityId === "--help") {
    printHistoryUsage();
    if (!entityId || entityId.startsWith("-")) {
      return;
    }
  }
  if (!entityId) {
    console.error("[error] Missing <entity_id> for history.");
    process.exitCode = 1;
    return;
  }

  let hours = 24;
  let limit = 100;

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--hours") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --hours.");
        process.exitCode = 1;
        return;
      }
      const parsed = parseNumericFlag(value, "--hours");
      if (!parsed) {
        return;
      }
      hours = parsed;
      index += 1;
      continue;
    }
    if (arg === "--limit") {
      const value = args[index + 1];
      if (!value) {
        console.error("[error] Missing value for --limit.");
        process.exitCode = 1;
        return;
      }
      const parsed = parseNumericFlag(value, "--limit");
      if (!parsed) {
        return;
      }
      limit = parsed;
      index += 1;
      continue;
    }
    console.error(`[error] Unknown option for history: ${arg}`);
    printHistoryUsage();
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  const since = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const path = `/api/history/period/${encodeURIComponent(since)}`;

  try {
    const response = await callHomeAssistantRest<HAHistoryState[][]>(env.wsUrl, env.token, path, {
      filter_entity_id: entityId,
    });

    const rows = (response[0] ?? []).slice(-limit);
    console.log(`[ok] Loaded ${response[0]?.length ?? 0} history states for ${entityId}.`);
    console.log(`[info] Showing ${rows.length} most recent points.\n`);

    for (const row of rows) {
      const changed = row.last_changed ?? row.last_updated ?? "-";
      console.log(`${changed}  state=${row.state ?? "-"}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runRoomsList() {
  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, result } = await callHomeAssistant<HAAreaRegistryRow[]>(
      env.wsUrl,
      env.token,
      "config/area_registry/list",
    );

    const rows = (Array.isArray(result) ? result : [])
      .filter((row) => row.area_id)
      .sort((a, b) => {
        const left = (a.name ?? a.area_id ?? "").toLowerCase();
        const right = (b.name ?? b.area_id ?? "").toLowerCase();
        return left.localeCompare(right);
      });
    console.log(`[ok] Loaded ${rows.length} rooms.\n`);

    for (const row of rows) {
      console.log(`${row.area_id ?? "-"}  name=${row.name ?? "-"}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runDevicesList() {
  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const [{ haVersion, result: deviceResult }, { result: areaResult }] = await Promise.all([
      callHomeAssistant<HADeviceRegistryRow[]>(env.wsUrl, env.token, "config/device_registry/list"),
      callHomeAssistant<HAAreaRegistryRow[]>(env.wsUrl, env.token, "config/area_registry/list"),
    ]);

    const areaRows = Array.isArray(areaResult) ? areaResult : [];
    const areaNameById = buildAreaNameById(areaRows);
    const rows = (Array.isArray(deviceResult) ? deviceResult : [])
      .filter((row) => row.id)
      .sort((a, b) => {
        const left = (a.name_by_user ?? a.name ?? a.id ?? "").toLowerCase();
        const right = (b.name_by_user ?? b.name ?? b.id ?? "").toLowerCase();
        return left.localeCompare(right);
      });
    console.log(`[ok] Loaded ${rows.length} devices.\n`);

    for (const row of rows) {
      const id = row.id ?? "-";
      const name = row.name_by_user ?? row.name ?? "-";
      const room = row.area_id ? areaNameById.get(row.area_id) ?? "-" : "-";
      const areaId = row.area_id ?? "-";
      const manufacturer = row.manufacturer ?? "-";
      const model = row.model ?? "-";
      const disabled = row.disabled_by ? ` disabled=${row.disabled_by}` : "";

      console.log(
        `${id}  name=${name}  room=${room}  area=${areaId}  manufacturer=${manufacturer}  model=${model}${disabled}`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

function printDeviceUsage() {
  console.log("Usage:");
  console.log(`  ${CLI_NAME} device list`);
  console.log(`  ${CLI_NAME} device get <device_id>`);
}

async function runDeviceGet(args: string[]) {
  const deviceId = args[0];
  if (!deviceId || deviceId === "-h" || deviceId === "--help") {
    printDeviceUsage();
    if (!deviceId || deviceId.startsWith("-")) {
      return;
    }
  }
  if (!deviceId) {
    console.error("[error] Missing <device_id> for device get.");
    process.exitCode = 1;
    return;
  }

  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const [{ haVersion, result: deviceResult }, { result: areaResult }, { result: entityResult }, { result: stateResult }] =
      await Promise.all([
        callHomeAssistant<HADeviceRegistryRow[]>(env.wsUrl, env.token, "config/device_registry/list"),
        callHomeAssistant<HAAreaRegistryRow[]>(env.wsUrl, env.token, "config/area_registry/list"),
        callHomeAssistant<HAEntityRegistryRow[]>(env.wsUrl, env.token, "config/entity_registry/list"),
        callHomeAssistant<HAStateRow[]>(env.wsUrl, env.token, "get_states"),
      ]);

    const devices = Array.isArray(deviceResult) ? deviceResult : [];
    const areas = Array.isArray(areaResult) ? areaResult : [];
    const entities = Array.isArray(entityResult) ? entityResult : [];
    const states = Array.isArray(stateResult) ? stateResult : [];

    const device = devices.find((row) => row.id === deviceId);
    if (!device) {
      console.error(`[error] Device not found: ${deviceId}`);
      process.exitCode = 1;
      return;
    }

    const areaNameById = buildAreaNameById(areas);
    const stateByEntityId = new Map<string, HAStateRow>();
    for (const row of states) {
      if (row.entity_id) {
        stateByEntityId.set(row.entity_id, row);
      }
    }

    const linkedEntities = entities
      .filter((row) => row.device_id === deviceId && row.entity_id)
      .sort((a, b) => (a.entity_id ?? "").localeCompare(b.entity_id ?? ""));

    const room = device.area_id ? areaNameById.get(device.area_id) ?? "-" : "-";
    console.log(`device_id=${deviceId}`);
    console.log(`name=${device.name_by_user ?? device.name ?? "-"}`);
    console.log(`room=${room}`);
    console.log(`area=${device.area_id ?? "-"}`);
    console.log(`manufacturer=${device.manufacturer ?? "-"}`);
    console.log(`model=${device.model ?? "-"}`);
    console.log(`disabled_by=${device.disabled_by ?? "-"}`);
    console.log(`entities_count=${linkedEntities.length}`);
    console.log("");
    for (const entity of linkedEntities) {
      const entityId = entity.entity_id ?? "-";
      const state = stateByEntityId.get(entityId)?.state ?? "-";
      const name = entity.name ?? entity.original_name ?? "-";
      const integration = entity.platform ?? "-";
      console.log(`${entityId}  state=${state}  name=${name}  integration=${integration}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runIntegrationsList() {
  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, result } = await callHomeAssistant<HAEntityRegistryRow[]>(
      env.wsUrl,
      env.token,
      "config/entity_registry/list",
    );

    const rows = Array.isArray(result) ? result : [];
    const counts = new Map<string, number>();
    for (const row of rows) {
      const domain = (row.platform ?? "").trim().toLowerCase();
      if (!domain) {
        continue;
      }
      counts.set(domain, (counts.get(domain) ?? 0) + 1);
    }

    const integrations = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    console.log(`[ok] Loaded ${integrations.length} integrations.\n`);

    for (const [domain, count] of integrations) {
      console.log(`${domain}  entities=${count}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

async function runIntegrationsStatus() {
  const env = readRequiredEnv();
  if (!env) {
    return;
  }

  try {
    const { haVersion, result } = await callHomeAssistant<HAConfigEntryRow[]>(
      env.wsUrl,
      env.token,
      "config_entries/get",
    );

    const rows = Array.isArray(result) ? result : [];
    const byDomain = new Map<
      string,
      { total: number; loaded: number; failed: number; disabled: number; states: Map<string, number> }
    >();

    for (const row of rows) {
      const domain = row.domain ?? "unknown";
      const state = row.state ?? "unknown";
      const group = byDomain.get(domain) ?? {
        total: 0,
        loaded: 0,
        failed: 0,
        disabled: 0,
        states: new Map<string, number>(),
      };

      group.total += 1;
      if (state === "loaded") {
        group.loaded += 1;
      }
      if (state === "failed_setup" || state === "setup_error") {
        group.failed += 1;
      }
      if (row.disabled_by) {
        group.disabled += 1;
      }
      group.states.set(state, (group.states.get(state) ?? 0) + 1);
      byDomain.set(domain, group);
    }

    const sorted = [...byDomain.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    console.log(`[ok] Loaded ${rows.length} config entries across ${sorted.length} domains.\n`);

    for (const [domain, stats] of sorted) {
      const statesSummary = [...stats.states.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([state, count]) => `${state}:${count}`)
        .join(",");
      console.log(
        `${domain}  entries=${stats.total}  loaded=${stats.loaded}  failed=${stats.failed}  disabled=${stats.disabled}  states=${statesSummary}`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[error] ${message}`);
    process.exitCode = 1;
  }
}

const [command, subcommand, ...restArgs] = Bun.argv.slice(2);

if (!command) {
  if (missingEnvVars().length === 0) {
    printHelp();
  } else {
    runDoctor();
  }
} else {
  switch (command) {
    case "doctor":
      runDoctor();
      break;
    case "ping":
      await runPing();
      break;
    case "entity":
      if (subcommand === "list") {
        await runEntitiesList(restArgs);
        break;
      }
      if (subcommand === "get") {
        await runEntityGet(restArgs);
        break;
      }
      if (subcommand === "update") {
        await runEntityUpdate(restArgs);
        break;
      }
      console.error(
        "[error] Unknown entity subcommand. Use `hass-cli entity list|get|update`.\n",
      );
      process.exitCode = 1;
      break;
    case "automation":
      if (subcommand === "list") {
        await runAutomationsList();
        break;
      }
      if (subcommand === "get") {
        await runAutomationGet(restArgs);
        break;
      }
      if (subcommand === "enable") {
        await runAutomationService(restArgs[0] ?? "", "turn_on");
        break;
      }
      if (subcommand === "disable") {
        await runAutomationService(restArgs[0] ?? "", "turn_off");
        break;
      }
      if (subcommand === "trigger") {
        await runAutomationService(restArgs[0] ?? "", "trigger");
        break;
      }
      if (subcommand === "trace") {
        await runAutomationTrace(restArgs);
        break;
      }
      console.error(
        "[error] Unknown automation subcommand. Use `hass-cli automation list|get|enable|disable|trigger|trace`.\n",
      );
      process.exitCode = 1;
      break;
    case "service":
      if (subcommand === "list") {
        await runServiceList(restArgs);
        break;
      }
      if (subcommand === "call") {
        await runServiceCall(restArgs);
        break;
      }
      console.error("[error] Unknown service subcommand. Use `hass-cli service list|call`.\n");
      process.exitCode = 1;
      break;
    case "dashboard":
      if (subcommand === "list") {
        await runDashboardList();
        break;
      }
      if (subcommand === "get") {
        await runDashboardGet(restArgs);
        break;
      }
      if (subcommand === "update") {
        await runDashboardUpdate(restArgs);
        break;
      }
      if (subcommand === "create") {
        await runDashboardCreate(restArgs);
        break;
      }
      if (subcommand === "delete") {
        await runDashboardDelete(restArgs);
        break;
      }
      console.error(
        "[error] Unknown dashboard subcommand. Use `hass-cli dashboard list|get|update|create|delete`.\n",
      );
      process.exitCode = 1;
      break;
    case "logbook":
      await runLogbook([subcommand, ...restArgs].filter(Boolean) as string[]);
      break;
    case "history":
      await runHistory([subcommand, ...restArgs].filter(Boolean) as string[]);
      break;
    case "room":
      if (subcommand === "list") {
        await runRoomsList();
        break;
      }
      console.error("[error] Unknown room subcommand. Use `hass-cli room list`.\n");
      process.exitCode = 1;
      break;
    case "device":
      if (subcommand === "list") {
        await runDevicesList();
        break;
      }
      if (subcommand === "get") {
        await runDeviceGet(restArgs);
        break;
      }
      console.error("[error] Unknown device subcommand. Use `hass-cli device list|get`.\n");
      process.exitCode = 1;
      break;
    case "integration":
      if (subcommand === "list") {
        await runIntegrationsList();
        break;
      }
      if (subcommand === "status") {
        await runIntegrationsStatus();
        break;
      }
      console.error("[error] Unknown integration subcommand. Use `hass-cli integration list|status`.\n");
      process.exitCode = 1;
      break;
    case "help":
    case "-h":
    case "--help":
      printHelp();
      break;
    default:
      console.error(`[error] Unknown command: ${command}\n`);
      printHelp();
      process.exitCode = 1;
  }
}
