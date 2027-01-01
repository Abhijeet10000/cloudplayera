/*
 * CloudPlayer public browser configuration.
 * These identifiers are visible in the browser by design; they are NOT secrets.
 * Never place an OAuth Client Secret, private key, or password in this file.
 */
window.CONFIG = Object.freeze({
  CLIENT_ID: "YOUR_GOOGLE_OAUTH_WEB_CLIENT_ID",
  API_KEY: "YOUR_GOOGLE_PICKER_API_KEY",
  PROJECT_NUMBER: "YOUR_GOOGLE_CLOUD_PROJECT_NUMBER",
  ALLOWED_EMAILS: [
    "YOUR_FIRST_GMAIL@gmail.com",
    "YOUR_SECOND_GMAIL@gmail.com"
  ],
  MOVIES_FOLDER_ID: "" // Optional. Leave blank to choose a folder after signing in.
});
