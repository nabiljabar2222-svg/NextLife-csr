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
   choose **Only select repositories**, pick `agency-csr`, and save.
4. Back in Render, choose the `agency-csr` repository and click **Connect**.
5. Render reads the `render.yaml` file and shows one service, **agency-csr-demo**, on the **Free**
   plan. Type any name for the blueprint, such as "AI CSR demo", and click **Apply** (or **Deploy
   Blueprint**).
6. Render now builds the app, which takes about 3 to 6 minutes.
   - To watch, click the service and open **Logs**.
   - It's ready when the log shows **`[demo] ready`** and the status says **Live**.

**If you don't see Blueprint, or it fails,** create the service by hand:

1. Click **New +**, then **Web Service**, and pick the `agency-csr` repository.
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

1. In Render, click **New +**, then **Web Service**, and pick the same `agency-csr` repository.
2. Fill in the settings:
   - **Name:** `agency-csr-live`
   - **Language:** **Docker**
   - **Instance Type:** **Starter**, a paid plan (about $7 a month). The free plan can't keep data.
3. Open **Advanced**, click **Add Disk**, and set:
   - **Mount Path:** `/app/data`
   - **Size:** `1` GB

   This is where the database and documents are kept between restarts.
4. Under **Environment Variables**, add these:

   | Name | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `DEMO_MODE` | `false` |
   | `SECURE_COOKIES` | `true` |
   | `TRUST_PROXY` | `true` |
   | `OWNER_EMAIL` | your email address. This becomes the owner account. |
   | `OWNER_NAME` | your name |
   | `APP_MASTER_KEY` | click **Generate** next to the value box |

   **Save `APP_MASTER_KEY` in your password manager.** It encrypts your client data and stored
   keys. If it is lost or changed, that data can't be read again.
5. Click **Create Web Service** and wait for the build, about 3 to 6 minutes.
6. Open **Logs** and find the block that starts with **`[setup] Owner account ready`**. Copy the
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
