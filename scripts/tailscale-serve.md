# Private HTTPS with Tailscale Serve on Windows

Use this on the host when you can restart the app. Existing HTTP cookies do not move to a new hostname. Finish the current screening first and create a fresh room for the new address.

1. In the Tailscale admin console, open [DNS](https://login.tailscale.com/admin/dns), enable MagicDNS, then enable HTTPS certificates. Certificate transparency logs disclose the full machine DNS name. Pick a suitable machine name first.
2. In PowerShell, check `tailscale serve --help` and `tailscale serve status`. If another app already uses HTTPS port 443, leave its configuration intact and resolve that conflict before continuing.
3. Stop the app. In the existing `.env`, preserve the other settings and set the values below. Replace the example name with the host's full MagicDNS name from the Machines page.

```dotenv
HOST=127.0.0.1
PORT=3000
TRUST_PROXY=1
PUBLIC_URL=https://machine.tailnet.ts.net
```

4. Start the app with `npm start`. In a second PowerShell window run the following commands. The installed Windows CLI lists this background syntax.

```powershell
tailscale serve --bg 3000
tailscale serve status
```

Confirm the private HTTPS address matches `PUBLIC_URL` and points at `http://127.0.0.1:3000`. No inbound firewall rule for port 3000 is needed. Keep the app bound to loopback when trusting one proxy hop. Use Serve only. Do not enable public sharing.

## Check with the other viewer

Open `/healthz` and then the home page at that HTTPS address on a second authorized device. Create a room from HTTPS, click the ticket and paste the invite into the second browser. Join, check that both viewers appear as connected, then play, pause and seek from each side. Check the Secure flag in browser storage without copying the cookie value.

Express uses the nearest forwarded client address for rate limits. Tests cover two separate forwarded addresses. If the proxy omits X-Forwarded-For, viewers share the loopback limit. WebSocket upgrades accept the original Host or the forwarded host matching the configured public origin with proxy trust enabled.

Shared-node DNS and access still require a test with the actual partner. If the name fails, disable only the Serve listener you created with `tailscale serve --https=443 off`, verify status and restore the [private HTTP settings](../docs/TAILSCALE.md) including `TRUST_PROXY=0`. Restart the app and use the Tailscale IP invite.
