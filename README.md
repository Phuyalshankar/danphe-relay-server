# Danphe Relay Server

Zero-dependency HTTP Signaling (`/reg`, `/tx`) & RFC 6455 WebSocket Binary Media Relay (`/media`) for Danphe Telecom WAN calls outside LAN.

## Deploy on Render.com (Free)
1. Push this folder to GitHub (`danphe-relay-server`).
2. Create a **New Web Service** on [Render.com](https://render.com) connected to this repo.
3. Build Command: *(leave blank)*
4. Start Command: `node server.js`
5. Health Check Path: `/health`
6. Copy the live URL (e.g. `https://danphe-relay-server.onrender.com`).
