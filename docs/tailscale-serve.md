# Private Tailscale access

Workstreams is a powerful single-owner interface to local repositories and coding agents. It is local-only by default. To monitor and control your teams from your own iPhone while your Mac is awake, use authenticated HTTPS through [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve), not Funnel or a public tunnel. Workstreams still binds exclusively to `127.0.0.1`; Tailscale terminates HTTPS and connects to the loopback server.

## Set up the private network

1. Install [Tailscale for macOS](https://tailscale.com/download/mac) and [iOS](https://tailscale.com/download/ios). Sign in on both devices with your own account, preferably with MFA. Use a dedicated private tailnet; do not share the Mac node or expose the app to other people. Verify that the devices belong to the same account and record the actual owner login and the Mac's fully qualified MagicDNS name. The [Personal plan](https://tailscale.com/pricing) is for personal, non-commercial use; commercial use requires the appropriate paid plan.
2. Before enabling Serve, restrict the tailnet's access policy so only your specific iPhone can reach the Mac's TCP port 443 (and the Mac itself if needed). For a dedicated two-device tailnet, a single restrictive [grant](https://tailscale.com/docs/reference/syntax/grants) can use the actual Tailscale IPs:

   ```json
   {
     "grants": [
       {
         "src": ["<iphone-tailscale-ip>"],
         "dst": ["<mac-tailscale-ip>"],
         "ip": ["tcp:443"]
       }
     ]
   }
   ```

   This is an example for an otherwise empty personal tailnet, not a replacement policy for an existing network. Grants are additive: an existing broad grant or ACL may still allow other devices. Review the complete effective policy in the admin console and remove implicit access only when it is safe to do so. Do not enable Funnel.

## Enable Workstreams

When existing teams or native terminal sessions are idle, stop and restart the same Workstreams process with its existing port, data directory, and provider flags, adding these two environment variables:

```sh
WORKSTREAMS_TAILSCALE_ORIGIN='https://your-mac.your-tailnet.ts.net'
WORKSTREAMS_TAILSCALE_LOGIN='your-actual-tailscale-login@example.com'
export WORKSTREAMS_TAILSCALE_ORIGIN WORKSTREAMS_TAILSCALE_LOGIN
```

Use the exact full HTTPS origin from the Tailscale admin console or Serve output and the exact identity shown for your untagged owner account. Both values are required; the origin must be a canonical device name under `.ts.net` with no path, query, credentials, wildcard, or nonstandard port. Existing local URLs continue working. Do not change the Workstreams listener binding or expose its port through the router.

For a local instance on port 4320, start private Serve from the Mac:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:4320
tailscale serve status
```

Follow Tailscale's prompt to enable HTTPS certificates if necessary. The URL printed by Serve must exactly match `WORKSTREAMS_TAILSCALE_ORIGIN` before proceeding. Confirm the status says available **within your tailnet**, not the public internet. If you already use Serve or Funnel on port 443 for another app, do not overwrite that configuration. Public HTTPS certificate transparency logs may disclose the DNS name but not the private service's contents.

On your iPhone, connect Tailscale, disable Wi-Fi to verify access over cellular, and open the HTTPS URL in Safari. Review a harmless sample team and send an innocuous direction to verify reads/writes; check the native terminal only with a safely staged sample session. Add the URL to the Home Screen if desired. Browser requests and native WebSocket upgrades require the configured exact Host, HTTPS proxy and owner identity. Write requests additionally require the exact browser Origin and JSON body; standalone message ingress remains local-only. The authentication header comes from Tailscale Serve's documented proxy, which strips spoofed identity headers. This does not defend against a malicious process with access to the Mac itself: the local machine is already trusted by the app.

## Keep it available

Keep the Mac plugged in, lid open and connected to the internet. Run `caffeinate -is` in an open terminal (stop it with Control-C when done) or set macOS to prevent automatic sleeping on the power adapter. Keeping the screen on is not required. If the Mac sleeps, restarts, loses connectivity, or Tailscale disconnects, Workstreams is not accessible until both the server and Tailscale are running. A login-time launch agent can restart the local app after login, but do not store credentials in the launch agent or restart active native sessions.

To stop remote access, turn off the exact Serve endpoint (for this configuration, `tailscale serve --https=443 off` after checking its current status), then remove the two environment variables the next time Workstreams is safely restarted. Verify the iPhone can no longer connect. Do not reset unrelated Serve configurations.

See the [Serve CLI reference](https://tailscale.com/docs/reference/tailscale-cli/serve) and [tailnet security guidance](https://tailscale.com/docs/reference/best-practices/security).
