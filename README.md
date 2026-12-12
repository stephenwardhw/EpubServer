# Bookshelf

**Bookshelf** is a self-hosted personal e-book and audiobook server with a built-in web reader, multi-track audiobook player, OPDS 1.2 feed for mobile e-reader apps, automated watch-folder ingestion, and VPN-aware administration.

---

## Features

- **Multi-Format Library**: Supports `.epub`, `.pdf`, and audiobooks in `.m4b`, `.m4a`, `.mp3`, `.ogg`/`.oga`, `.opus`, `.flac`, `.aac`, `.wav`, plus multi-file audiobook `.zip` archives (such as LibriVox chapter bundles).
- **Online E-Book Reader**:
  - Built-in EPUB (`epub.js`) and PDF (`pdf.js`) readers with **Single Page** and **Two-Page Spread** layouts (defaulting to two-page spread on screens `>= 1024px`).
  - Page-flip animations, left/right page-edge click navigation, keyboard arrow shortcuts, table of contents, font/theme controls, and automatic **Continue Reading** progress sync for signed-in users.
- **Online Audiobook Player**:
  - Streams single-file audiobooks and extracted multi-track `.zip` chapter bundles with HTTP byte-range seeking, chapter navigation, playback speed controls (`0.75x`–`2x`), sleep timer, and saved playback position per user.
- **OPDS 1.2 Feed (`/opds`)**:
  - Compatible with Moon+ Reader, KOReader, Aldiko, and other OPDS clients, serving clean `Author - Title.<ext>` downloads over direct ticketed HTTP/HTTPS links.
- **Catalogue Organization & Cleanup**:
  - Top-row genre filter sorted by volume count with an overflow menu, format filter (`All`, `EPUB`, `PDF`, `Audio`), live search, series grouping with custom reading order (and online series auto-detection), selectable page sizes (`10`, `25`, `50`, `100`, `All`), inline genre reassignment, and a duplicate book detector with batch removal.
- **Background Watch Folder**:
  - Dedicated worker thread monitors the inbox folder, extracts metadata, covers, and ZIP audio bundles, organizes files into `library/catalogue/<Genre>/<Author>/`, and reconciles manual filesystem changes.
- **Public-Domain Discovery**:
  - Search and import free books from Project Gutenberg, Open Library, and LibriVox / Internet Archive directly from the Admin Console.
- **Security & Access Control**:
  - Cookie-based sessions, optional **Private Server** mode (admin-created accounts only), SMTP email verification for self-registration, Reader/Admin role separation (outside-VPN downloads require signing in), and configurable CIDR-based VPN enforcement for `/admin` and `/api/admin/*`.

---

## Requirements

- **Node.js** `20.x` or newer (`22.x` recommended; uses Node's built-in `node:sqlite` when running with SQLite)
- **npm** (or compatible package manager)
- **Database** (choose one):
  - **SQLite** (zero-config embedded database at `./data/library.db`, default when `DB_CLIENT=sqlite` or `DB_HOST` is unset)
  - **MySQL 8+ / MariaDB** (recommended for larger external database setups)
- **PM2** (optional, recommended for production daemon management)

---

## Installation

### 1. Clone and Install Dependencies

```bash
git clone <your-repository-url> folio-book-server
cd folio-book-server
npm install
```

### 2. Configure Environment Variables

Copy the example environment file and edit it for your environment:

```bash
cp .env.example .env
```

Key settings in `.env`:

| Variable | Default / Example | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port the server listens on (`0.0.0.0:PORT`). |
| `APP_URL` | `https://books.example.com` | Public base URL used in verification emails and external links. |
| `BUILD_VERSION` | `1.2.0` | Version shown in the UI and PM2 metadata (falls back to `package.json`). |
| `DB_CLIENT` | `mysql` or `sqlite` | Database driver. Uses embedded SQLite if set to `sqlite` (or if `DB_HOST` is blank). |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | `127.0.0.1`, `3306`, `folio`, `""`, `folio_library` | MySQL/MariaDB connection settings (created schema/tables automatically on boot). |
| `DB_SSL`, `DB_SSL_CA_PATH`, `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` | `false` | TLS / `caching_sha2_password` options for MySQL 8+. |
| `SQLITE_PATH` | `./data/library.db` | File path for the embedded SQLite database. |
| `LIBRARY_DIR` | `./library/catalogue` | Managed book storage organized by `<Genre>/<Author>/`. |
| `WATCH_DIR` | `./library/inbox` | Watch folder monitored for new book/audiobook drops. |
| `COVERS_DIR` | `./library/covers` | Extracted cover artwork directory. |
| `AUDIO_BUNDLES_DIR` | `./library/audio-bundles` | Extracted multi-track audiobook bundles (kept outside `LIBRARY_DIR`). |
| `SCAN_INTERVAL_MINUTES` | `5` | How often the watch-folder worker runs (minimum `1`). |
| `ADMIN_VPN_STRICT` | `false` | When `true`, blocks `/admin` and `/api/admin/*` outside `ADMIN_VPN_CIDRS`. |
| `ADMIN_VPN_CIDRS` | `127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10` | Comma-separated IP/CIDR ranges treated as local/VPN network. |
| `TRUST_PROXY` | `true` | Trust `X-Forwarded-*` headers when running behind Nginx, Caddy, or Cloudflare. |
| `PUBLIC_CATALOG_OPEN` | `true` | `true` lets guests browse the shelf; `false` requires sign-in for all catalog access. |
| `PRIVATE_SERVER` | `false` | `true` disables public self-registration; admins create all user accounts manually. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | `""`, `587`, `false` | Outbound SMTP settings for Reader email verification (and admin SMTP test). |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | `"true"` | Set `"false"` to skip TLS certificate/hostname matching (useful for local `127.0.0.1` or self-signed SMTP servers). |
| `SESSION_SECRET` | *(random at boot)* | Secret used to sign short-lived stream/download tickets (`>= 16` chars recommended in production so tickets survive restarts). |

> **SQLite vs MySQL Note:** `.env.example` defaults `DB_CLIENT="mysql"`. If you want to use embedded SQLite without installing MySQL, set `DB_CLIENT="sqlite"` in `.env`.

### 3. Build the Frontend

In production (`NODE_ENV=production`), Express serves the compiled Vite bundle from `./dist`:

```bash
npm run build
```

### 4. Start the Server

For local development (runs Express + Vite HMR/middleware):

```bash
npm run dev
```

For production (foreground test without PM2):

```bash
npm start
```

Open `http://localhost:3000` in your browser.

---

## How to Use

### First-Time Setup & User Roles

1. **Create the Initial Administrator**: On first launch when no active admin user exists, click **Sign In** and complete the **Initial Admin Setup** form. Once an admin account exists, initial setup permanently locks.
2. **Access Modes**:
   - **Open Public Shelf (`PUBLIC_CATALOG_OPEN=true`)**: Anyone can browse the catalog, and clients inside `ADMIN_VPN_CIDRS` can download directly. Requests from outside the local/VPN network must sign in with a **Reader** or **Admin** account to download or stream books.
   - **Closed Catalog (`PUBLIC_CATALOG_OPEN=false`)**: All browsing, reading, and downloading require signing in.
   - **Private Server (`PRIVATE_SERVER=true`)**: Hides self-registration on the login dialog so accounts are only provisioned by an Admin under **Admin Console -> Users**.
   - **Email Verification**: When `PRIVATE_SERVER=false` and SMTP is configured, new Reader sign-ups receive a verification email before activating their account.

### Adding Books & Audiobooks

From **Admin Console**:

- **Direct Upload (`Catalogue` tab)**: Click **Select Book / Audio** to upload `.epub`, `.pdf`, `.m4b`, `.m4a`, `.mp3`, `.ogg`, `.oga`, `.opus`, `.flac`, `.aac`, `.wav`, or multi-track audiobook `.zip` archives. Metadata, covers, and audio chapters are extracted automatically and enriched online when possible.
- **Watch Folder (`Watch Worker` tab)**: Drop files directly into `WATCH_DIR` (`./library/inbox`) on disk or click **Upload to Inbox**. The background worker scans every `SCAN_INTERVAL_MINUTES` (or on demand via **Scan Inbox Now**) and moves valid files into `LIBRARY_DIR`.
- **Internet Books (`Internet Search` tab)**: Search public-domain titles across Project Gutenberg, Open Library, and LibriVox / Archive.org and import them with one click.

> **ZIP Audiobooks:** Archives must contain supported audio files (`<= 1 GB` archive, `<= 500` tracks, `<= 500 MB` per track). Tracks are sorted in natural chapter order and streamed individually with range support while preserving the `.zip` archive for downloads.

### Managing the Catalogue

In **Admin Console**:

- **Catalogue Table**: Click any book title to launch it directly in the reader/player with your saved progress. Click a book's genre pill/field to reassign an existing genre or type a new one inline, or use the edit modal to adjust title, author, narrator, series name, series order, ISBN, year, and description.
- **Series & Ordering (`Series` tab)**: Auto-detect series metadata online or drag/reorder books in a series to control reading order.
- **Duplicate Detector (`Duplicates` tab)**: Scans for likely duplicate editions by normalized title/author or file properties and lets you keep the preferred copy and batch-delete extras (along with their files and extracted audio bundles).
- **Security & Settings (`Security` tab)**: Toggle strict VPN enforcement, public catalog access, private server mode, watch scan interval, and test SMTP email delivery.

### Reading, Listening, and E-Reader Apps (OPDS)

- **Web Library**: Browse by **Continue Reading**, **Series**, **Genre**, **Format** (`EPUB`, `PDF`, `Audio`), or search by title/author. Choose `10`, `25`, `50`, `100`, or `All` items per page.
- **Online Reader**: Click **Read** on any EPUB or PDF. Toggle **1 Page / 2 Pages** in the top bar, click the left/right edges of the page (or use arrow keys) to flip pages, and your reading position is saved automatically when signed in.
- **Online Audio Player**: Click **Listen** on any audiobook (including `.zip` bundles) to open the player with chapter list, seek bar, skip `-15s`/`+30s`, speed control, and sleep timer.
- **OPDS Feed**: Point Moon+ Reader or any OPDS 1.2 app to `https://<your-domain>/opds` (click **OPDS Feed** in the top navigation bar for the exact URL and setup instructions). Authenticate with your Reader/Admin username and password when outside the local VPN.

---

## Production Operation with PM2

The repository includes an `ecosystem.config.cjs` configured for production deployment:

- App name: `bookshelf` (displays `BUILD_VERSION` / `package.json` version in `pm2 list` `version` column)
- Entry script: `./server.mjs` (loads `./server.ts` via `tsx/esm/api` cleanly without `ts-node` warnings or wrapper child processes)
- Mode: `fork` with **`instances: 1`** (single instance is required so the background watch-folder worker thread, SQLite connections, and in-memory signed stream tickets stay consistent)
- Memory guard: `max_memory_restart: '512M'`
- Environment: Loads `PORT` and `BUILD_VERSION` from `.env` and sets `NODE_ENV=production`

### Install PM2

```bash
npm install -g pm2
```

### Build and Start

Always run `npm run build` before starting with PM2 so `./dist` exists and matches the current frontend code:

```bash
npm install
npm run build
pm2 start ecosystem.config.cjs
```

### Common PM2 Commands

```bash
# View process status, version column, uptime, CPU, and memory
pm2 list

# Stream combined stdout/stderr logs
pm2 logs bookshelf

# Show last 200 log lines without streaming
pm2 logs bookshelf --lines 200 --nostream

# Monitor live resource usage
pm2 monit

# Restart after changing .env or rebuilding ./dist
pm2 restart bookshelf --update-env

# Stop or remove from PM2 process list
pm2 stop bookshelf
pm2 delete bookshelf
```

### Updating an Existing PM2 Deployment

```bash
git pull
npm install
npm run build
pm2 restart bookshelf --update-env
```

### Auto-Start on System Reboot

Generate and register the OS startup service, then save the running process list:

```bash
pm2 startup
# Run the sudo command printed by `pm2 startup`, then save:
pm2 save
```

### Reverse Proxy Notes (Nginx / Caddy)

When placing Bookshelf behind a reverse proxy for HTTPS:

1. Keep `TRUST_PROXY="true"` and set `APP_URL="https://books.example.com"` in `.env`.
2. Forward real client IP headers (`X-Forwarded-For`, `X-Forwarded-Proto`) so `ADMIN_VPN_STRICT` and download access checks evaluate the client's IP rather than `127.0.0.1`.
3. Increase the proxy upload body limit (e.g., `client_max_body_size 2G;` in Nginx) if you upload large audiobooks or `.zip` bundles through the Admin Console (Express/Multer supports up to `2 GB` per upload).

---

## License

Bookshelf is licensed under the **GNU General Public License (GPL)**. See the [GNU General Public License](https://www.gnu.org/licenses/gpl-3.0.html) for full license terms and conditions.
