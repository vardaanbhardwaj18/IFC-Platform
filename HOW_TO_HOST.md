# Put the IFC Platform online (free, about 20 minutes)

You need 3 free accounts: Google AI Studio (AI key), GitHub (stores the files), Render (runs the site).
No credit card is needed for any of them.

## Step 1. Get the free AI key (2 minutes)
1. Open https://aistudio.google.com and sign in with any Google account.
2. Click "Get API key", then "Create API key".
3. Copy the key (starts with AIza...) and keep it in Notes. Never put it inside any file.

## Step 2. Put the files on GitHub (5 minutes)
1. Create an account at https://github.com and verify your email.
2. Click the "+" at the top right, then "New repository". Name it `ifc-platform`.
   Choose **Private**. Click "Create repository".
3. On the next page click "uploading an existing file".
4. Unzip `ifc-hosted.zip` on your Mac. Open the folder, select everything inside
   (server.js, package.json, render.yaml, the `public` folder) and drag it into the browser.
   Tip: drag the `public` folder itself so its files stay inside it.
5. Click "Commit changes".

## Step 3. Run it on Render (8 minutes)
1. Create an account at https://render.com (choose "Sign in with GitHub").
2. Click "New +", then "Web Service", then pick your `ifc-platform` repository.
3. Settings: Runtime = Node, Build Command = leave empty or type `echo ok`,
   Start Command = `node server.js`, Instance Type = **Free**.
4. Open "Environment Variables" and add:
   - `GEMINI_API_KEY` = the key from Step 1
   - `ACCESS_CODE` = any password you choose (stops strangers opening your site)
5. Click "Create Web Service". Wait 2 to 4 minutes until it says "Live".
6. Click the link at the top (like https://ifc-platform.onrender.com). Enter your access code.

## Step 4. Test
Go to Admin > RCM Upload and upload an RCM, add a Testing Prompt in Admin > Controls > Manage,
then as Control Owner click "Generate Flow". The line "Engine:" should say
"AI agent (gemini-2.5-flash)".

## Things to know
- Free Render sleeps after 15 minutes idle. The first open after that takes about 50 seconds.
- Free Render forgets saved data (controls, processes, approvals) when it restarts or redeploys.
  Fine for a demo. For permanent storage, ask me to add a free database (Supabase).
- Free Gemini has daily limits. Use small sample files. Only the first 400 rows of each file are sent.
- Do not upload real confidential data: the free Gemini tier may use it to improve Google's models.
- The ACCESS_CODE is a single shared password, not full user logins.
