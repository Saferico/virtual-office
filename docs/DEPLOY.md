# Deploying to one small server

A 2 vCPU / 2 GB VPS runs a normal company: the server only carries presence,
movement and signalling, because audio and video go peer to peer.

## 1. Server and firewall

```bash
# Ubuntu 22.04 or newer
sudo apt update && sudo apt install -y docker.io docker-compose-plugin ufw

sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 3478/tcp      # TURN
sudo ufw allow 3478/udp
sudo ufw allow 49160:49200/udp   # TURN relay range, must match TURN_MIN_PORT/TURN_MAX_PORT
sudo ufw enable
```

## 2. Get the code and configure

```bash
git clone https://github.com/YOUR-NAME/virtual-office.git
cd virtual-office
cp .env.example .env
```

Edit `.env`:

```
OFFICE_NAME=Your Company
OWNER_NAME=Your Name
PUBLIC_IP=203.0.113.10                  # the server's public address
TURN_URL=turn:203.0.113.10:3478         # what browsers use; use your domain if you have one
TURN_USERNAME=office
TURN_PASSWORD=<a long random string>
TURN_REALM=your-company
```

`TURN_URL` is what makes calls work between networks. Without it, two people on
the same office wifi will connect, and two people on different networks may not.

## 3. Start it

```bash
docker compose up -d --build
docker compose ps
curl -s localhost:8080/healthz
```

The app is on port 8080, coturn on 3478. `./data` holds accounts and the floor
plan; back it up and it survives a redeploy.

## 4. TLS in front of it

Webcams and microphones need a secure origin, so put the app behind Caddy:

```caddyfile
office.example.com {
    reverse_proxy localhost:8080
}
```

```bash
sudo apt install -y caddy
sudo systemctl reload caddy
```

Caddy gets a certificate automatically and forwards the WebSocket upgrade
without extra configuration. Visit `https://office.example.com`, sign in, and the
first account becomes the owner (unless `OWNER_NAME` is set).

## 5. Check the parts that matter

- `/healthz` reports how many people are online and which rooms have calls.
- Two browsers on two different networks should connect with video. If the tiles
  stay black while both are "connected", the TURN credentials or the UDP relay
  range are usually the problem: check `docker compose logs coturn`.
- Restart the app once and confirm the floor plan and accounts came back.

## Updating

```bash
git pull
docker compose up -d --build
```

## Notes

- The server is stateful in memory: restarting it drops everyone's connection and
  they reconnect on their own. Presence rebuilds as people come back.
- If you put the app behind a load balancer, sticky sessions are required: the
  WebSocket and the session token must reach the same process.
- Change `TURN_PASSWORD` from the default before the server is reachable from the
  internet.
