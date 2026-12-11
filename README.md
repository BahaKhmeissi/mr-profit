# Profit app

Private daily-profit dashboard for the Mauritania COD stores.

- `site/index.html` — the app (GitHub Pages). Shows only a lock screen until the password is entered.
- `scripts/sync.mjs` — runs every hour in GitHub Actions: pulls delivered orders from the GibShip API and ad spend from the Meta Marketing API, encrypts everything with `APP_PASSWORD` (AES-256-GCM, PBKDF2 200k) and publishes `data.enc.json`.
- `.github/workflows/sync.yml` — the hourly job + Pages deploy.

## Secrets (Settings → Secrets and variables → Actions)

| Secret | What |
|---|---|
| `APP_PASSWORD` | the password you type in the app (8+ characters) |
| `GIBSHIP_API_KEY` | GibShip → Settings → Intégrations → API → key with **Lire les commandes** only |
| `META_TOKEN` | Meta system-user token with `ads_read` |

Optional variables: `META_ACCOUNTS` (comma-separated ad account ids; default = every account the token can see), `SINCE` (first day, default 2026-10-01).

No key or data is stored in this repository in readable form.

## Adding a product

Edit `config/products.json`: add the SKU with its name, GibShip marketplace cost ($/unit) and listing id (the number in `MKP-<listing>-243106`), plus a campaign keyword under `campaigns`. Push — the next sync publishes it to every device.
