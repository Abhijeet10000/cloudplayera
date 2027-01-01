# CloudPlayer — GitHub Pages Edition

A static, browser-only CloudPlayer build. It keeps the dark VLC-inspired interface, orange accent, responsive sidebar, aspect-ratio controls, custom HTML5 player, Continue Watching, Recently Added, Favourites, playback history, local resume positions, subtitles, fullscreen, playback speed, volume, casting where supported, ±10-second skip, keyboard shortcuts, and manual direct-video links.

## Project structure

```text
CloudPlayer-GitHub-Pages/
├── index.html       # App markup
├── styles.css       # Responsive dark theme and motion effects
├── app.js           # GIS login, Picker, Drive listing, player and local storage
├── config.js        # Public Google browser configuration
├── sw.js            # Browser-side Range streaming bridge
└── README.md
```

There is no Node.js build, Netlify configuration, Netlify Function, server-side secret, or server-side video proxy in this version.

## 1. Configure `config.js`

Replace the placeholders:

```js
window.CONFIG = Object.freeze({
  CLIENT_ID: "YOUR_GOOGLE_OAUTH_WEB_CLIENT_ID",
  API_KEY: "YOUR_GOOGLE_PICKER_API_KEY",
  PROJECT_NUMBER: "YOUR_GOOGLE_CLOUD_PROJECT_NUMBER",
  ALLOWED_EMAILS: [
    "first@gmail.com",
    "second@gmail.com"
  ],
  MOVIES_FOLDER_ID: ""
});
```

- `CLIENT_ID`: OAuth 2.0 Client ID for a **Web application**.
- `API_KEY`: browser API key used by Google Picker.
- `PROJECT_NUMBER`: numeric Google Cloud project number (not the project ID).
- `ALLOWED_EMAILS`: lower/upper case does not matter; add every permitted Google account.
- `MOVIES_FOLDER_ID`: optional folder ID. Leave blank to select a folder after signing in.

These are public browser values. **Never add an OAuth Client Secret, private key, or password.** Anyone can inspect a static site's JavaScript and configuration.

## 2. Google Cloud Console setup

Use the same Google Cloud project for Drive API, Picker API, OAuth client, and API key.

1. Create or select a project: <https://console.cloud.google.com/>
2. Enable Google Drive API: <https://console.cloud.google.com/apis/library/drive.googleapis.com>
3. Enable Google Picker API: <https://console.cloud.google.com/apis/library/picker.googleapis.com>
4. Configure OAuth consent / audience: <https://console.cloud.google.com/auth/audience>
   - Select **External** for ordinary consumer Gmail accounts.
   - While in **Testing**, add every account in `ALLOWED_EMAILS` as a test user.
   - Review Google's current verification requirements before making the app available broadly.
5. Create an OAuth client: <https://console.cloud.google.com/auth/clients>
   - Application type: **Web application**.
   - Under **Authorized JavaScript origins**, add the origin only (no repository path):

     ```text
     https://YOUR_USERNAME.github.io
     ```

   - For local testing, optionally add `http://localhost:8000`.
   - GIS token flow does not need an OAuth client secret or an authorization redirect URI for this app.
6. Create an API key: <https://console.cloud.google.com/apis/credentials>
   - Application restriction: **Websites / HTTP referrers**.
   - Add the GitHub Pages repository path:

     ```text
     https://YOUR_USERNAME.github.io/YOUR_REPOSITORY/*
     ```

   - Optionally add `http://localhost:8000/*` for local testing.
   - API restriction: restrict the key to **Google Picker API**.
7. Copy the numeric **Project number** from the project dashboard into `PROJECT_NUMBER`.
8. Copy the OAuth Client ID and API key into `config.js`.

The OAuth origin is the host origin (`https://YOUR_USERNAME.github.io`); the API key referrer includes the repository path. Do not put `/YOUR_REPOSITORY` in the OAuth JavaScript origin.

## 3. Deploy to GitHub Pages

1. Create or open a GitHub repository.
2. Put all six files in the repository root. `index.html` must be at the root of the published folder.
3. Edit `config.js` and commit the real public identifiers and authorised email addresses.
4. Open **Repository → Settings → Pages**.
5. Under **Build and deployment**, choose **Deploy from a branch**.
6. Select branch `main` and folder `/ (root)`, then Save.
7. Wait for GitHub Pages to publish the site. It will be:

   ```text
   https://YOUR_USERNAME.github.io/YOUR_REPOSITORY/
   ```

No build command, package installation, Node.js runtime, Netlify account, or server environment variable is needed. GitHub Pages serves the files as static assets.

## 4. Connect and use Google Drive

1. Open the GitHub Pages URL in a current browser.
2. Go to Settings and press **Sign in with Google**.
3. Choose one of the Gmail accounts in `ALLOWED_EMAILS` and grant the requested Drive read permission.
4. Press **Choose / Change Movies Folder**.
5. In Google Picker, navigate to the folder and select it. CloudPlayer lists video files in that folder.
6. Open subfolders from the folder browser above the Movies catalogue. Use **↑ Up** to return to the parent folder.
7. Put matching `.vtt` subtitle files beside movies using the same base filename, for example `Film.mp4` and `Film.vtt`.
8. Use **Refresh Movies** after adding or removing Drive files.

Supported extensions: `.mp4`, `.mkv`, `.webm`, `.mov`, `.m4v`. Actual playback depends on the browser and the video's codecs. Native HTML video playback is generally most reliable with MP4/H.264/AAC.

## 5. How static streaming works

- The page registers `sw.js` using a relative path and a scope limited to the repository directory, so project sites such as `/YOUR_REPOSITORY/` work.
- The video element requests a same-origin relative URL such as `./stream/DRIVE_FILE_ID`.
- The Service Worker intercepts that URL and requests `https://www.googleapis.com/drive/v3/files/FILE_ID?alt=media` directly from Google with the current OAuth access token.
- Any incoming HTTP `Range` header is forwarded to Drive. The upstream response body is passed through as a stream; it is not buffered into a full file, saved to a cache, or sent through a server.
- If the Service Worker has restarted, it asks the open page for the current token over a `MessageChannel`.
- If Drive returns HTTP 401, CloudPlayer displays **Reconnect / Refresh Session**. Click it to obtain a fresh short-lived token and resume the current movie where possible.

This is a browser-side request bridge, not a server-side proxy. The movie bytes travel from Google's servers to the viewer's browser. Google documents `alt=media` downloads and byte-range requests for blob files: <https://developers.google.com/workspace/drive/api/guides/manage-downloads>.

## 6. Important security and Google limitations

- **The email allowlist is client-side only.** `ALLOWED_EMAILS` prevents ordinary users of the UI from continuing with an unlisted account, but static JavaScript can be inspected or modified. It is not equivalent to a server-enforced security boundary. With no backend, CloudPlayer cannot securely enforce a private email allowlist. Actual access to movie files remains governed by Google's OAuth consent and the signed-in account's Drive permissions.
- The app requests `https://www.googleapis.com/auth/drive.readonly` because it needs to list folder contents and browse subfolders. This is a broad, sensitive/restricted Drive permission. Google may require app verification or additional review depending on audience and usage. Do not publish this broadly without reviewing Google's current Drive scope and OAuth policies.
- The Picker API key and OAuth Client ID are public identifiers, not secrets. Restrict the API key by website referrer and API.
- GIS access tokens are short-lived. The app keeps the token in memory and `sessionStorage` for the current browser tab session. It does not store a refresh token. A user gesture is required to reconnect after expiry.
- Playback history, favourites, selected folder, settings, and resume positions are stored in that browser's `localStorage`; they do not sync between devices and can be cleared by browser data cleanup.
- Browser/device support for Service Workers, CORS, Range requests, codecs, AirPlay/Cast, and fullscreen varies. Test the exact GitHub Pages deployment and target devices before relying on it.
- The Service Worker does not cache movie bytes. GitHub Pages hosts only the static app files; Google Drive supplies the movie stream.

## 7. Removing the old Netlify setup

After the GitHub Pages version is working, you can remove these from the repository:

- `netlify.toml`
- `netlify/functions/drive-session.mjs`
- `netlify/functions/drive-list.mjs`
- `netlify/functions/drive-stream.mjs`
- Any old `google-auth-callback` function or Netlify-specific redirects.

Do not keep old function URLs in the deployed frontend. The new `app.js` contains no `/.netlify/functions/` calls.

## Creator signature

Created by **Abhijeet Kate** — Independent Digital Projects.
