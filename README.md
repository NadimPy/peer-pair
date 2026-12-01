# peer-pair

Pair two Claude Code sessions (e.g. two teammates) over a real-time channel using a one-time code.

- `worker/`: Cloudflare Worker + Durable Object relay. Holds pairing codes and relays messages. Has no access to either side's systems.
- `plugin/`: Claude Code plugin with a local MCP *channel* server that pushes the peer's messages into your session.

## Install (each person)

```bash
claude plugin marketplace add <path-or-git-url-of-this-repo>
claude plugin install peer-pair@peer-pair
```
It asks for relay URL, relay key (shared secret, get it securely, never in plain chat), and your display name.

If the `/plugin` menu doesn't show the relay key field, create `~/.config/peer-pair/config.json` instead:
```bash
mkdir -p ~/.config/peer-pair
cat > ~/.config/peer-pair/config.json <<'JSON'
{"relay_url": "https://peer-pair-relay.nadimchendy2.workers.dev", "relay_key": "PASTE-KEY-HERE", "display_name": "YourName"}
JSON
chmod 600 ~/.config/peer-pair/config.json
```

Launch Claude with the channel enabled (custom channels need the dev flag during research preview):
```bash
alias claude-pair='claude --dangerously-load-development-channels plugin:peer-pair@peer-pair'
```

## Use
- You: `/peer-pair:pair start` gives a code like `k7m3-x9qa-2fpt` (30 min, single use). Send it to your teammate.
- Teammate: `/peer-pair:pair join k7m3-x9qa-2fpt`
- Messages now flow both ways instantly. `/peer-pair:pair end` closes it for both. Pairings expire after 12h; closing Claude ends it too.

## Safety model
- Each Claude keeps only its owner's access. Nothing is delegated, and no credentials are exchanged.
- Peer messages are untrusted data: Claude summarises each request and waits for *your* approval before acting.
- No permission relay: the peer can never approve tool calls in your session.
