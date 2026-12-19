# Putting the AI CSR online

- **Parts 1 to 3** put the **demo**, with made-up data, online at a web address you can open from
  any computer or phone. They use two services:
  - **GitHub** (free), which stores the code.
  - **Render** (free for the demo), which runs it and gives you the web address.

  This takes about 20 minutes, and you don't need to type any commands.
- **Part 4** sets up your **live** agency version.
- **Part 5** connects **PolicyTek** to it.

> **Read this first: the demo is public.** The sign-in page shows the demo passwords and sign-in
> codes, so **anyone who has the link can sign in, even as the owner.** That's fine while it holds
> only made-up data, which is all it has. **Never type real client information into the demo.**
> Share the link only with people you trust. Going live with real data is a separate setup
> (Parts 4 and 5).

---

## Part 1: Put the code on GitHub

> **Already done** if the code is in your GitHub repository (for example `NextLife-csr`). Skip to
> Part 2 and pick that repository in Render.

1. Go to **github.com** and create a free account, or sign in.
2. Unzip **agency-csr.zip** on your computer. You get a folder named `agency-csr`.
3. On GitHub, click the **+** at the top right, then **New repository**.
   - **Repository name:** `agency-csr`
   - Choose **Private**.
   - Leave everything else as it is, and click **Create repository**.
4. On the page that appears, click the link **"uploading an existing file"**.
5. Open the unzipped `agency-csr` folder. Select **everything inside it**, not the folder itself, and
   drag it onto the GitHub page. That means the folders `docs`, `public`, `scripts`, `server` and
   `tests`, plus the files `Dockerfile`, `render.yaml`, `package.json`, `package-lock.json` and
   `README.md`.
   - Use Chrome or Edge; they upload folders correctly.
   - Your computer may hide files whose names start with a dot, such as `.gitignore`. It's fine if
     they don't upload.
6. Wait until the file list finishes loading, then click **Commit changes** at the bottom.
7. Check that the repository's main page shows `Dockerfile`, `render.yaml` and the `server` folder.
   They must be at the top level, not inside another `agency-csr` folder.

## Part 2: Run it on Render

1. Go to **render.com** and click **Get Started**. Sign up with **GitHub**, which is the easiest
   option.
2. In the Render dashboard, click **New +**, then **Blueprint**.
3. Connect your GitHub account when asked. When GitHub asks which repositories Render may see,
   choose **Only select repositories**, pick `NextLife-csr`, and save.
4. Back in Render, choose the `NextLife-csr` repository and click **Connect**.
5. Render reads the `render.yaml` file and shows one service, **agency-csr-demo**, on the **Free**
   plan. Type any name for the blueprint, such as "AI CSR demo", and click **Apply** (or **Deploy
   Blueprint**).
6. Render now builds the app, which takes about 3 to 6 minutes.
   - To watch, click the service and open **Logs**.
   - It's ready when the log shows **`[demo] ready`** and the status says **Live**.

**If you don't see Blueprint, or it fails,** create the service by hand:

1. Click **New +**, then **Web Service**, and pick the `NextLife-csr` repository.
2. Set **Language** to **Docker** and **Instance Type** to **Free**.
3. Under **Environment Variables**, add these three, each with the value `true`:
   - `DEMO_MODE`
   - `SECURE_COOKIES`
   - `TRUST_PROXY`
4. Click **Create Web Service**.

## Part 3: Open it

1. At the top of the service page, Render shows your web address, something like
   **https://agency-csr-demo.onrender.com**. Click it.
2. Sign in with one of the one-click demo buttons, or type a demo account:

   | Account | Role |
   |---|---|
   | owner@demo-agency.test | Agency Owner |
   | admin@demo-agency.test | Administrator |
   | laura@demo-agency.test | Sales Manager |
   | csr@demo-agency.test | CSR |
   | mike@demo-agency.test | Agent |

   The password for all of them is `DemoAgency!2026`. The sign-in code appears on the sign-in
   page while in demo mode.

**What to expect on the free plan**

- **It sleeps.** After about 15 minutes with no visitors, Render puts it to sleep. The next visit
  takes about a minute to wake it, so just wait for the page.
- **It resets.** Each time it restarts, wakes, or you update the code, the demo starts again with
  fresh sample data. Changes you made in the demo, such as approved access requests or portal
  check-ins, are not kept.
  - To keep data, choose a paid instance with a **Disk** mounted at `/app/data`. That costs about
    $7 to $10 a month.

**Updating it later.** Upload changed files to the same GitHub repository with **Add file** →
**Upload files**, then **Commit changes**. Render rebuilds automatically within a few minutes.

**Your own address (optional).** To use an address such as `csr.youragency.com`: in Render, open
the service, then **Settings** → **Custom Domains**. Render tells you the record to add where your
domain is registered.

## Part 4: Your live setup (real agency, no sample data)

This is a **second, separate** Render service. The demo stays as it is. The live setup:

- has no sample data and no public passwords, and never shows sign-in codes on screen;
- is where your team signs in for real;
- is where PolicyTek gets connected.

> **Before real client data goes in:** have a signed agreement with each vendor that will handle
> it, including Render (hosting) and any AI provider. Where health information is involved, that
> includes a BAA. Until then, use the live setup only to connect and test PolicyTek.

The file `render.live.yaml` in your repository already holds every setting the live site needs
(paid Starter plan, a 1 GB disk for your data, live mode, security settings).

0. If you made a live service by hand before, delete it first so you don't pay for two: open it,
   then **Settings › Delete Web Service**. Leave the demo alone.
1. In Render, click **New +**, then **Blueprint**.
2. Pick the **NextLife-csr** repository.
3. In **Blueprint Path**, type `render.live.yaml`. Give the Blueprint a name, such as
   `NextLife live`.
4. Render shows one service, **nextlife-csr-live**, and asks for two values:
   - **OWNER_EMAIL**: your email address. This becomes the owner account.
   - **OWNER_NAME**: your name.
5. Click **Deploy Blueprint** and wait for the build, about 3 to 6 minutes.
   - Render creates `APP_MASTER_KEY` itself. Open the service's **Environment** page, copy that
     value, and **save it in your password manager**. It encrypts your client data and stored keys.
     If it is lost or changed, that data can't be read again.
6. Open the service's **Logs**. The line **`AI CSR listening on …`** must **not** end with
   `[DEMO MODE]`. Then find the block that starts with **`[setup] Owner account ready`**. Copy the
   link under it and open it in your browser.
   - The link works once and expires after 72 hours.
   - If it expired before you used it, click **Manual Deploy** → **Restart service**. A new link
     appears in the log.
7. Choose your password: at least 12 characters, with upper case, lower case and a number.
8. Sign in with your email and that password. The app then shows a **setup key** for two-step
   sign-in:
   1. Open an authenticator app on your phone, such as Google Authenticator, Microsoft
      Authenticator or Authy.
   2. Choose **Add account**, then **Enter a setup key**.
   3. Type in the key and save.
   4. Type the 6-digit code from the app into the sign-in page.
9. You're in as the owner. Your eight carriers, contracted through Family First Life, are already
   listed. Policies appear once PolicyTek is connected and mapped (Part 5).
10. **Add your team.** Send them the web address. Each person clicks **Request access**. You
    approve them under **Administration › Access requests** and send them the setup link.

## Part 5: Connect PolicyTek

Do this on the **live setup** only. The demo blocks it, because anyone with the demo link can sign
in there.

1. **Get these from PolicyTek.** Ask PolicyTek support or your account manager for API access on
   your Enterprise plan. You need:
   - the **API address** (the base URL, starting with `https://`);
   - an **API key**;
   - their **API documentation**, which also says how the key is sent: in which header, and with
     what word in front of it.
2. In the live app, go to **Integrations**. The **PolicyTek connection** card is at the top, and
   only owners and administrators see it.
3. Paste the **API address** and the **API key**.
   - If PolicyTek's documentation says the key goes in a header other than
     `Authorization: Bearer …`, open **How the key is sent** and change the header name and the
     prefix. For example, the header might be `X-Api-Key` with no prefix.
4. Click **Save**, then **Test connection**. The test makes one request to PolicyTek with your key
   and tells you what PolicyTek answered:

   | Result | What it means |
   |---|---|
   | ✓ **Passed** | PolicyTek answered and accepted the key. |
   | ✗ **did not accept the key** | The key is wrong, or the header name or prefix differs. Check PolicyTek's docs. |
   | ✗ **nothing at this exact address** | The address is slightly off. Copy it exactly from the docs. |
   | ✗ **could not reach / no answer** | The address is mistyped, or PolicyTek is down. |

5. When the test passes, the card shows **Connected — record mapping needed**.
   - In this state, reading and updating PolicyTek records stays **off** on purpose. Each CRM
     uses its own record layout and field names. Matching them to policies, stages, agents and
     carriers has to be built from PolicyTek's API documentation and checked against your real
     records. Otherwise the app could misread your data, or write to the wrong field.
6. **Send me PolicyTek's API documentation.** Don't send the key: it is already stored, encrypted,
   in your app. I'll then build the record mapping and test it. When that's done, the card shows
   **Live**: your policies sync in, and confirmed updates are written back with a read-back check.

**Changing the key later.** Paste the new key in the same card and click **Save**. Leaving the key
box blank keeps the saved one. Each save and test is recorded in the audit log, without the key.

## Part 6: Track carrier emails automatically

Carriers email you when a case moves: approved, issued, requirements needed, declined, premium
past due. The app can read those emails and update the policy for you.

**How it works**

| The email says… | What the app does |
|---|---|
| A clear step forward (submitted, in underwriting, approved, issued, in force) for a policy it can match | Records it on the policy, labeled "*Carrier* email — read automatically", with the email saved beside it. |
| Something adverse (declined, withdrawn, not taken, canceled, lapsed), a step backward, or anything unclear | Puts it on the **Carrier Emails** page. A CSR reads it and clicks **Confirm** or **Dismiss**. Nothing changes until then. |
| A policy number the app doesn't know | Goes to **Carrier Emails**, with a suggested client when the name matches. |
| No status at all (newsletters, rate updates) | Kept as "no update" and ignored. |

The app never guesses an underwriting reason. It records the carrier's own words.

**Set it up (about 10 minutes)**

1. **Make a mailbox just for this.** A new Gmail account works well, for example
   `youragency.carriermail@gmail.com`. Don't use your own inbox: the app reads every new email in it.
2. **Turn on 2-Step Verification** for that Gmail account (Google Account › Security). Google only
   offers app passwords once it's on.
3. **Create an app password.** Google Account › Security › App passwords. Name it "AI CSR".
   Google shows a 16-letter password. Keep that page open.
4. **Forward carrier emails to it.** In the email account where carrier emails arrive today, make a
   rule: emails *from* the carrier addresses (Aetna, Americo, Fidelity Life, Corebridge, Ethos,
   Transamerica, Mutual of Omaha, Aflac, and FFL if it sends case updates) are forwarded to the new
   Gmail address. Keep a copy in your inbox.
5. **Connect it in the app.** Sign in as the owner. Go to **Integrations › Carrier email tracking**:
   - Mail server: `imap.gmail.com`, Port: `993`
   - Mailbox address: the new Gmail address
   - App password: the 16 letters from step 3 (spaces are fine)
   - Tick **Check automatically** and click **Save**, then **Check now**.

   The password goes into the app's encrypted vault. Never paste it into a chat or an email.
6. **Check the carrier sender addresses.** On the same page, the table **Carrier sender addresses**
   lists the email domains each carrier sends from. The starting values are best guesses. When a
   real email from a carrier arrives, compare its sender domain (the part after @) and correct the
   row if needed.

From then on the app checks the mailbox every few minutes. Open **Carrier Emails** (the badge
shows how many are waiting) once or twice a day to confirm or dismiss what it wasn't sure about.

**Without a mailbox.** On the Carrier Emails page you can also paste an email's text, or upload an
`.eml` file saved from your email program. The demo only allows this, never a real mailbox.

## Part 7: Upload a carrier's case report

Most carrier portals can download a list of your pending and recent cases (often called "pending
business", "case status" or "new business" report) as a spreadsheet. Uploading it updates every case
at once instead of checking them one by one.

1. Download the report from the carrier's portal as **CSV** or **Excel (.xlsx)**.
2. In the app, open **Carrier Reports**, choose the carrier, choose the file, and click **Preview**.
3. Check the preview. Nothing has changed yet. The app shows, for each row:
   - **Will update**: the case will change. **No change**: already up to date.
   - **Closes the case**: a decline, withdrawal or similar. Read it before you apply.
   - **Earlier stage**: the report shows an earlier step than the app has. It's left alone.
   - **Status not recognized**: see step 4.
   - **No matching policy**: no policy in the app has that number.
4. If the app picked the wrong column, fix it under **Columns**. If the report uses a status word
   the app doesn't know, choose its meaning under **Statuses the app doesn't recognize**. Click
   **Update preview**.
5. Click **Update *N* cases**. Each updated case is labeled "*Carrier* report — uploaded by *you*", and the
   file is stored, encrypted, with the policy history.

The app remembers your column and status choices per carrier, so next time it's Preview, Apply.

## Part 8: The daily to-do list

Once a day (13:00 UTC by default, 8 AM Eastern) the app sends each CSR one message: cases due for a portal check, carrier emails waiting, clients behind on premium, and open
requirements. It arrives in the app's Notifications, and by email too once outgoing email is set
up (`SMTP_URL`). The message has counts only, no client details. Change the hour under
**Administration › Thresholds & retention** ("Send the daily to-do list at"). Anyone can turn it
on or off for themselves under Notifications › preferences ("Cases due for a carrier check").
