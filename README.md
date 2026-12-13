<div align="center">
 <img src="public/logo.svg" alt="LinkCli" width="64" height="64">
 <h1>LinkCli</h1>
 <p>在手机和局域网里的任何设备上使用本机的 Claude Code。<br>
 基于 <a href="https://github.com/siteboon/claudecodeui">CloudCLI UI (https://github.com/siteboon/claudecodeui)</a> 修改：手机界面更紧凑、能看订阅限额、单文件部署、作为 Ubuntu 系统服务运行。<br>
 这是修改版，不是原版 CloudCLI UI，也不代表 Siteboon。</p>
</div>

<p align="center"><a href="README.upstream.md">原项目 README（English）</a></p>

---

## 这是什么

LinkCli 是一个网页界面，后台调用你本机装好并登录过的 `claude` 命令行程序：

```
手机 / 平板 / 其它电脑的浏览器 ──HTTP(S) + WebSocket──▶ LinkCli 服务 (:3001)
                                                         │  Claude Agent SDK
                                                         ▼
                                              本机的 claude CLI（你的订阅账号）
```

用的是你自己的 Claude Code 登录、项目和会话文件，网页上的对话和终端里 `claude --resume` 看到的是同一份记录。

## 和原版的区别

**手机界面**
- 顶栏只保留会话标题，标签页（聊天 / 终端 / 文件 / Git …）收进右侧的下拉按钮。
- 输入框左侧的工具收进一个「+」按钮：上传文件、命令、导出对话、清空上下文和输入。
- 发送 / 停止按钮和其它按钮一样大，减少误触；输入框上方那个多余的停止按钮去掉了。
- 侧栏菜单标题行有全屏按钮，菜单里能直接打开「快速设置」。

**订阅限额（仅 Claude）**
- 输入框上方显示 5 小时窗口的截止时间和用量，比如 `17:20 20%`，配色和 Claude Code 状态栏一致：比时间进度快是橙色，快一半以上是红色。
- 点开能看上下文、5 小时、7 天三项用量。数据来自 Claude 订阅账号；用 API key 登录时没有这些数据。

**对话**
- 回合进行中按回车，默认在下一次调用工具时把消息送进去（引导），不再排队到回合结束；排队发送仍可在发送菜单里选。

**部署**
- 默认监听所有网卡（`0.0.0.0`），局域网能直接访问；桌面版默认也开放局域网。
- 默认 HTTPS：自动生成本地 CA 和服务器证书，局域网设备导入一次 CA 就能用剪贴板、麦克风、安装为 PWA 这些需要安全连接的功能。其它机器用 http 访问会被跳转到 https；本机的 http 照常可用。不要 HTTPS 时加 `--http` 或设 `HTTPS=false`。
- 打成单个可执行文件（内置 Node.js），也可以做成 Ubuntu 的 `.deb` 系统服务。
- 一个卸载脚本，能把各种方式装的 LinkCli（以及原版 CloudCLI）清理干净。

## 安装

### Ubuntu / Debian：一步装好（推荐）

适用于 x86_64、glibc 2.28 以上（Ubuntu 20.04+、Debian 10+）。把 `linkcli-server_<版本>_amd64.deb` 和 `linkcli-install.sh` 放在同一目录：

```bash
sudo ./linkcli-install.sh
```

它先装 deb，再运行 `linkcli-setup`，逐项询问，最后打印能直接打开的网址：

| 步骤 | 选项 | 说明 |
|---|---|---|
| 运行用户 | `--user NAME`、`--home DIR` | 服务以这个普通用户运行（用它的 Claude 登录和项目）；不存在就创建 |
| PATH | `--no-path` 跳过 | 在该用户 `~/.bashrc` 开头加 `~/.local/bin`、`~/bin`，Shell 标签页的终端能直接找到 `claude` |
| Agent CLI | `--tools claude,codex,opencode` 或 `none` | 用官方安装脚本装到该用户的 `~/.local/bin`（默认 claude） |
| 端口、地址 | `--port N`、`--host ADDR` | 低于 1024（如 443）时自动给服务加绑定低端口的权限 |
| HTTPS 证书 | `--tls keep\|self\|acme-cf\|files` | `self` 本地 CA；`acme-cf` 用 acme.sh + Cloudflare DNS 签 Let's Encrypt（`--domain`，令牌放环境变量 `CF_Token`/`CF_Account_ID` 或 `--cf-env-file`）；`files` 用 `--cert-file`/`--key-file` |
| 防火墙 | `--no-firewall` 跳过 | ufw 开着时放行端口 |
| 网页登录 | `--admin NAME` | 立即创建网页账号（密码取 `LINKCLI_ADMIN_PASSWORD` 或现场输入）；不建则第一个打开页面的人创建 |

`--yes` 不提问、没给的取默认值；`--dry-run` 只打印要做的事。密码、令牌不走命令行参数（会出现在 `ps` 里）。之后想改端口、证书等，随时再跑 `sudo linkcli-setup`，只改你指定的项。

Claude 的登录（OAuth）没法在安装时完成：打开页面后到 Shell 标签页的终端里运行一次 `claude` 登录即可。

域名走 Cloudflare 代理（橙色云朵）时，只有 443、2053、2083、2087、2096、8443 这几个端口能通过；用别的端口就把该记录设成仅 DNS（灰色云朵）。

### 只装 deb

```bash
sudo apt install ./linkcli-server_<版本>_amd64.deb
```

用 `sudo` 安装时，会以执行 sudo 的那个用户启用并启动服务 `linkcli-server`，开机自启。浏览器打开 `https://<这台机器的 IP>:3001/linkcli/`（先按下面「HTTPS 证书」导入一次 CA），第一次进入时创建账号。这种方式要求该用户已经自己装好并登录过 `claude`。

服务以你本人的身份运行（不是 root，也不是单独的服务账号），因为它要用你的 Claude 登录和项目。运行用户记在 `/etc/systemd/system/linkcli-server.service.d/user.conf`（`User=<用户名>`），要换用户就改这个文件，再 `sudo systemctl daemon-reload && sudo systemctl restart linkcli-server`，或者直接 `sudo linkcli-setup --user <用户名>`。没有这个文件时服务不会启动，以免以 root 身份运行。

**deb 本身不会替你挑运行用户。** 它只用两处来源：升级前旧服务（`vlink-server`、`cloudcli-server`、`cloudcli@<用户>`）的运行用户，或者执行 `sudo` 的那个普通用户。两者都没有时——比如直接以 root 登录后 `apt install`，或者通过自动化工具安装——包照样装好，但服务不启用、不启动，安装输出会提示运行 `sudo linkcli-setup`。

常用命令：

```bash
systemctl status linkcli-server          # 状态
journalctl -u linkcli-server -f          # 日志
sudo systemctl restart linkcli-server    # 改完设置后重启
```

#### 从 vlink-server / cloudcli-server 升级

直接 `sudo apt install ./linkcli-server_<版本>_amd64.deb`：apt 会卸掉旧的 `vlink-server` 或 `cloudcli-server`，新服务沿用原来的运行用户，`/etc/default/vlink`（没有则 `/etc/default/cloudcli`）里生效的设置会追加到 `/etc/default/linkcli`（旧文件原样保留）。

数据目录换成了 `~/.linkcli`：新版第一次启动时把 `~/.vlink`（没有则 `~/.cloudcli`）整个复制过去（程序解压缓存 `runtime/` 除外），旧目录不动，确认没问题后可以自己删掉。证书也一起复制，已经导入过 CA 的设备不用重新导入；旧的 `/vlink-ca.crt`、`/cloudcli-ca.crt` 下载地址也还能用。

### 单个可执行文件

不想装包时，直接运行：

```bash
chmod +x linkcli-linux-x64
./linkcli-linux-x64 start               # 加 --port 3001、--http 等参数
```

第一次启动会把程序解压到 `~/.linkcli/runtime/`，之后启动直接复用。

### 从源码运行

```bash
npm ci
npm run build
npm run server            # 或 node dist-server/server/modules/cli/cli.js start
```

需要 Node.js 22。

## 配置

deb 服务的设置在 `/etc/default/linkcli`，每个用户也可以写在自己的 `~/.linkcli/.env`：

| 变量 | 说明 | 默认 |
|---|---|---|
| `SERVER_PORT` | 端口 | `3001` |
| `BASE_PATH` | 网页、API、WebSocket 所在的子路径，如 `https://<主机>:3001/linkcli/`。子路径以外的地址一律返回空 404（不透露这里跑着什么）。设为 `/` 改回从根路径访问 | `/linkcli` |
| `HOST` | 监听地址；`127.0.0.1` 只允许本机访问 | `0.0.0.0` |
| `HTTPS` | `false` 时只用 HTTP（同 `--http`） | `true` |
| `HTTPS_HOSTS` | 证书额外包含的域名或 IP，逗号分隔 | 自动包含本机名和所有网卡 IP |
| `HTTPS_CERT_FILE` / `HTTPS_KEY_FILE` | 改用你自己的证书（见下） | — |
| `CLAUDE_CLI_PATH` | `claude` 的完整路径（自动找不到时） | 从 PATH 找 |
| `DATABASE_PATH` | 账号数据库位置 | `~/.linkcli/auth.db` |
| `TERMINAL_AUTH` | Shell 页 Terminal 模式的登录方式：`os` 先输入系统密码（以 root 运行时用 `login` 输入用户名和密码，否则 `su` 到服务用户）；`none` 直接进入 shell | `os` |
| `SHELL_AGENT_MODE` | Shell 页 Claude/Codex/OpenCode 模式运行什么：`shared` 是与网页共用同一个会话的终端客户端（见下）；`native` 改回各家自己的 CLI（`claude --resume` 等，它有自己的一份对话，和网页同时用会分叉） | `shared` |
| `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS` | 权限确认/提问超过这么多毫秒没回答就拒绝；`0` 一直等 | `0`（一直等） |
| `LINKCLI_RUNNERS` | 远程执行机（runner），见下 | 不启用 |
| `LINKCLI_RUNNER_DEFAULT` | Claude 不指定时用哪台 runner | 第一台 |
| `LINKCLI_RUNNER_SSH_KEY` | 连接 runner 用的私钥 | ssh 默认 |
| `LINKCLI_CHAT_REPLAY_BUFFER_MB` | 每个运行中的对话最多缓存多少 MB 的实时事件，用于断线重连后补发；超出的旧事件改由重新拉历史补上。一般不用改 | `8` |
| `LINKCLI_SHELL_REPLAY_BUFFER_MB` | 每个 Shell/终端最多保留多少 MB 输出，重新打开时回放。一般不用改 | `1` |
| `LINKCLI_MAX_HEAP_MB` | 服务的 JS 堆上限（MB），让 V8 更早回收内存。只对 systemd 服务（deb 安装）生效，不影响它启动的 Claude 等程序。设得太小，服务内存真不够时会退出并被 systemd 重启，正在跑的对话会中断；先看 `GET /api/system/memory` 里的 `heapUsedMb` 再定，一般设为它的 2–3 倍 | 不限制 |

### 远程执行机（runner）

LinkCli 可以把编译、测试、运行交给另一台机器（runner）去做：Claude 在这里写代码，
调用 `remote_run` 工具时，LinkCli 先用 rsync 把项目同步过去，再通过 ssh 在那边执行命令，
把输出和退出码交回给 Claude。runner 上不用装 LinkCli 或任何 AI CLI。

**添加一台 runner（三步）：**

```sh
# 1. 在 LinkCli 服务器上：生成服务器的 runner 密钥（只生成一次），把 runner 写进 /etc/default/linkcli，
#    并生成一个要拷到 runner 上的目录。--root 是 runner 上开放给服务器读写的目录，默认 /projects
sudo linkcli-runner-kit --name homepc --host 100.64.0.156 [--root /projects]
scp -r linkcli-runner-homepc 你@100.64.0.156:

# 2. 在 runner 上（Ubuntu/Debian/Fedora 等 Linux）
sudo sh linkcli-runner-homepc/install.sh

# 3. 回到服务器
sudo systemctl restart linkcli-server
```

**一台机器、多个角色**（流水线里的编译、测试身份）：加 `--role`，每个角色一个独立的 runner 用户和工作目录，
在 LinkCli 里各是一台 runner（名字是 `名称-角色`）：

```sh
sudo linkcli-runner-kit --name homepc --host 100.64.0.156 --role builder --role tester
# → homepc-builder：用户 linkcli-builder，目录 /srv/linkcli/builder
#   homepc-tester ：用户 linkcli-tester， 目录 /srv/linkcli/tester
# 自定用户和目录：--role builder:build:/data/build
```

拷过去以后同样只运行一次 `install.sh`，它会依次装好每个用户。`/etc/default/linkcli` 里的条目写成
`homepc-builder:builder=linkcli-builder@100.64.0.156:/srv/linkcli/builder`（`名称:角色=...`；角色目前是
`builder` 或 `tester`，不写角色就是普通 runner）。不同用户的工作目录不能重叠，一个角色写不了另一个角色的文件。

**在页面上添加（不用 sudo、不用重启 LinkCli）**：builder 和 tester 各有一个安装脚本，在 runner 机器上以 root 运行。

1. 打开 LinkCli「设置 → Runner」，复制「服务端密钥」下面那两条命令（密钥已经填好；第一次打开时服务用户自己在
   `~/.linkcli/remote-run/runner_ed25519` 生成，`LINKCLI_RUNNER_SSH_KEY` 设了就用它）。
2. 把 LinkCli 服务器上 `/usr/share/linkcli/runner/` 里的四个文件拷到 runner：`install-builder.sh`、`install-tester.sh`、
   `linkcli-runner-role.sh`、`linkcli-runner-setup.sh`（放同一个目录）。
3. 在 runner 上运行：

   ```sh
   sudo sh install-builder.sh --key 'ssh-ed25519 AAAA... linkcli@server'   # 用户 linkcli-builder，目录 /srv/linkcli/builder
   sudo sh install-tester.sh  --key 'ssh-ed25519 AAAA... linkcli@server'   # 用户 linkcli-tester， 目录 /srv/linkcli/tester
   ```

   脚本建用户（无密码、无 sudo）、建工作目录、写授权密钥（`/etc/linkcli-runner/authorized_keys/<用户>`），再装沙箱、sshd 规则和防火墙
   （就是下面说的 `linkcli-runner-setup.sh install`）。地址默认取本机的 Tailscale IPv4，不是 Tailscale 就加 `--host 地址`；
   名字默认 `主机名-角色`（`--name` 可改）；`--` 后面的选项原样交给 setup，比如 `-- --block-lan 192.168.0.0/16`。
4. 每个脚本最后打印一行 `linkcli-runner:...`，同时存成 `linkcli-runner-<名字>.txt`。**要交给服务端的只有这一行（或这个文件）**，
   每个角色一份：在「设置 → Runner → 添加 runner」里粘贴或上传，点「检查」核对名字、角色、目录、地址（地址可改），再「添加 runner」。
   这一行里是名字、角色、用户、地址、工作目录和这台机器的 ssh 主机密钥，没有机密。LinkCli 把主机密钥写进
   `~/.linkcli/remote-run/known_hosts`（不再是首次连接时盲信），runner 存在 `~/.linkcli/remote-run/runners.json`，立即可用。
   页面添加的 runner 可以在同一页移除；`/etc/default/linkcli` 里的 runner 只能在那里改，名字也不能和它们重复。

反方向只有一样东西：服务端的**公钥**（第 1 步那条命令里的 `--key`）交给 runner。私钥一直留在 LinkCli 服务器上。

runner 上的 `install.sh` 会把它锁好，LinkCli 服务器只能做编译运行，看不到这台机器上的其他东西：

- **开放目录**（`--root`，默认 `/projects`）：服务器唯一能读写的目录，项目同步到这里、在这里运行。
  目录不存在就新建，归 runner 用户；已经存在（里面有你自己的文件）就不改属主，用 ACL 给 runner 用户读写权限
  （连同默认 ACL，以后新建的文件也能读写；`cp -p`、`tar` 这类保留原权限的操作产生的文件可能只读）。
  换目录或 `uninstall` 时会把这些 ACL 撤掉。要多开放几个目录，加 `--share /另一个目录`。
- 建专用用户（默认 `linkcli`）：锁定密码、不给 sudo、不加任何组；沙箱里的 HOME 是 `<开放目录>/.linkcli-home`，npm 等缓存不会散落在开放目录里。
- **沙箱**：该用户的登录 shell 换成一个包装程序，LinkCli 发来的每条命令（包括 rsync）都在 bubblewrap 沙箱里跑：
  只有开放目录可写；`/usr`、`/etc` 只读；`/home`、`/root`、开放目录以外的项目、`/var`、`/srv`、`/mnt` 等都不存在；
  `/etc` 里本用户能读到、看着像密码/私钥的文件会被遮住。不允许交互登录；沙箱起不来时命令直接失败，绝不会不带沙箱执行。
  Ubuntu 23.10+ 限制 user namespace，脚本只给它自己那份 bwrap 开权限（AppArmor），不放宽系统设置。
- **ssh**：只认 `linkcli-server.pub` 这把钥匙（放在 root 才能改的 `/etc/linkcli-runner/authorized_keys/`，任务改不了），
  两端都是 Tailscale 地址时还只认服务器的 Tailscale IP；禁止端口转发、代理、agent 转发和 TTY。只影响这个用户，其他用户的 sshd 设置不变。
- 装完自检：命令能跑、能写工作目录、看不到外面的文件、拒绝交互登录、DNS 正常、断开 ssh 后任务继续跑。
- 可选（加在 `install.sh` 后面）：`--block-lan 192.168.0.0/16` 不让任务访问局域网（外网照常）；
  `--hide-processes` 让任务看不到别的用户的进程；`--no-network` 完全断网（`npm install` 等会失败）；
  `--expose /opt/sdk` 额外只读开放某个目录（如 `/opt` 下的工具链）。
- `sudo sh linkcli-runner-setup.sh list` 列出这台机器上的 runner 用户；`audit [--user 用户]` 检查并列出仍可能暴露的东西
  （不指定就逐个检查）；`uninstall --user 用户` 撤销这个用户（保留工作目录），最后一个用户撤销时连共用的部分一起清掉。
  旧版本装的单用户 runner 照常工作，下次对它运行 install 时自动换成新的布局。
- 用 key 登录，不要给 runner 用户开 Tailscale SSH 的免密登录：它绕过上面的 sshd 规则（audit 会提示）。

- 每个项目同步到 `<目录>/<文件夹名>-<哈希>`。`.git`、`node_modules`、`.gitignore` 里的路径和文件树里设置的忽略规则不同步；
  runner 上这些路径里生成的东西（依赖、编译产物）会保留。
- 命令在 runner 上脱离 ssh 运行：网络断了任务照跑，连上后从断点继续取输出；runner 离线时任务排队，每 30 秒重试；LinkCli 重启后自动接上。
- 同一项目的任务依次执行。第一次连接时记下 runner 的主机密钥（`~/.linkcli/remote-run/known_hosts`），之后密钥变了会拒绝连接。
- Claude 的每次调用都要在页面上确认（和其他工具一样）；也可以调 `remote_job` 等待/查看、`remote_cancel` 取消。

### 终端与网页共用会话

会话的 Claude 进程由服务端持有，网页和终端都只是它的窗口：任何一边发的消息、Claude 的回复、权限确认和提问，两边同时看到，在哪边回答都行，不会分叉。

- **Shell 页的 Claude 模式**（Codex、OpenCode 同理）运行的就是这个终端客户端，打开的是当前会话；没有选会话时会在项目里新建一个。
- **SSH 或任何终端里**：`linkcli attach <会话 ID>`，或 `linkcli attach --project <项目路径>` 新建会话；先输入 LinkCli 的账号密码。会话 ID 在网页地址栏 `/session/` 后面。
- 回车发送；回合进行中再输入会插入到正在进行的回合里；`Ctrl-C` 停止回合，`Ctrl-D` 退出（只关这个窗口，会话不受影响）。
- 它是 LinkCli 自己的简洁界面，不是 Claude 的原生 TUI：斜杠命令、`/compact` 这类菜单要在网页里用。需要原生 TUI 时，在 Terminal 模式里自己运行 `claude --resume <ID>`，但那是另一份进程，不要和网页同时往同一个会话里发消息。

### HTTPS 证书

证书在第一次启动时生成在 `~/.linkcli/tls/`，也可以从 `https://<IP>:3001/linkcli/linkcli-ca.crt` 下载。把其中的 `ca.crt` 拷到每台要访问的设备上导入一次：

- **iPhone / iPad**：用 AirDrop 或邮件发过去，打开后安装描述文件，再到「设置 → 通用 → 关于本机 → 证书信任设置」里打开对它的完全信任。
- **Android**：设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书。
- **电脑**：导入系统或浏览器的「受信任的根证书颁发机构」。

`ca.key` 是 CA 私钥，不要外传。机器换了 IP 后，服务器证书会自动重新签发（一小时内生效，不用重启），CA 不变，设备不用重新导入。

### 用自己的证书（acme.sh、certbot 等）

有自己域名的证书时，设备不用导入任何东西。在 `/etc/default/linkcli` 或 `~/.linkcli/.env` 里写：

```bash
HTTPS_CERT_FILE=/home/me/.linkcli/tls/fullchain.pem   # 要带中间证书的 fullchain
HTTPS_KEY_FILE=/home/me/.linkcli/tls/privkey.pem
```

- 两个文件要让运行服务的那个用户能读。
- 证书续期后（包括从别的机器同步过来），服务一小时内自动换上新证书，不用重启；文件只写了一半、证书和私钥对不上时会继续用旧的，日志里有警告。
- 访问时要用证书上的域名（`https://linkcli.example.com:3001/linkcli/`），并让这个域名在局域网里解析到这台机器（路由器 DNS 或 hosts）；直接用 IP 访问会提示证书不匹配。
- 用自己的证书时，`/linkcli-ca.crt` 不再提供下载。

acme.sh 在别的机器上签发时，可以用它的 `--install-cert` 加 `--reloadcmd` 把新证书拷过来，比如：

```bash
acme.sh --install-cert -d linkcli.example.com \
  --fullchain-file /tmp/fullchain.pem --key-file /tmp/privkey.pem \
  --reloadcmd "scp /tmp/fullchain.pem /tmp/privkey.pem me@这台机器:~/.linkcli/tls/"
```

## 使用提示

- **同一个会话，同一时间只在一边用。** 网页每发一条消息，服务端会新起一个 `claude` 进程接着这个会话；它不会连到你终端里正在运行的那个 `claude`。两边同时用，对话历史会分叉。要换到终端，等网页上的回合结束后执行 `claude --resume` 选中这个会话；换回网页前，先退出终端里的 `claude`。
- **网页断线没关系。** 锁屏、切后台、网络抖动都不会中断正在进行的回合，重连后会补上漏掉的输出。
- **重启服务会中断正在进行的回合。** 重启前确认网页上没有在跑的任务；需要重启时，在终端或用 `systemctl` 重启，不要在网页的对话里让 Claude 去重启服务，它自己就运行在这个服务里。

## 卸载

```bash
bash scripts/uninstall.sh --dry-run     # 先看会删什么
bash scripts/uninstall.sh               # 确认后删除；-y 跳过确认
```

以安装 LinkCli 的那个用户运行，**不要加 sudo**，需要 root 的步骤脚本会自己调用 sudo。它会清理：

- 正在运行的服务进程、systemd / pm2 服务；
- npm 全局包（`linkcli`、原版的 `@cloudcli-ai/cloudcli` 和旧名 `@siteboon/claude-code-ui`）、单文件程序、deb 包、桌面版；
- 数据目录 `~/.linkcli`、`~/.cloudcli`、`~/.claude-code-ui`（加 `--keep-data` 保留）；
- LinkCli 加进 Claude / Codex / Cursor / OpenCode 配置里的浏览器 MCP 条目（改之前会备份原文件）。

它**不会**动 Claude Code、Codex 本身和它们的数据（`~/.claude`、`~/.codex`），也不会卸载 Node.js。源码目录用 `--source-dir <目录>` 一并删除。

只想卸掉 deb 包、保留数据：`sudo apt remove linkcli-server`。

## 构建

```bash
npm ci
npm run build                 # 前端 dist/ 和服务端 dist-server/
npm run build:sea             # 单文件程序 → release/sea/linkcli-linux-x64
bash scripts/deb/build.sh     # deb 包 → release/deb/linkcli-server_<版本>_amd64.deb
```

单文件程序只包含服务端实际用到的依赖和预编译的原生模块；`claude`、Codex 等 CLI 不打包进去。目前只做了 Linux x64。

## 许可证与致谢

- 本项目基于 **CloudCLI UI (https://github.com/siteboon/claudecodeui)**，© 2025-2026 Siteboon AI B.V. and contributors。
- 修改部分 © 2026 Bernard Rao (vectorlink.cc)。
- 整体以 [AGPL-3.0-or-later](LICENSE) 发布，包括原项目在 `LICENSE` 末尾按第 7 条附加的条款；版权与署名见 [NOTICE](NOTICE)。
- 源代码：<https://github.com/bernardrao/vlink-cli>。如果你把它作为网络服务提供给别人使用，需要按 AGPL 向使用者提供对应的源代码（应用的「设置 → 关于」里有源码链接）。
- "CloudCLI" 和 "Siteboon" 是原作者的名称，本项目不使用它们作推广。

感谢原作者和所有贡献者。

---

<p align="right">— Bernard Rao (vectorlink.cc)</p>
