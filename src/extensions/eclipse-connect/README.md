# Eclipse Connect — Browser Extension (Manifest V3)

Eclipse Connect is the companion extension for the Eclipse Music Player desktop application.

## Purpose
Enables secure, one-time YouTube Music session handoff from Google Chrome, Microsoft Edge, or Brave after you sign in with your regular system browser. Eclipse never embeds Google sign-in and never injects anti-detection scripts.

## Security & Privacy Architecture
- **Least Privilege**: Requests access only to `activeTab` (to read the local `/ytm-handoff` fragment when you click the icon), optional `cookies`, and `*://*.youtube.com/*` host access (no `.google.com` host permission).
- **Explicit Trigger**: Cookies are read only when you click **Connect to Eclipse**.
- **Ephemeral Loopback Pairing**: Sends filtered YouTube session cookies solely to `http://127.0.0.1:<port>/api/extension/pair` using a short-lived (300s), single-use 64-hex cryptographic nonce.
- **Zero Storage**: Cookies are never stored in `chrome.storage`, never written to disk, and never transmitted externally.

## Manual Installation Guide (Chrome / Edge / Brave)
1. In Eclipse, open **Settings > Integrations > YouTube Music**.
2. Click **Open Extension Folder** (or locate `dist/extension/eclipse-connect.zip` and extract it).
3. Open your browser's extensions page:
   - **Chrome**: `chrome://extensions`
   - **Edge**: `edge://extensions`
   - **Brave**: `brave://extensions`
4. Enable **Developer mode**.
5. Click **Load unpacked** and select the extracted `eclipse-connect` folder.
6. When connecting YouTube Music from Eclipse, sign in via the browser tab opened by Eclipse, then return to the `/ytm-handoff` tab and click the **Eclipse Connect** toolbar icon.
7. Click **Connect to Eclipse** to finish pairing.
