# Private viewing over Tailscale

Install [Tailscale](https://tailscale.com/download) on both devices and sign in separately.
In [Machines](https://console.tailscale.com/admin/machines), use the host PC’s menu → Share → Copy invite link.
Send a single-use link privately and have your partner accept it. Machine sharing follows your access rules.
Limit shared users to TCP port 3000 on the host if you want them to reach only this app.

Run `tailscale ip -4` on the host. Replace the example address in both lines of the local `.env` file.

```dotenv
HOST=100.97.40.117
PORT=3000
PUBLIC_URL=http://100.97.40.117:3000
TRUST_PROXY=0
```

Restart with `npm start` while Tailscale is connected. If Windows Firewall blocks the connection,
run this once in administrator PowerShell with the server bound to the Tailscale address.

```powershell
New-NetFirewallRule -DisplayName "WatchTogether Tailscale" -Direction Inbound -Protocol TCP -LocalPort 3000 -RemoteAddress 100.64.0.0/10 -Action Allow
```

Have your partner run `tailscale ping 100.97.40.117` with your address. A reply via an IP and port
indicates a direct connection. Initial DERP replies can give way to a direct path. Persistent DERP
means traffic is relayed and high-bitrate movies may stall. Try local copies if needed.
Check `/healthz` from the other device, then create a room using the Tailscale URL and share its link and password.
On HTTP, copy the preselected link manually if the browser blocks clipboard access.
