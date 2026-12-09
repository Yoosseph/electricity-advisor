# Business handoff: how to set up your own Electrosave

This guide takes you from nothing to your own running copy of Electrosave: the website where people ask
"when is electricity cheapest?" and get an answer based on real Swedish electricity prices and our price forecasts.

**You don't need to be a programmer.** Everything happens in a web browser: you create a few free accounts, copy and
paste some codes into the right boxes, and press a few buttons. Take it one step at a time and tick each step off.

- **Last updated:** 2026-12-09
- **Keep it current:** if a website's buttons have moved or a step changed, fix that step and add a line to the
  "Changes" table at the bottom.

---

## What you get

- **A chat website** where anyone can ask about electricity prices in Sweden's four price areas (SE1–SE4), by typing or
  by talking. Example: "When should I charge my car tonight?"
- **Fresh data every hour.** Prices, weather and electricity demand are collected automatically.
- **Price forecasts every day** for the next two days, made by several prediction models. Only the models that beat a
  simple "same as yesterday" guess are used.
- **A settings area** with charts, the data, model results and documentation.
- **A QR button** so people can open the site on their phone by scanning, without typing the address.

Once it's set up, **it runs by itself**. You don't need to do anything day to day.

## What it costs

| Service | What it's for | Cost |
|---|---|---|
| Cloudflare | Hosts the website and stores the data | Workers Paid plan, about **5 USD/month**. The free plan runs out of storage writes when the history is loaded |
| GitHub | Keeps the project and runs the automatic hourly and daily jobs | Free account. Automation minutes are limited per month; check usage after the first week (step 7) |
| ENTSO-E | European electricity-demand data | Free |
| NVIDIA | The AI that writes chat answers | Free key |
| OpenAI (optional) | Nicer voice, extra AI models in the chat | Free daily allowance on small models; can be skipped |
| Google Cloud (optional) | The "meaning check" for instant answers (see Optional extras) | Pay per use, with a free monthly allowance; can be skipped |

## Before you start: things you'll need

- A computer with a web browser, and about **one afternoon**. Loading the price history at the end runs on its own and
  can take a while longer.
- An email address for the accounts.
- **A safe place to keep codes**, like a password manager or a private note. You'll collect about 8 codes ("keys" and
  "tokens"). Treat them like passwords: never post them or send them in an email.

The codes you'll collect, so you can tick them off:

| # | Name to use | Where it comes from |
|---|---|---|
| 1 | `ENTSOE_API_KEY` | ENTSO-E (step 1) |
| 2 | `NVIDIA_API_KEY` | NVIDIA (step 1) |
| 3 | `OPENAI_API_KEY` (optional) | OpenAI (step 1) |
| 4 | `INGEST_TOKEN` | You make it up (step 3) |
| 5 | `GITHUB_TOKEN` | GitHub (step 3) |
| 6 | `CLOUDFLARE_API_TOKEN` | Cloudflare (step 4) |
| 7 | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare (step 4) |
| 8 | `SITE_URL` | Your website address (step 4) |

**Type the names exactly as written** (capital letters and underscores included). The system looks them up by name.

---

## Step 1: Create the outside accounts

1. **ENTSO-E** (electricity-demand data)
   - Register at https://transparency.entsoe.eu (Login → Register).
   - Send an email to **transparency@entsoe.eu** with the subject **"Restful API access"**, saying you'd like API access
     for the email you registered with. Approval usually takes a few working days, so do this first.
   - Once approved: log in → My Account Settings → **Generate a new token**. Save it as `ENTSOE_API_KEY`.
2. **NVIDIA** (the chat's AI)
   - Go to https://build.nvidia.com, sign in, and choose **Get API Key**. Save it as `NVIDIA_API_KEY`.
3. **OpenAI** (optional: voice and extra AI models)
   - Go to https://platform.openai.com → API keys → **Create new secret key**. Save it as `OPENAI_API_KEY`.
   - You can skip this. The chat and voice still work, with a simpler voice.

## Step 2: Get your own copy of the project

1. Create a free account at https://github.com if you don't have one.
2. Open the project at https://github.com/Yoosseph/electricity-advisor and press **Fork** (top right). That makes your own copy.
3. In your copy, open the **Actions** tab and press **"I understand my workflows, go ahead and enable them"**.
   (These "workflows" are the automatic jobs.)

## Step 3: Make two codes

1. **`INGEST_TOKEN`:** make up a long random password (at least 30 letters and digits, e.g. from your password
   manager's generator). It lets your automatic jobs send data to your website.
2. **`GITHUB_TOKEN`:** lets your website start the automatic jobs on time.
   - On GitHub: your picture (top right) → **Settings** → **Developer settings** → **Personal access tokens** →
     **Fine-grained tokens** → **Generate new token**.
   - Name it "electrosave". Under expiration, pick the longest option and **write the date in your calendar**: on that
     date the jobs stop until you make a new token.
   - Under **Repository access**, choose **Only select repositories** and pick your copy.
   - Under **Permissions → Actions**, choose **Read and write**.
   - Press **Generate token** and save it.

## Step 4: Set up Cloudflare (the website and its storage)

1. Create an account at https://dash.cloudflare.com.
2. **Choose the paid plan:** Workers & Pages → Plans → **Workers Paid**.
3. **Choose your website name:** the first time you open Workers & Pages, Cloudflare asks for a "subdomain". Your
   address becomes `https://electricity-advisor.<your-subdomain>.workers.dev`. Save that full address as `SITE_URL`.
4. **Create the database:**
   - Go to **Storage & Databases → D1 → Create**. Name it exactly `electricity-advisor`.
   - On the database's page, copy its **Database ID** and keep it for step 5.
   - Open the database's **Console**. In your GitHub copy, open the file `worker/schema.sql`, copy all of its text,
     paste it into the console and press **Execute**. If the console complains, paste one block at a time (each block
     ends with a `;`).
5. **Create the website slot:**
   - Go to **Workers & Pages → Create → Start with Hello World**. Name it exactly `electricity-advisor` and press
     **Deploy**. It shows "Hello World" for now; the real site replaces it in step 6.
   - Open it → **Settings → Variables and Secrets → Add**, and add each of these as type **Secret**, with the
     value you saved:
     - `INGEST_TOKEN`
     - `GITHUB_TOKEN`
     - `NVIDIA_API_KEY`
     - `OPENAI_API_KEY` (only if you made one)
6. **Make a key for GitHub to update your website:**
   - Your profile (top right) → **My Profile → API Tokens → Create Token** → template **"Edit Cloudflare Workers"**.
   - Add one more permission: **Account → Workers AI → Edit**. Then **Continue → Create Token**.
     Save it as `CLOUDFLARE_API_TOKEN`.
   - Your **Account ID** is on the Workers & Pages overview page (right side). Save it as `CLOUDFLARE_ACCOUNT_ID`.

## Step 5: Connect GitHub to Cloudflare

1. **Store the codes in your GitHub copy:** go to **Settings → Secrets and variables → Actions → New repository secret**
   and add each of these (name exactly as written, value from your notes):
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
   - `SITE_URL`
   - `INGEST_TOKEN` (the same value as in Cloudflare)
   - `ENTSOE_API_KEY`
   - `NVIDIA_API_KEY`
2. **Point the project at your accounts.** Do this last, because saving it starts your first launch:
   - In your copy, open the file `worker/wrangler.toml` and press the **pencil icon** to edit.
   - Replace the long code after `database_id =` with **your** Database ID (keep the quotes).
   - Replace `Yoosseph/electricity-advisor` after `GITHUB_REPO =` with **your-github-name/your-copy-name**.
   - Press **Commit changes** (you can commit directly to `main`).

## Step 6: Launch

1. Open the **Actions** tab. A job called **deploy** has started because of your edit. Wait for the green tick
   (a few minutes).
   - Green: your site is live at your `SITE_URL`.
   - Red: see "If something goes wrong" below. Your site isn't harmed; a failed launch never replaces a working site.
   - If it didn't start by itself: click **deploy → Run workflow → Run workflow**.
2. **Load the price history:** Actions → **ingest** → **Run workflow**. Type `2022-11-01` in the "Backfill from" box,
   leave zone as `all`, and press **Run workflow**. This can take a while; let it finish.
3. **Let the models prove themselves:** a model's forecasts are only used after it has been scored once. Run each of
   these with **task = evaluate**, one after the other: **model-baseline**, then **model-xgboost**, then
   **model-chronos**.

From now on everything runs by itself: new data every hour, new forecasts every afternoon (about 14:45 Swedish time
in winter).

## Step 7: Check that it works

- Open your `SITE_URL`. Ask "When is electricity cheapest today?" You should get an answer with times and prices.
- Press **QR**: scan the code with your phone and the site should open.
- Open the gear (Settings) → **Model results**: the models you ran in step 6 should be listed.
- After a week, check GitHub (your picture → **Settings → Billing**) for how many automation minutes are used, and
  Cloudflare's **Billing** page for costs.

## Optional extras

| Extra | What it adds | Who can do it |
|---|---|---|
| Your own web address (e.g. electrosave.se) | A nicer address. The QR code follows it automatically | Anyone: buy the name, then in Cloudflare add it under the Worker's **Settings → Domains & Routes** |
| Weather history for the best model (Chronos-2 V4) | Its forecasts two days ahead in SE3/SE4 | Needs a technical person once, about 15 minutes (see the README, "Setup") |
| Meaning check for instant answers ("cross-encoder") | Fewer wrong instant answers to tricky questions like "when should I **not** charge?" | Technical (Google Cloud). The chat works fine without it. Note: its training data allows non-commercial use only |

## If something goes wrong

| What you see | What to do |
|---|---|
| The **deploy** job is red at "Preflight" | A code is missing or misspelled. Compare every name in steps 4–5 letter by letter |
| The **deploy** job is red at "Deploy" | `CLOUDFLARE_API_TOKEN` is missing the Workers AI permission, or the Database ID in `wrangler.toml` is wrong |
| The site loads but the chat says it can't answer | `NVIDIA_API_KEY` is missing in Cloudflare (step 4.5), or no data has been loaded yet (step 6.2) |
| No new prices after a day | `GITHUB_TOKEN` expired or lacks "Actions: Read and write". Make a new one (step 3.2) and replace it in Cloudflare |
| The **ingest** job is red | The ENTSO-E key isn't approved yet, or it's misspelled in GitHub |
| You get emails from GitHub about failed jobs | One failed hour is normal (a source was slow). Many in a row: check the table above |

Still stuck? Send us the name of the red job and a screenshot of the red step.

## Words used in this guide

- **Account / key / token:** codes that work like passwords between services. Keep them private.
- **Secret:** a box in GitHub or Cloudflare where a code is stored so it can be used but never shown again.
- **Workflow / job:** an automatic task that GitHub runs, like "collect today's prices".
- **Deploy:** putting a new version of the website online.
- **Fork:** your own copy of the project on GitHub.
- **Price area (SE1–SE4):** Sweden's four electricity price zones, from north (SE1) to south (SE4).

## Changes

| Date | Change |
|---|---|
| 2026-12-09 | First version |
