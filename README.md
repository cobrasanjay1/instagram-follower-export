# Follower Export

A Chrome extension (Manifest V3) to export the **followers** or **following** list of an Instagram account to **CSV** or **JSON** locally using your own logged-in browser session.

- Runs 100% locally — no data is sent to any external server.
- Built-in request pacing, automatic rate-limit cooldowns, and pause/continue/stop controls.
- Deduplicated resume across interruptions, paginated results table, filtering, export history, and snapshot comparison.

## Install / Load in Browser

Works on Google Chrome and Chromium-based browsers (Brave, Microsoft Edge, Arc, etc.).

1. **Download the repository**
   ```bash
   git clone https://github.com/cobrasanjay1/instagram-follower-export.git
   ```
   *(Or click **Code → Download ZIP** on GitHub and extract the archive.)*

2. **Open the Extensions page**
   - In Chrome, navigate to `chrome://extensions`
   - *(In Edge: `edge://extensions` · In Brave: `brave://extensions`)*

3. **Enable Developer mode**
   - Toggle **Developer mode** on in the top-right corner.

4. **Load the unpacked extension**
   - Click **Load unpacked**.
   - Select the cloned/extracted project folder (the root folder containing `manifest.json`).

5. **Start using it**
   - Log in to [instagram.com](https://www.instagram.com/) in the same browser.
   - Click the **Follower Export** icon in the browser toolbar (pin it from the puzzle-piece Extensions menu if hidden).
   - Enter a username, choose **FOLLOWERS** or **FOLLOWING**, and click **EXPORT**.

## Updating

If you pull new changes from GitHub:

```bash
git pull
```

Then open `chrome://extensions` and click the **Reload** (↻) icon on the **Follower Export** card.
