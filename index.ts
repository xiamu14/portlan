import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import * as p from "@clack/prompts";
import { $, chalk, fs } from "zx";

type Action = "start" | "stop" | "restart" | "list";
interface Service { name: string; port: number }
interface Config { interface: string; proxyPort: number; services: Service[] }
interface Route { hostname: string; port: number; pid: number }
interface StatusRow { proxy: string; target: string; local: string; route: string; status: string }

const ACTIONS: Action[] = ["start", "stop", "restart", "list"];

export function validateConfig(value: unknown): Config {
  const config = value as Config;
  if (!config || typeof config.interface !== "string" || !config.interface || !validPort(config.proxyPort) || !Array.isArray(config.services)) {
    throw new Error("services.json 配置无效：需要 interface、proxyPort 和 services。");
  }
  const names = new Set<string>();
  for (const service of config.services) {
    if (!service || typeof service.name !== "string" || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(service.name) || !validPort(service.port) || names.has(service.name)) {
      throw new Error("services.json 中的服务名称或端口无效，或服务名称重复。");
    }
    names.add(service.name);
  }
  return config;
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

async function request(port: number, host?: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      headers: host ? { Host: host } : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(2500),
    });
    return response.status < 500 && response.status !== 403;
  } catch {
    return false;
  }
}

async function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(1500);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
  });
}

async function run(...args: string[]): Promise<void> {
  const proc = await $`portless ${args}`.quiet().nothrow();
  if (proc.exitCode !== 0) {
    const detail = proc.stderr.trim() || proc.stdout.trim();
    throw new Error(detail ? `portless ${args.join(" ")} 执行失败：${detail}` : `portless ${args.join(" ")} 执行失败`);
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return (await fs.readFile(path, "utf8")).trim();
  } catch {
    return null;
  }
}

async function routes(dir: string): Promise<Route[]> {
  const routesPath = join(dir, "routes.json");
  if (!await fs.pathExists(routesPath)) return [];
  const data: unknown = await fs.readJson(routesPath);
  if (!Array.isArray(data)) throw new Error("Portless 路由文件格式无效。");
  return data as Route[];
}

async function managedProxy(dir: string, port: number): Promise<boolean> {
  const pid = await readText(join(dir, "proxy.pid"));
  const savedPort = await readText(join(dir, "proxy.port"));
  if (!pid || !/^\d+$/.test(pid) || Number(savedPort) !== port) return false;
  const proc = await $`ps -p ${pid} -o command=`.quiet().nothrow();
  return proc.exitCode === 0 && /portless.*proxy start/.test(proc.stdout);
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) {
    const code = ch.codePointAt(0) ?? 0;
    width += code >= 0x1100 && (
      code <= 0x115f || code === 0x2329 || code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      code >= 0x20000
    ) ? 2 : 1;
  }
  return width;
}

function padDisplay(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

function formatTable(rows: StatusRow[]): string {
  const header: StatusRow = {
    proxy: chalk.bold("Proxy 地址"),
    target: chalk.bold("目标端口"),
    local: chalk.bold("本地服务"),
    route: chalk.bold("路由绑定"),
    status: chalk.bold("代理状态"),
  };
  const all = [header, ...rows];
  const widths = {
    proxy: Math.max(...all.map((r) => displayWidth(r.proxy))),
    target: Math.max(...all.map((r) => displayWidth(r.target))),
    local: Math.max(...all.map((r) => displayWidth(r.local))),
    route: Math.max(...all.map((r) => displayWidth(r.route))),
    status: Math.max(...all.map((r) => displayWidth(r.status))),
  };
  const formatRow = (r: StatusRow) =>
    `${padDisplay(r.proxy, widths.proxy)}  ${padDisplay(r.target, widths.target)}  ${padDisplay(r.local, widths.local)}  ${padDisplay(r.route, widths.route)}  ${r.status}`;
  const divider = chalk.dim("-".repeat(widths.proxy + widths.target + widths.local + widths.route + widths.status + 8));
  return [formatRow(header), divider, ...rows.map(formatRow)].join("\n");
}

async function listProxies(config: Config, dir: string): Promise<void> {
  const spin = p.spinner();
  spin.start("正在检查代理与服务状态...");

  const running = await listening(config.proxyPort);
  const ours = running && await managedProxy(dir, config.proxyPort);
  const healthy = ours && await request(config.proxyPort, "portlan-health.local");
  const savedIp = await readText(join(dir, "proxy.lan"));
  const currentIp = networkInterfaces()[config.interface]?.find((item) => item.family === "IPv4" && !item.internal)?.address;

  const allRoutes = await routes(dir);
  const routeMap = new Map(allRoutes.map((route) => [route.hostname, route]));
  const configuredHostnames = new Set(config.services.map((service) => `${service.name}.local`));

  const serviceRows = await Promise.all(config.services.map(async (service) => {
    const hostname = `${service.name}.local`;
    const existing = routeMap.get(hostname);
    const matched = existing?.port === service.port;
    const [localOk, proxyOk] = await Promise.all([
      request(service.port),
      ours && healthy && matched ? request(config.proxyPort, hostname) : Promise.resolve(false),
    ]);
    const local = localOk ? chalk.green("运行中") : chalk.yellow("未启动");
    const route = !existing
      ? chalk.yellow("未绑定")
      : matched
        ? chalk.green("已绑定")
        : chalk.red(`冲突 (→ ${existing.port})`);
    const status = proxyOk
      ? chalk.green("可访问")
      : !ours
        ? chalk.yellow("代理未运行")
        : !healthy
          ? chalk.red("代理异常")
          : !existing
            ? chalk.yellow("未代理")
            : !matched
              ? chalk.red("路由冲突")
              : chalk.red("不可访问");
    return {
      proxy: `http://${hostname}:${config.proxyPort}`,
      target: `127.0.0.1:${service.port}`,
      local,
      route,
      status,
    };
  }));

  const extraRows = await Promise.all(
    allRoutes
      .filter((route) => !configuredHostnames.has(route.hostname))
      .map(async (route) => {
        const [localOk, proxyOk] = await Promise.all([
          request(route.port),
          ours && healthy ? request(config.proxyPort, route.hostname) : Promise.resolve(false),
        ]);
        const local = localOk ? chalk.green("运行中") : chalk.yellow("未启动");
        const status = proxyOk
          ? chalk.green("可访问")
          : !ours
            ? chalk.yellow("代理未运行")
            : !healthy
              ? chalk.red("代理异常")
              : chalk.red("不可访问");
        return {
          proxy: `http://${route.hostname}:${config.proxyPort}`,
          target: `127.0.0.1:${route.port}`,
          local,
          route: chalk.blue("已绑定 (未配置)"),
          status,
        };
      }),
  );

  let proxySummary: string;
  if (!running) {
    proxySummary = `Portless 代理：${chalk.yellow(`未运行（端口 ${config.proxyPort}）`)}`;
  } else if (!ours) {
    proxySummary = `Portless 代理：${chalk.red(`端口 ${config.proxyPort} 已被其他进程占用`)}`;
  } else if (healthy) {
    const ipChanged = currentIp && savedIp && currentIp !== savedIp
      ? chalk.yellow(`，当前 ${config.interface} IP 为 ${currentIp}`)
      : "";
    proxySummary = `Portless 代理：${chalk.green(`运行中（${savedIp ?? currentIp ?? "127.0.0.1"}:${config.proxyPort}）`)}${ipChanged}`;
  } else {
    proxySummary = `Portless 代理：${chalk.red(`异常（端口 ${config.proxyPort} 已监听但无响应）`)}`;
  }

  spin.stop(proxySummary);

  const rows = [...serviceRows, ...extraRows];
  if (rows.length === 0) {
    p.log.info("暂无配置的服务或路由。");
    return;
  }
  p.log.message(formatTable(rows));
}

async function resolveAction(): Promise<Action> {
  const arg = process.argv[2];
  if (arg) {
    if (ACTIONS.includes(arg as Action)) return arg as Action;
    throw new Error("用法：bun run start | stop | restart | list");
  }
  if (!process.stdout.isTTY) {
    throw new Error("用法：bun run start | stop | restart | list");
  }
  const selected = await p.select<Action>({
    message: "选择要执行的操作",
    options: [
      { value: "start", label: "start", hint: "启动代理并绑定服务" },
      { value: "stop", label: "stop", hint: "停止代理" },
      { value: "restart", label: "restart", hint: "检查并重启代理与服务绑定" },
      { value: "list", label: "list", hint: "列出所有 proxy 及状态" },
    ],
  });
  if (p.isCancel(selected)) {
    p.cancel("已取消");
    process.exit(0);
  }
  return selected;
}

async function main(): Promise<void> {
  p.intro(chalk.bold("Portlan"));
  const action = await resolveAction();
  const configPath = fileURLToPath(new URL("./services.json", import.meta.url));
  const config = validateConfig(await fs.readJson(configPath));
  const dir = process.env.PORTLESS_STATE_DIR || join(process.env.HOME || "", ".portless");

  if (action === "list") {
    await listProxies(config, dir);
    p.outro("完成");
    return;
  }

  const running = await listening(config.proxyPort);
  const ours = running && await managedProxy(dir, config.proxyPort);
  if (running && !ours) throw new Error(`端口 ${config.proxyPort} 已被其他进程占用，未对该进程做任何操作。`);

  const spin = p.spinner();

  if (action === "stop") {
    if (ours) {
      spin.start(`正在停止 Portless 代理（端口 ${config.proxyPort}）...`);
      await run("proxy", "stop", "-p", String(config.proxyPort));
      spin.stop("Portless 代理已停止。");
    } else {
      p.log.info("Portless 代理未运行。");
    }
    p.outro("完成");
    return;
  }

  const ip = networkInterfaces()[config.interface]?.find((item) => item.family === "IPv4" && !item.internal)?.address;
  if (!ip) throw new Error(`网络接口 ${config.interface} 没有 IPv4 地址，请检查 Wi-Fi 或 services.json。`);

  const previousIp = await readText(join(dir, "proxy.lan"));
  const healthy = ours && await request(config.proxyPort, "portlan-health.local");

  if (ours && (previousIp !== ip || !healthy)) {
    spin.start(previousIp !== ip ? `网络地址已变化：${previousIp ?? "未知"} → ${ip}，正在停止旧代理...` : "代理无响应，正在停止旧代理...");
    await run("proxy", "stop", "-p", String(config.proxyPort));
    spin.stop(`旧代理${chalk.yellow("已停止")}。`);
  }

  if (!ours || previousIp !== ip || !healthy) {
    spin.start(`正在启动 Portless 代理（${ip}:${config.proxyPort}）...`);
    await run("proxy", "start", "-p", String(config.proxyPort), "--no-tls", "--lan", "--ip", ip);
    spin.stop(`Portless 代理${chalk.green("已启动")}（${ip}:${config.proxyPort}）。`);
  } else {
    p.log.info(`Portless 代理${chalk.green("运行中")}（${ip}:${config.proxyPort}）。`);
  }

  const results: Array<{ order: number; log: () => void }> = [];

  for (const service of config.services) {
    const hostname = `${service.name}.local`;
    const url = `http://${hostname}:${config.proxyPort}`;
    if (!await request(service.port)) {
      results.push({
        order: 1,
        log: () => p.log.warn(`${hostname}（127.0.0.1:${service.port}）${chalk.yellow("未正确启动")}`),
      });
      continue;
    }
    const existing = (await routes(dir)).find((route) => route.hostname === hostname);
    if (existing && existing.port !== service.port) {
      results.push({
        order: 3,
        log: () => p.log.error(`${hostname}（127.0.0.1:${service.port}）${chalk.red("路由冲突")}（现有路由指向端口 ${existing.port}），请手动处理。`),
      });
      continue;
    }
    if (!existing) {
      spin.start(`正在绑定 ${hostname} → 127.0.0.1:${service.port}...`);
      await run("alias", service.name, String(service.port));
      spin.stop(`${chalk.green("已绑定")} ${hostname} → 127.0.0.1:${service.port}`);
    }
    if (await request(config.proxyPort, hostname)) {
      results.push({
        order: 0,
        log: () => p.log.success(`${url} ${chalk.green("可访问")}`),
      });
    } else {
      results.push({
        order: 2,
        log: () => p.log.warn(`${hostname}:${config.proxyPort} ${chalk.yellow("已绑定")}，但${chalk.red("代理访问失败")}`),
      });
    }
  }

  for (const item of results.sort((a, b) => a.order - b.order)) {
    item.log();
  }

  p.outro("完成");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    p.log.error(error instanceof Error ? error.message : String(error));
    p.outro(chalk.red("执行失败"));
    process.exitCode = 1;
  });
}
