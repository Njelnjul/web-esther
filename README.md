# Esther Studio

Esther Studio is a public photography site with a private admin dashboard. Client galleries are read from Google Drive, and only albums marked **Publish** appear on the public Clients page. Photo originals stay in Drive; the site stores gallery metadata in Cloudflare D1.

## Pages

- `/` — public home page
- `/clients.html` — published client galleries
- `/admin.html` — password-protected gallery and Drive dashboard

## Online hosting

The site is designed for Cloudflare Workers and D1. GitHub stores the source code; Workers serves the public pages and runs the private Drive integration. Do not use GitHub Pages for this project because the Drive OAuth secret and admin API must stay on a server.

1. In Cloudflare, create a D1 database named `esther-studio`. In the database console, run the SQL in `migrations/0001_init.sql`.
2. Copy the database UUID into `database_id` in `wrangler.toml` in place of `REPLACE_AFTER_CREATING_D1`.
3. In Cloudflare Workers & Pages, create a Worker from the `Njelnjul/web-esther` GitHub repository. Use `npx wrangler deploy` as the deploy command and the repository root as the working directory.
4. Add these Worker variables in **Settings → Variables and Secrets**:
   - `GOOGLE_CLIENT_ID` — the OAuth web client ID
   - `GOOGLE_PROJECT_NUMBER` — the Google Cloud project number
   - `GOOGLE_PICKER_API_KEY` — the restricted Picker API key
5. Add these as **secrets** (not plain variables):
   - `GOOGLE_CLIENT_SECRET` — OAuth web client secret
   - `ADMIN_PASSWORD` — a new, unique admin password
   - `TOKEN_ENCRYPTION_KEY` — base64 encoding of 32 random bytes
6. In Google Cloud Console, add the Worker URL as an authorized JavaScript origin and add `https://YOUR-WORKER-URL/oauth2/callback` as an authorized redirect URI. Restrict the Picker API key to the Worker URL and Google Picker API.
7. Open `/admin.html`, sign in, connect the Google account that owns or can access the Drive folder, choose the parent client folder, then publish the client albums you want visible.

Create a strong encryption key with `openssl rand -base64 32`. Do not paste secrets into this repository or the public website. D1 stores gallery metadata and an encrypted OAuth token; photos remain in the Google Drive account and are streamed to viewers only for published albums.

## Local development

Use Cloudflare Wrangler with a private `.dev.vars` file based on `.dev.vars.example` and a local D1 database. Never commit `.dev.vars`, OAuth credentials, access tokens, or database data.
