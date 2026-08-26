# MasterWal

MasterWal watches Walmart product pages and, when a drop goes live, opens **your** signed-in Chrome and tries to get you **in the waiting-room queue**.

It does one job:

1. **Monitor** your item list
2. Detect **in stock** / queue / “getting ready”
3. **Open** the product in Chrome
4. Make sure you are actually **in line** (not a blank page, not “hold on a moment”)

You start it by double-clicking a file in the **`scripts`** folder. After that, you control everything from a local dashboard in your browser. You do not need to type commands or edit code every day.

---

## What you need

- A **Windows** PC (this guide is written for Windows)
- **Google Chrome** installed
- A **Walmart.com account** you can sign in with
- **Node.js** (the program that runs the bot)
- Optional but strongly recommended: **monitor proxies** (ISP / static). Your home internet should stay on the Chrome that joins the queue.

---

## Step 1 — Install Node.js

1. Open [https://nodejs.org](https://nodejs.org)
2. Download the **LTS** version (the one marked “Recommended”)
3. Run the installer
4. Leave the default options checked, including **npm**
5. Finish and restart your computer if the installer asks you to

To check that it worked:

1. Press the Windows key, type **PowerShell**, open it
2. Type this and press Enter:

```text
node -v
```

You should see a version number like `v22.x.x`. If you get an error, Node.js is not installed (or PowerShell was open before you installed it — close it and try again).

---

## Step 2 — Put MasterWal on your computer

Copy the `MasterWal` folder somewhere easy to find, like the Desktop.

---

## Step 3 — Install the bot (one time only)

The first time (and after a big update), you need to download the libraries once.

1. In File Explorer, open the `MasterWal` folder
2. Click the address bar at the top, type `powershell`, press Enter
3. In that window, type this and press Enter:

```text
npm install
```

Wait until it finishes. You should not need this every day.

---

## Step 4 — Start MasterWal (everyday)

You do **not** need to type `npm run dashboard` or open a URL by hand.

1. In File Explorer, open the `MasterWal` folder
2. Open the **`scripts`** folder
3. Double-click **`start-masterwal.bat`**

A black window titled **MasterWal** will stay open — **leave it open**. Closing it stops the dashboard.

Your browser should open the dashboard by itself. If it does not, go to:

**http://localhost:3848**

That is the control panel. Bookmark it if you want, but starting from `scripts` is the normal way.

**To stop everything later:** click **Stop** in the dashboard first, then go back to `scripts` and double-click **`stop-masterwal.bat`**.

---

## Step 5 — First-time setup (in the dashboard)

Work left to right in the sidebar. After each page, click **Save All Settings** in the bottom-left.

### 1. Account & Session (sidebar step 3)

1. Open **Account & Session**
2. Enter your **Walmart email** and **password**
3. Click **Save All Settings**
4. Click **Verify Session (open Walmart)**

Chrome will open (it may start minimized — check the taskbar). Sign in to Walmart there if it asks you to.

This Chrome is **the bot’s own profile**, not your everyday Chrome. Sign in once; it usually stays signed in for later runs.

You want **Walmart Login** to look signed in before a drop.

### 2. Monitor Products (sidebar step 1)

Add the items you care about.

A Walmart **SKU** is the number at the end of the product URL:

`https://www.walmart.com/ip/Some-Product/19620004893` → SKU is **`19620004893`**

- Click **+ Add New SKU**, paste the number, add a short name
- Or click **Load Preset Items** if you want the built-in list, then turn off anything you do not want
- Use the **On/Off** toggle to pause an item without deleting it

Click **Save All Settings**.

You need **at least one item turned On** before you start the bot.

### 3. Bot Parameters (sidebar step 2)

**Queue & Drop Automation**

- Leave **Auto Open Drop Queue Window** checked. That is how the bot opens Chrome and tries to join the queue.

**Monitor Poll Speeds**

- Defaults are fine for most people (`2000` ms normal, `500` ms fast on a drop).

**EST Drop Schedule Timer** (optional)

- Leave this **off** unless you want the bot to start/stop itself in a time window.
- If you use it, the **MasterWal window from `start-masterwal.bat` must stay open**.

**Monitoring Proxies** (recommended)

Paste one proxy per line, like:

```text
http://user:pass@host:port
```

- These proxies do **stock watching only**
- Your signed-in Chrome stays on your **home / residential IP** and only opens queues
- If proxies are set and they fail, the bot will **not** fall back to monitoring from your home Chrome (that would burn the account that needs to join the queue)

Click **Save All Settings**.

---

## Step 6 — Start the bot

1. In the sidebar, click **Start**
2. Watch **Live Console** (sidebar) and the **Dashboard** item list

On a good start you should see things like:

- Chrome session ready / buyer session warm
- Watcher proxies coming up (if you added them)
- Passes checking your items (`OOS`, `3rd party only`, etc. is normal when nothing is dropping)

The bot is now watching. Leave the dashboard tab open, and leave the **MasterWal** window from `start-masterwal.bat` running.

**To stop:**

1. Click **Stop** in the sidebar
2. Open `scripts` and double-click **`stop-masterwal.bat`**

(You can also click Stop, then close the black MasterWal window.)

---

## How a drop should look

When an item goes live you should see, roughly:

1. A **DROP SIGNAL** in the log
2. Chrome coming to the front with a product / queue tab
3. The bot confirming **IN LINE**
4. After that, it **leaves that tab alone** — do not close it

If you see **PRESS & HOLD**, open that Chrome window and complete it yourself. Refreshing a challenge usually makes it worse.

You can download the full log as a `.txt` from the dashboard / live console if something looks wrong.

---

## Before a real drop (checklist)

- [ ] Dashboard is running (you double-clicked `scripts\start-masterwal.bat`)
- [ ] Account is saved and **Verify Session** shows you signed in
- [ ] The items you want are **On**
- [ ] Proxies are saved (if you use them)
- [ ] **Start** the bot **well before** drop time so Chrome and cookies are warm
- [ ] Do not use that same Walmart login heavily in another browser at the same moment
- [ ] When you are in line, **leave the tab open**

---

## Everyday commands

| What you want | What to do |
|---|---|
| Start MasterWal | Double-click `scripts\start-masterwal.bat` |
| Stop MasterWal | Click **Stop** in the dashboard, then double-click `scripts\stop-masterwal.bat` |
| Install / update libraries (rare) | In the MasterWal folder, run `npm install` in PowerShell |

---

## Common problems

**`node` is not recognized**  
Node.js is not installed, or you need a new PowerShell window after installing it.

**Dashboard page will not load**  
Make sure you started **`scripts\start-masterwal.bat`** and left that window open. If the browser did not pop up, go to `http://localhost:3848`. If something else is already using that port, the start script will fail — look at the black window for an error.

**“Google Chrome not found”**  
Install Google Chrome, or set `CHROME_PATH` in `.env` to your `chrome.exe`.

**Start fails: email / password required**  
Fill **Account & Session**, then **Save All Settings**.

**Start fails: Walmart login required**  
Click **Verify Session**, sign in in the Chrome window that opens, try Start again.

**Start fails: no item IDs**  
Add at least one SKU on **Monitor Products**, turn it On, save.

**Everything is “blocked” / monitor blind**  
Proxies are resting or Walmart is throttling. Wait; do not hammer Start/Stop. The buyer Chrome staying quiet is on purpose.

**Queue page says hold on / blank**  
The bot should keep retrying that tab. Do not spam-refresh unless it is clearly stuck. If you get **Press & Hold**, solve it by hand.

**I closed Chrome and now login is gone**  
Use **Verify Session** and sign in again. The bot uses its own Chrome profile under the project’s `data` folder.

---

## Privacy

Your Walmart email, password, Discord webhook, and proxies are stored in a local `.env` file on **this PC**. Do not share that file, do not commit it to GitHub, and do not paste it into chats.

---

## What this bot does *not* do

It does **not** checkout or pay for you. Once you are in line, you complete purchase in Chrome when it is your turn.
