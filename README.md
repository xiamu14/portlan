# Portlan

基于 [Portless](https://github.com/vercel-labs/portless) 的局域网（LAN）代理与本地服务路由管理工具。用于统一管理 `.local` mDNS 域名绑定，让同一局域网下的手机、平板等设备无需记忆端口号即可访问本地开发服务。

## 功能特性

- **自动检测网卡 IP**：从指定网络接口（如 macOS 的 `en0`）读取当前 IPv4 地址，绕开 VPN 默认路由对自动检测的影响。
- **智能代理启停**：仅在代理未运行、网卡 IP 发生变化或代理无响应时启动或重启 Portless 代理，避免重复重启。
- **批量静态路由绑定**：根据配置文件检查本机服务端口的 HTTP 响应，自动为运行中的服务创建 `.local` 别名；遇到路由端口冲突时提示并跳过，不覆盖现有路由。
- **状态总览（`list`）**：一目了然地查看 Portless 代理状态、各配置服务及额外已注册路由的本地运行状态、绑定状态与代理可访问性。
- **安全边界**：不会停止本地项目服务，不会删除已有路由，也不会接管非 Portless 占用的端口。

## 环境要求

- [Bun](https://bun.sh/)
- 已全局安装 `portless`

## 安装与配置

1. 安装依赖：

```bash
bun install
```

2. 复制示例配置为 `services.json` 并按需修改（`services.json` 已被 `.gitignore` 忽略，不会提交到仓库）：

```bash
cp services.example.json services.json
```

`services.json` 配置说明：

```json
{
  "interface": "en0",
  "proxyPort": 1355,
  "services": [
    { "name": "example-app", "port": 3000 },
    { "name": "example-api", "port": 8080 }
  ]
}
```

- `interface`：用于获取局域网 IPv4 地址的网络接口名称（macOS Wi-Fi 通常为 `en0`）。
- `proxyPort`：Portless 代理监听端口。
- `services`：需要代理的本地服务列表，`name` 对应 `http://<name>.local:<proxyPort>`，`port` 为本机服务监听端口。

## 使用方式

先启动需要暴露到局域网的本地服务，然后在本目录执行：

```bash
# 启动代理并绑定所有可访问的服务路由
bun run start

# 查看代理状态以及所有 proxy 路由与本地服务状态
bun run list

# 检查并按需重启代理与服务绑定
bun run restart

# 仅停止 Portless 代理（不停止本地项目服务，也不删除路由）
bun run stop
```

也可以直接运行 `bun index.ts`，在交互式终端中通过菜单选择对应操作。

## 注意事项

- 服务健康检查通过向 `http://127.0.0.1:<port>/` 发送 HTTP GET 请求完成，返回状态码 `< 500` 且非 `403` 视为服务可用。
- 局域网内的其他设备需与当前主机处于同一网络，且支持 mDNS `.local` 域名解析。
